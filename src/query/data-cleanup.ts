"use client";

/**
 * Data-governance hooks over arc's cleanup module (`createDataCleanupModule`), the governance
 * history resources (cleanup runs, cleanup evidence) and the archive resource a host mounts.
 *
 * Built on {@link createEntityQueries}, so every key carries the identity partition and every
 * custom route goes through `route` / `routeMutation`. A run confirms with the phrase the recipe
 * publishes (introspection and the sealed plan carry the same one), so a UI confirms with one
 * click and never asks the operator to type it. Tests: `tests/query/data-cleanup.test.tsx`.
 */

import { type QueryKey, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { type BaseApiConfig, createCrudApi } from "../client/api.js";
import { QUERY_CONFIGS } from "./defaults.js";
import { createEntityQueries, type QueryFnContext } from "./query-options.js";

// ============================================================================
// Wire shapes (arc `@classytic/arc/cleanup`, spine-core governance and archive)
// ============================================================================

/** One declared parameter: arc's closed JSON Schema subset. */
export type CleanupParameter =
  | {
      type: "string";
      title?: string;
      description?: string;
      minLength?: number;
      maxLength?: number;
      enum?: readonly string[];
      format?: "date" | "date-time";
    }
  | {
      type: "number" | "integer";
      title?: string;
      description?: string;
      minimum?: number;
      maximum?: number;
      enum?: readonly number[];
    }
  | { type: "boolean"; title?: string; description?: string }
  | {
      type: "array";
      title?: string;
      description?: string;
      items: Exclude<CleanupParameter, { type: "array" } | { type: "boolean" }>;
      minItems?: number;
      maxItems?: number;
      uniqueItems?: boolean;
    };

/** A recipe's parameter form: render one field per property; `required` names the mandatory ones. */
export interface CleanupParameterSchema {
  type: "object";
  properties: Record<string, CleanupParameter>;
  required?: readonly string[];
  additionalProperties: false;
}

/** `GET <cleanup>/recipes` row. */
export interface CleanupRecipeInfo {
  id: string;
  label: string;
  destructive: boolean;
  parameters: CleanupParameterSchema;
  confirmationPhrase: string;
}

export interface CleanupPlanItem {
  stepId?: string;
  resource: string;
  estimated: number;
  disposition?: "remove" | "protect" | "rebuild";
  excluded?: boolean;
  retained?: string;
  blockers?: readonly string[];
}

/** `POST <cleanup>/preview` answer: the sealed plan a run is confirmed against. */
export interface CleanupPlan {
  recipeId: string;
  parameters: Record<string, unknown>;
  items: CleanupPlanItem[];
  retains: string[];
  blockers: string[];
  rebuildActions: string[];
  warnings: string[];
  estimatedTotal: number;
  protectedTotal: number;
  excludeSteps: string[];
  confirmationPhrase: string;
  digest: string;
}

export type CleanupRunStatus =
  | "planned"
  | "queued"
  | "running"
  | "finalizing"
  | "completed"
  | "failed"
  | "cancelled";

/** A status after which a run never changes again (polling stops). */
export const CLEANUP_TERMINAL_STATUSES: readonly CleanupRunStatus[] = [
  "completed",
  "failed",
  "cancelled",
];

export interface CleanupStepProgress {
  stepId: string;
  resource: string;
  status: "pending" | "running" | "completed" | "skipped" | "failed";
  processed: number;
  startedAt?: string;
  completedAt?: string;
  detail?: string;
}

export interface CleanupActor {
  ref: string;
  kind: "user" | "system" | "service";
}

/** `GET <cleanup>/runs/:id` and a governance `cleanup-runs` row. */
export interface CleanupRun {
  id: string;
  recipeId: string;
  recipeVersion: string;
  status: CleanupRunStatus;
  planDigest: string;
  sealedPlan: CleanupPlan;
  parameters: Record<string, unknown>;
  actor: CleanupActor;
  requestedBy: string;
  reason: string;
  operationId: string;
  destructive: boolean;
  attempt: number;
  progress: {
    processed: number;
    steps: number;
    failed?: number;
    stepProgress?: CleanupStepProgress[];
    currentResource?: string;
    heartbeatAt?: string;
  };
  cancelRequested: boolean;
  cancelRequestedBy?: CleanupActor;
  cancelReason?: string;
  finalization?: {
    status: "completed" | "partial" | "failed" | "cancelled";
    verification: { ok: boolean; checks: { name: string; ok: boolean; detail?: string }[] };
    failureReason?: string;
  };
  queuedAt?: string;
  startedAt?: string;
  completedAt?: string;
  failureReason?: string;
}

/** A governance `cleanup-evidence` row (one per finalized operation). */
export interface CleanupEvidenceRecord {
  _id: string;
  operationId: string;
  runId: string;
  recipeId: string;
  status: string;
  strategy: string;
  processed: number;
  reason: string;
  recordedAt: string;
}

/** An `archives` row. */
export interface ArchiveRecord {
  _id: string;
  type: string;
  organizationId?: string;
  partition?: string;
  rangeFrom?: string;
  rangeTo?: string;
  format: string;
  recordCount: number;
  removedCount?: number;
  sizeBytes: number;
  state?: "writing" | "sealed";
  archivedAt: string;
  expiresAt?: string;
}

/** `POST <archives>/run` body. */
export interface ArchiveRunParams {
  type: string;
  organizationId?: string;
  rangeFrom: string;
  rangeTo: string;
  /** One partition of the source (e.g. a match id); required by a partitioned source. */
  partition?: string;
  ttlDays?: number;
}

/** `GET <archives>/download/:id` when the storage presigns (a driver without it streams bytes). */
export type ArchiveDownload =
  | { url: string; expiresIn: number }
  | { manifest: string; parts: { key: string; url: string }[]; expiresIn: number };

// ============================================================================
// Factory
// ============================================================================

export interface DataCleanupHooksOptions {
  /** Transport for every surface (`basePath`, `client`, `headers`), as for `createCrudApi`. */
  api?: BaseApiConfig;
  /** Mount points (without `basePath`); each defaults to what its server module mounts. */
  paths?: {
    /** arc `createDataCleanupModule` prefix. Default `/governance/data-cleanup`. */
    cleanup?: string;
    /** spine-core cleanup-run history. Default `/governance/cleanup-runs`. */
    runs?: string;
    /** spine-core cleanup evidence. Default `/governance/cleanup-evidence`. */
    evidence?: string;
    /** spine-core archive resource. Default `/archives`. */
    archives?: string;
  };
  /** Poll interval of `useCleanupRun` while the run is not terminal. Default 2000 ms. */
  pollMs?: number;
}

/** Variables of `useCleanupRunMutation`: the previewed plan and why. */
export interface RunCleanupVariables {
  plan: CleanupPlan;
  reason: string;
}

/** Variables of `useCleanupPreview`. */
export interface PreviewCleanupVariables {
  recipe: string;
  parameters?: Record<string, unknown>;
  excludeSteps?: readonly string[];
}

const entityOf = (path: string) => path.replace(/^\/+|\/+$/g, "");

/**
 * Build the data-governance hooks for one deployment. Call once at module scope.
 *
 * @example
 * export const governance = createDataCleanupHooks({ api: { basePath: "/api" } });
 * const recipes = governance.useRecipes();
 * const preview = governance.useCleanupPreview();
 * const run = governance.useRunCleanup();
 * // preview.mutate({ recipe: "cleanup.disposable", parameters: { before } })
 * // run.mutate({ plan: preview.data, reason })   the confirmation comes from the plan
 * const live = governance.useCleanupRun(run.data?.id);   // polls until terminal
 */
export function createDataCleanupHooks(options: DataCleanupHooksOptions = {}) {
  const config = options.api ?? {};
  const pollMs = options.pollMs ?? 2000;
  const paths = {
    cleanup: entityOf(options.paths?.cleanup ?? "/governance/data-cleanup"),
    runs: entityOf(options.paths?.runs ?? "/governance/cleanup-runs"),
    evidence: entityOf(options.paths?.evidence ?? "/governance/cleanup-evidence"),
    archives: entityOf(options.paths?.archives ?? "/archives"),
  };

  const cleanupApi = createCrudApi(paths.cleanup, config);
  const archivesApi = createCrudApi<ArchiveRecord>(paths.archives, config);
  const cleanup = createEntityQueries(cleanupApi, "data-cleanup");
  const runs = createEntityQueries<CleanupRun>(createCrudApi(paths.runs, config), "cleanup-runs");
  const evidence = createEntityQueries<CleanupEvidenceRecord>(
    createCrudApi(paths.evidence, config),
    "cleanup-evidence",
  );
  const archives = createEntityQueries<ArchiveRecord>(archivesApi, "archives");

  const runPath = (id: string) => `/runs/${encodeURIComponent(id)}`;
  const writeKey = (path: string, method: string): QueryKey => [
    ...cleanup.keys.routes(),
    path,
    method,
  ];

  const queries = {
    /** `GET <cleanup>/recipes`. */
    recipes: (ctx: QueryFnContext = {}) =>
      cleanup.route<{ recipes: CleanupRecipeInfo[] }>("/recipes", {
        ...ctx,
        staleTime: QUERY_CONFIGS.stable.staleTime,
      }),
    /** `GET <cleanup>/runs/:id`: a run's live state. */
    run: (id: string, ctx: QueryFnContext = {}) =>
      cleanup.route<CleanupRun>(runPath(id), { ...ctx, staleTime: 0 }),
    /** Governance run history (`cleanup-runs`). */
    runs: (params: Record<string, unknown> = {}, ctx: QueryFnContext = {}) =>
      runs.list(params, ctx),
    /** Governance evidence list (`cleanup-evidence`). */
    evidence: (params: Record<string, unknown> = {}, ctx: QueryFnContext = {}) =>
      evidence.list(params, ctx),
    /** One evidence record. */
    evidenceRecord: (id: string, ctx: QueryFnContext = {}) => evidence.detail(id, ctx),
    /** Archive list. */
    archives: (params: Record<string, unknown> = {}, ctx: QueryFnContext = {}) =>
      archives.list(params, ctx),
  };

  /** A changed run: its live entry is the answer; the history and evidence lists are stale. */
  const useRunSettled = () => {
    const qc = useQueryClient();
    return async (run: CleanupRun) => {
      qc.setQueryData(queries.run(run.id).queryKey, run);
      await Promise.all(
        [runs.keys.all, evidence.keys.all].map((queryKey) => qc.invalidateQueries({ queryKey })),
      );
    };
  };

  return {
    /** The option factories behind the reads (prefetch, `setQueryData`, invalidation). */
    queries,
    keys: {
      cleanup: cleanup.keys,
      runs: runs.keys,
      evidence: evidence.keys,
      archives: archives.keys,
    },

    /** Recipes with their parameter schema and confirmation phrase. */
    useRecipes(ctx: QueryFnContext = {}) {
      return useQuery({ ...queries.recipes(ctx), select: (res) => res.recipes });
    },

    /** Preview a recipe: the sealed plan (estimates, blockers, digest). Nothing changes. */
    useCleanupPreview() {
      return useMutation({
        mutationKey: writeKey("/preview", "POST"),
        mutationFn: ({ recipe, parameters, excludeSteps }: PreviewCleanupVariables) =>
          cleanupApi.invokeRoute<CleanupPlan>({
            method: "POST",
            path: "/preview",
            data: {
              recipe,
              ...(parameters !== undefined ? { parameters } : {}),
              ...(excludeSteps && excludeSteps.length > 0 ? { excludeSteps } : {}),
            },
          }),
      });
    },

    /**
     * Run a previewed plan. Sends the plan's digest, parameters, exclusions and confirmation
     * phrase, so the server runs exactly what was previewed and nobody types the phrase.
     */
    useRunCleanup() {
      const settled = useRunSettled();
      return useMutation({
        mutationKey: writeKey("/runs", "POST"),
        mutationFn: ({ plan, reason }: RunCleanupVariables) =>
          cleanupApi.invokeRoute<CleanupRun>({
            method: "POST",
            path: "/runs",
            data: {
              recipe: plan.recipeId,
              parameters: plan.parameters,
              ...(plan.excludeSteps.length > 0 ? { excludeSteps: plan.excludeSteps } : {}),
              planDigest: plan.digest,
              reason,
              confirmation: plan.confirmationPhrase,
            },
          }),
        onSuccess: settled,
      });
    },

    /** A run's live state, polled every `pollMs` until it is terminal. Disabled without an id. */
    useCleanupRun(id: string | undefined, ctx: QueryFnContext = {}) {
      return useQuery({
        ...queries.run(id ?? "", ctx),
        enabled: Boolean(id),
        refetchInterval: (query) => {
          const status = query.state.data?.status;
          return status && CLEANUP_TERMINAL_STATUSES.includes(status) ? false : pollMs;
        },
      });
    },

    /** Cancel a run: `mutate({ id, reason? })`. */
    useCancelCleanupRun() {
      const settled = useRunSettled();
      return useMutation({
        mutationKey: writeKey("/runs/:id/action", "cancel"),
        mutationFn: ({ id, reason }: { id: string; reason?: string }) =>
          cleanupApi.invokeRoute<CleanupRun>({
            method: "POST",
            path: `${runPath(id)}/action`,
            data: { action: "cancel", ...(reason ? { reason } : {}) },
          }),
        onSuccess: settled,
      });
    },

    /** Retry a failed or cancelled run: `mutate({ id })`. */
    useRetryCleanupRun() {
      const settled = useRunSettled();
      return useMutation({
        mutationKey: writeKey("/runs/:id/action", "retry"),
        mutationFn: ({ id }: { id: string }) =>
          cleanupApi.invokeRoute<CleanupRun>({
            method: "POST",
            path: `${runPath(id)}/action`,
            data: { action: "retry" },
          }),
        onSuccess: settled,
      });
    },

    /** Governance run history. */
    useCleanupRuns(params: Record<string, unknown> = {}, ctx: QueryFnContext = {}) {
      return useQuery(queries.runs(params, ctx));
    },

    /** Governance evidence list. */
    useCleanupEvidence(params: Record<string, unknown> = {}, ctx: QueryFnContext = {}) {
      return useQuery(queries.evidence(params, ctx));
    },

    /** One evidence record. Disabled without an id. */
    useCleanupEvidenceRecord(id: string | undefined, ctx: QueryFnContext = {}) {
      return useQuery({ ...queries.evidenceRecord(id ?? "", ctx), enabled: Boolean(id) });
    },

    /** Archive list (filter by `type`, `partition`, `organizationId`). */
    useArchives(params: Record<string, unknown> = {}, ctx: QueryFnContext = {}) {
      return useQuery(queries.archives(params, ctx));
    },

    /** Run an archive: `mutate(params)`; refreshes the archive list. */
    useRunArchive() {
      const qc = useQueryClient();
      return useMutation({
        mutationKey: [...archives.keys.routes(), "/run", "POST"],
        mutationFn: (params: ArchiveRunParams) =>
          archivesApi.invokeRoute<ArchiveRecord>({ method: "POST", path: "/run", data: params }),
        onSuccess: () => qc.invalidateQueries({ queryKey: archives.keys.all }),
      });
    },

    /**
     * An archive's signed download links: `mutate({ id })`. A click, never cached: the links
     * expire (`expiresIn` seconds).
     */
    useArchiveDownload() {
      return useMutation({
        mutationKey: [...archives.keys.routes(), "/download/:id", "GET"],
        mutationFn: ({ id }: { id: string }) =>
          archivesApi.invokeRoute<ArchiveDownload>({
            method: "GET",
            path: `/download/${encodeURIComponent(id)}`,
          }),
      });
    },
  };
}

/** The hooks {@link createDataCleanupHooks} returns. */
export type DataCleanupHooks = ReturnType<typeof createDataCleanupHooks>;
