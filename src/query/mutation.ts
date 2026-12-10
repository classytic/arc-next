"use client";

import {
  hashKey,
  type MutationFunction,
  type QueryClient,
  type QueryKey,
  type UseMutationResult,
  useMutation,
  useQueryClient,
} from "@tanstack/react-query";
import { useRef, useTransition } from "react";
import type { ToastHandler } from "../client/client.js";
import { _uuid, getQuotaDetails, isArcApiError, isAutoIdempotency } from "../client/client.js";
import { uniqueKeys } from "./defaults.js";

// ============================================================================
// Types
// ============================================================================

/**
 * Toast copy for a mutation. Generic over the mutation's result/variables so
 * `success: (result) => ...` sees the TYPED FLAT action result (arc 2.13+
 * returns results with no `{ data }` envelope) — the stale-envelope
 * `(data as { data: T }).data` cast class is a compile error now. Defaults
 * keep pre-0.11.1 unparameterized usage compiling unchanged.
 */
export interface MutationMessages<TData = unknown, TVariables = unknown> {
  success?: string | ((data: TData, variables: TVariables) => string);
  error?: string | ((error: Error, variables: TVariables) => string);
}

export interface MutationCallbacks<TData, TVariables, TContext = unknown> {
  onMutate?: (variables: TVariables) => TContext | Promise<TContext>;
  onSuccess?: (data: TData, variables: TVariables, context: TContext) => void | Promise<void>;
  onError?: (error: Error, variables: TVariables, context: TContext) => void | Promise<void>;
  onSettled?: (
    data: TData | undefined,
    error: Error | null,
    variables: TVariables,
    context: TContext,
  ) => void | Promise<void>;
}

/**
 * TanStack's mutation result (`variables`, `status`, `isIdle`, `failureCount`, …), with `isPending`
 * also true while the write's invalidation runs in a transition.
 */
export type TransitionMutationReturn<TData, TVariables> = Omit<
  UseMutationResult<TData, Error, TVariables, unknown>,
  "isPending"
> & { isPending: boolean };

// ============================================================================
// Toast Configuration
// ============================================================================

// Default is a silent no-op: a LIBRARY must not write to the consumer's
// console on every successful mutation. Apps opt into feedback explicitly
// via `configureToast` (sonner, react-hot-toast, custom). Errors still
// reach the caller through the rejected promise / onError callbacks —
// nothing is swallowed, only the unsolicited logging is gone.
let toastHandler: ToastHandler = {
  success: () => {},
  error: () => {},
};

/**
 * Configure toast handler. Call once at app init.
 *
 * **SSR safety:** This sets module-level state. Call only in client-side code.
 *
 * @example
 * import { toast } from "sonner";
 * configureToast({ success: toast.success, error: toast.error });
 */
export function configureToast(handler: ToastHandler): void {
  toastHandler = handler;
}

/**
 * Get the configured toast handler. Returns the console-based default when
 * no handler has been configured yet.
 *
 * Use this when domain code outside the react-query lifecycle needs to fire
 * ad-hoc success/error toasts using the same handler the SDK uses internally
 * — avoids the need for consumer SDKs to keep a parallel cache of the handler.
 *
 * @example
 * // In a domain helper outside any mutation lifecycle:
 * import { getToastHandler } from '@classytic/arc-next/mutation';
 *
 * function notifySaved(label: string) {
 *   getToastHandler().success(`${label} saved`);
 * }
 */
export function getToastHandler(): ToastHandler {
  return toastHandler;
}

/** A claim on the error toasts of one write: what {@link holdErrorToasts} returns. */
export interface ErrorToastHold {
  /** This error is shown by the caller: its held toast is dropped. An error that wraps it (`cause`) counts as it. */
  claim(error: unknown): void;
  /** Ends the hold: every held toast that was not claimed is shown. Safe to call twice. */
  release(): void;
}

interface HeldToast {
  error: unknown;
  show: () => void;
}

/** The longest an unclaimed toast waits: a rejection reaches its caller in the same turn, a long hold is another write's. */
const HELD_TOAST_MAX_MS = 1000;
const openHolds = new Set<object>();
const heldToasts = new Set<HeldToast>();

/**
 * Hold mutation error toasts while a surface that shows its own refusal (a confirm dialog) runs a write, so the
 * refusal is presented once. Matched by error identity: a toast of any other write is shown on release, or after a
 * second, never lost. Pinned by `tests/query/error-toast-hold.test.tsx`.
 *
 * @example
 * const hold = holdErrorToasts();
 * try { await post.mutateAsync(vars); }
 * catch (error) { hold.claim(error); setDialogError(error); }
 * finally { hold.release(); }
 */
export function holdErrorToasts(): ErrorToastHold {
  const hold = {};
  openHolds.add(hold);
  return {
    claim(error) {
      const chain = new Set<unknown>();
      for (let e = error; e && typeof e === "object" && !chain.has(e); e = (e as Error).cause)
        chain.add(e);
      for (const toast of [...heldToasts]) if (chain.has(toast.error)) heldToasts.delete(toast);
    },
    release() {
      openHolds.delete(hold);
      if (openHolds.size > 0) return;
      for (const toast of [...heldToasts]) showHeld(toast);
    },
  };
}

function showHeld(toast: HeldToast): void {
  if (heldToasts.delete(toast)) toast.show();
}

/**
 * The error toast of a write, for a hook that toasts its own: through the configured handler, and dropped when a
 * surface that holds error toasts shows this error itself ({@link holdErrorToasts}).
 */
export function showErrorToast(error: unknown, text: string, handler?: ToastHandler): void {
  const show = () => (handler ?? toastHandler).error(text);
  if (openHolds.size === 0) {
    show();
    return;
  }
  const toast: HeldToast = { error, show };
  heldToasts.add(toast);
  setTimeout(() => showHeld(toast), HELD_TOAST_MAX_MS);
}

function showToast<TData, TVariables>(
  type: "success" | "error",
  messages: MutationMessages<TData, TVariables> | undefined,
  // null on the error path (no result exists); the success branch always
  // receives the real TData.
  data: TData | null,
  variables: TVariables,
  error?: Error,
  handler?: ToastHandler,
) {
  const activeHandler = handler ?? toastHandler;

  if (type === "success") {
    const msg = messages?.success;
    if (!msg) return;

    const text = typeof msg === "function" ? msg(data as TData, variables) : msg;
    activeHandler.success(text);
  } else {
    const msg = messages?.error;
    // The part of the error a user can ACT on: the quota meter for a 429, or
    // the per-field detail of a validation failure. Kept separate from the
    // fallback so a fixed caller message can carry it rather than replace it.
    let detail: string | undefined;
    // Quota 429s (arc 2.22) carry a renderable meter — show it instead of
    // the raw message ("Quota exceeded for 'ai.tokens': 12400 of 10000...").
    const quota = getQuotaDetails(error);
    if (quota) {
      detail = `${quota.used.toLocaleString()} of ${quota.limit.toLocaleString()} ${quota.kind} used this period — resets ${new Date(quota.resetsAt).toLocaleDateString()}`;
    } else if (
      isArcApiError(error) &&
      error.fieldErrors &&
      Object.keys(error.fieldErrors).length > 0
    ) {
      detail = Object.entries(error.fieldErrors)
        .map(([k, v]) => `${k}: ${v}`)
        .join(", ");
    } else if (isArcApiError(error) && error.status >= 400 && error.status < 500 && error.message) {
      // A refusal (4xx) carries the server's own reason — "A relationship ends after it starts." — which
      // is what the operator acts on. A 5xx keeps the caller's headline alone: its message is not theirs.
      detail = error.message;
    }
    const defaultMsg = detail ?? (error?.message || "An error occurred");
    // A fixed string is the caller's HEADLINE, not a replacement for the
    // detail: "Failed to record settlement" alone sent an operator hunting
    // through a form the server had already told them how to fix.
    const text =
      typeof msg === "function"
        ? msg(error as Error, variables)
        : msg
          ? detail
            ? `${msg}: ${detail}`
            : msg
          : defaultMsg;

    showErrorToast(error, text, handler);
  }
}

// ============================================================================
// Shared write behaviour: optimistic layers, bursts, settled invalidation
// ============================================================================

/**
 * An optimistic change a write paints before the server answers. The same shape on every write
 * hook (`useAction`, `useCustomMutation`, `useQuietMutation`, and the `/sdk/hooks` action hooks
 * built on them). A refused write is rolled back when it is the only one of its group in flight;
 * otherwise its paint stays until the group's last write settles and the caches refetch (rolling
 * back would erase what a later write painted). A refusal refetches by default
 * (`invalidateOnError`), since the snapshot may itself be stale.
 */
export interface OptimisticUpdate<TVariables> {
  /**
   * The caches to cancel, snapshot, update and restore on error (prefixes: every query under a key).
   * A function receives the write's variables.
   */
  queryKeys: QueryKey[] | ((variables: TVariables) => QueryKey[]);
  /** The next value of one cached entry (its concrete key given); return it unchanged to skip it. */
  update: (oldData: unknown, variables: TVariables, queryKey: QueryKey) => unknown;
}

/**
 * Refetch what a write would have made stale when the server REFUSES it too (a stale version, a
 * conflict): the screen shows the record as it now is instead of the copy the user edited.
 * `true` for every error, or a predicate. Default `true` for an optimistic write, else `false`.
 */
export type InvalidateOnError<TVariables> =
  | boolean
  | ((error: Error, variables: TVariables) => boolean);

/** Where an optimistic write left the cache: what to restore on error. */
type OptimisticSnapshot = Array<[QueryKey, unknown]>;

/** What an optimistic write keeps between its callbacks. */
interface OptimisticContext {
  snapshot: OptimisticSnapshot | undefined;
}

/** Cancel, snapshot and update every cache under `keys` (cancel first: a landing fetch is not snapshotted). */
async function applyOptimistic<TVariables>(
  queryClient: QueryClient,
  keys: QueryKey[],
  variables: TVariables,
  update?: (oldData: unknown, variables: TVariables, queryKey: QueryKey) => unknown,
): Promise<OptimisticSnapshot> {
  await Promise.all(keys.map((key) => queryClient.cancelQueries({ queryKey: key, exact: false })));
  const snapshot: OptimisticSnapshot = keys.flatMap((key) =>
    queryClient.getQueriesData({ queryKey: key }),
  );
  if (update) {
    for (const key of keys) {
      for (const [qKey, qData] of queryClient.getQueriesData({ queryKey: key })) {
        const next = update(qData, variables, qKey);
        if (next !== qData) queryClient.setQueryData(qKey, next);
      }
    }
  }
  return snapshot;
}

function rollbackOptimistic(queryClient: QueryClient, snapshot: OptimisticSnapshot | undefined) {
  for (const [qKey, qData] of snapshot ?? []) queryClient.setQueryData(qKey, qData);
}

function wantsErrorInvalidation<TVariables>(
  rule: InvalidateOnError<TVariables> | undefined,
  error: Error,
  variables: TVariables,
): boolean {
  return typeof rule === "function" ? rule(error, variables) : rule === true;
}

/** Invalidate every key; the promise settles when the active queries under them have refetched. */
function invalidateKeys(queryClient: QueryClient, keys: readonly QueryKey[]): Promise<void> {
  return Promise.all(
    uniqueKeys(keys).map((queryKey) => queryClient.invalidateQueries({ queryKey })),
  ).then(() => undefined);
}

const resolveKeys = <TVariables>(
  keys: QueryKey[] | ((variables: TVariables) => QueryKey[]) | undefined,
  variables: TVariables,
): QueryKey[] => (typeof keys === "function" ? keys(variables) : (keys ?? []));

/**
 * The mutation key optimistic writes of one group share when the hook names none: the roots of
 * the caches they paint (`["arc-optimistic", ...roots]`), so two verbs painting the same resource
 * (mark one read, mark all read) coordinate. Keys that are a function of the variables give no
 * root: `fallbackRoot` (the resource) when the hook knows one, else the one global group.
 */
export function optimisticGroup(
  queryKeys: OptimisticUpdate<never>["queryKeys"],
  fallbackRoot?: string,
): readonly unknown[] {
  const roots =
    typeof queryKeys === "function"
      ? fallbackRoot !== undefined
        ? [fallbackRoot]
        : []
      : [...new Set(queryKeys.map((key) => String(key[0])))].sort();
  return ["arc-optimistic", ...roots];
}

/**
 * Writes of one group (one mutation key) in flight together: what their settle must refetch, and
 * the promise an awaiting write resolves on. The last write standing (`isMutating === 1`) runs the
 * refetch once, with every optimistic layer applied, so no refetch lands under a later paint.
 */
interface Burst {
  keys: QueryKey[];
  /** Caches a refused write left painted (its rollback skipped): always refetched at the end. */
  painted: QueryKey[];
  /** A write succeeded, asked to refetch on refusal, or skipped its rollback. */
  stale: boolean;
  /**
   * Writes already settled that await the burst's end: TanStack still counts them as pending (they
   * sit in their own onSettled), so they are subtracted from `isMutating`.
   */
  waiting: number;
  promise: Promise<void>;
  resolve: (done: Promise<void>) => void;
}

const burstsByClient = new WeakMap<QueryClient, Map<string, Burst>>();

function burstOf(queryClient: QueryClient, mutationKey: readonly unknown[]): Burst {
  let bursts = burstsByClient.get(queryClient);
  if (!bursts) {
    bursts = new Map();
    burstsByClient.set(queryClient, bursts);
  }
  const id = hashKey(mutationKey as unknown[]);
  let burst = bursts.get(id);
  if (!burst) {
    let resolve!: (done: Promise<void>) => void;
    const promise = new Promise<void>((r) => {
      resolve = r;
    });
    burst = { keys: [], painted: [], stale: false, waiting: 0, promise, resolve };
    bursts.set(id, burst);
  }
  return burst;
}

/** No other write of the group is in flight (the caller counts itself; settled waiters do not). */
const isLastStanding = (queryClient: QueryClient, mutationKey: readonly unknown[]) =>
  queryClient.isMutating({ mutationKey: mutationKey as unknown[] }) <=
  1 + burstOf(queryClient, mutationKey).waiting;

/**
 * From a write's onSettled: when it is the last of its group, end the burst and refetch what it
 * collected (`refresh` overrides the collected keys). Returns the burst's promise.
 */
function settleBurst(
  queryClient: QueryClient,
  mutationKey: readonly unknown[],
  willAwait: boolean,
  refresh?: () => unknown,
): Promise<void> {
  const burst = burstOf(queryClient, mutationKey);
  if (!isLastStanding(queryClient, mutationKey)) {
    if (willAwait) burst.waiting += 1;
  } else {
    burstsByClient.get(queryClient)?.delete(hashKey(mutationKey as unknown[]));
    const done = burst.stale
      ? refresh
        ? Promise.all([refresh(), invalidateKeys(queryClient, burst.painted)]).then(() => undefined)
        : invalidateKeys(queryClient, [...burst.keys, ...burst.painted])
      : Promise.resolve();
    burst.resolve(done);
  }
  return burst.promise;
}

/**
 * Roll a refused optimistic write back only when no other write of its group is in flight; else
 * leave the paint (a later write painted over it) and mark the burst stale so its end refetches.
 */
function refuseOptimistic(
  queryClient: QueryClient,
  mutationKey: readonly unknown[],
  context: OptimisticContext | undefined,
  paintedKeys: QueryKey[],
): void {
  if (isLastStanding(queryClient, mutationKey)) {
    rollbackOptimistic(queryClient, context?.snapshot);
    return;
  }
  const burst = burstOf(queryClient, mutationKey);
  burst.stale = true;
  burst.painted.push(...paintedKeys);
}

// ============================================================================
// Mutation with React 19 Transitions
// ============================================================================

export interface TransitionMutationConfig<TData, TVariables> {
  mutationFn: (variables: TVariables) => Promise<TData>;
  /** What a success makes stale (prefixes). A function receives the write's variables. */
  invalidateQueries?: QueryKey[] | ((variables: TVariables) => QueryKey[]);
  /**
   * Result-aware invalidation gate. When provided, `invalidateQueries` only
   * fire if this returns true for the mutation result — lets bulk operations
   * skip refetching everything when the server reports nothing changed
   * (`modifiedCount: 0`, `deletedCount: 0`).
   */
  shouldInvalidate?: (data: TData) => boolean;
  /**
   * `mutateAsync` resolves (and `isPending` stays `true`) only once the invalidated queries have
   * refetched, so "save, then show fresh" needs no manual `invalidateQueries`. Default `false`:
   * the write resolves with the server's answer and the refetch runs behind it.
   */
  awaitInvalidation?: boolean;
  /**
   * Also invalidate when the write is refused (see {@link InvalidateOnError}). Default `true`
   * with `optimistic`, else `false`; `false` opts out.
   */
  invalidateOnError?: InvalidateOnError<TVariables>;
  /** Paint the change before the server answers (see {@link OptimisticUpdate}). */
  optimistic?: OptimisticUpdate<TVariables>;
  /**
   * The group overlapping optimistic writes coordinate in (rollback and refetch by the last one
   * standing). Default: {@link optimisticGroup} of `optimistic.queryKeys`.
   */
  mutationKey?: readonly unknown[];
  onSuccess?: (data: TData, variables: TVariables) => void;
  onError?: (error: Error, variables: TVariables) => void;
  onSettled?: (data: TData | undefined, error: Error | null, variables: TVariables) => void;
  messages?: MutationMessages<TData, TVariables>;
  useTransition?: boolean;
  showToast?: boolean;
  /** Per-call toast guard — return false to suppress toast for this invocation */
  shouldToast?: () => boolean;
  toastHandler?: ToastHandler;
}

export function useMutationWithTransition<TData, TVariables>(
  config: TransitionMutationConfig<TData, TVariables>,
) {
  const {
    mutationFn,
    invalidateQueries = [],
    onSuccess,
    onError,
    onSettled,
    messages,
    awaitInvalidation = false,
    optimistic,
    useTransition: withTransition = true,
    showToast: toast = true,
    toastHandler: instanceToast,
  } = config;
  const invalidateOnError = config.invalidateOnError ?? (optimistic ? true : undefined);
  // Optimistic writes run as a group (see `Burst`); plain ones invalidate on their own settle.
  const groupKey = optimistic
    ? (config.mutationKey ??
      optimisticGroup(optimistic.queryKeys as OptimisticUpdate<never>["queryKeys"]))
    : config.mutationKey;

  const queryClient = useQueryClient();
  const [isTransitioning, startTransition] = useTransition();

  // Stable idempotency key per mutate() call — survives TanStack Query retries.
  // Generated once in onMutate, reused if mutationFn is retried.
  const idempotencyKeyRef = useRef<string | null>(null);

  /** Invalidate: awaited (the returned promise) or in a transition behind the write. */
  const invalidate = (keys: QueryKey[]): Promise<void> | undefined => {
    if (keys.length === 0) return undefined;
    if (awaitInvalidation) return invalidateKeys(queryClient, keys);
    if (withTransition) startTransition(() => void invalidateKeys(queryClient, keys));
    else void invalidateKeys(queryClient, keys);
    return undefined;
  };
  const optimisticKeys = (variables: TVariables) => resolveKeys(optimistic?.queryKeys, variables);

  const mutation = useMutation<TData, Error, TVariables, OptimisticContext>({
    ...(groupKey ? { mutationKey: groupKey as unknown[] } : {}),
    mutationFn: (variables: TVariables) => {
      // autoIdempotency: the key minted in onMutate goes into a COPY of the request options (the
      // caller's variables are never written to), so a TanStack retry resends the same key.
      const key = idempotencyKeyRef.current;
      if (key && typeof variables === "object" && variables !== null) {
        const vars = variables as Record<string, unknown>;
        if (vars.options && typeof vars.options === "object") {
          const options = vars.options as Record<string, unknown>;
          return mutationFn({
            ...vars,
            options: { ...options, idempotencyKey: options.idempotencyKey ?? key },
          } as TVariables);
        }
      }
      return mutationFn(variables);
    },

    onMutate: async (variables) => {
      // Generate one key per mutate() call — retries reuse this same key
      idempotencyKeyRef.current = isAutoIdempotency() ? _uuid() : null;
      if (!optimistic || !groupKey) return { snapshot: undefined };
      burstOf(queryClient, groupKey);
      return {
        snapshot: await applyOptimistic(
          queryClient,
          optimisticKeys(variables),
          variables,
          optimistic.update,
        ),
      };
    },

    onSuccess: async (data, variables) => {
      const wantsInvalidation = config.shouldInvalidate?.(data) ?? true;
      let settled: Promise<void> | undefined;
      if (optimistic && groupKey) {
        if (wantsInvalidation) {
          const burst = burstOf(queryClient, groupKey);
          burst.stale = true;
          burst.keys.push(...resolveKeys(invalidateQueries, variables));
        }
      } else if (wantsInvalidation) {
        settled = invalidate(resolveKeys(invalidateQueries, variables));
      }

      const doToast = toast && (config.shouldToast?.() ?? true);
      if (doToast) showToast("success", messages, data, variables, undefined, instanceToast);
      onSuccess?.(data, variables);
      await settled;
    },

    onError: async (error, variables, context) => {
      const refetch = wantsErrorInvalidation(invalidateOnError, error, variables);
      let settled: Promise<void> | undefined;
      if (optimistic && groupKey) {
        refuseOptimistic(queryClient, groupKey, context, optimisticKeys(variables));
        if (refetch) {
          const burst = burstOf(queryClient, groupKey);
          burst.stale = true;
          burst.keys.push(
            ...resolveKeys(invalidateQueries, variables),
            ...optimisticKeys(variables),
          );
        }
      } else if (refetch) {
        settled = invalidate(resolveKeys(invalidateQueries, variables));
      }
      const doToast = toast && (config.shouldToast?.() ?? true);
      if (doToast) showToast("error", messages, null, variables, error, instanceToast);
      onError?.(error, variables);
      await settled;
    },

    onSettled: async (data, error, variables) => {
      onSettled?.(data, error, variables);
      if (optimistic && groupKey) {
        const done = settleBurst(queryClient, groupKey, awaitInvalidation);
        if (awaitInvalidation) await done;
      }
    },
  });

  const result: TransitionMutationReturn<TData, TVariables> = {
    ...mutation,
    isPending: mutation.isPending || isTransitioning,
  };
  return result;
}

// ============================================================================
// Quiet mutation: no toast, errors returned
// ============================================================================

export interface QuietMutationOptions<TData, TVariables> {
  /** What a success makes stale (prefixes). A function receives the write's variables. Default: none. */
  invalidate?: QueryKey[] | ((variables: TVariables) => QueryKey[]);
  /**
   * `mutateAsync` resolves after the invalidated queries refetched. Default `true` for a quiet
   * mutation: the caller drives its own UI from the promise, so it resolves on fresh data.
   */
  awaitInvalidation?: boolean;
  /**
   * Also invalidate when the write is refused (see {@link InvalidateOnError}). Default `true` with
   * `optimistic`, else `false`; `false` opts out.
   */
  invalidateOnError?: InvalidateOnError<TVariables>;
  /** Paint the change before the server answers (see {@link OptimisticUpdate}). */
  optimistic?: OptimisticUpdate<TVariables>;
  /**
   * TanStack mutation scope: mutations sharing an `id` run one after another, in call order (two
   * saves of one draft never race).
   */
  scope?: { id: string };
  /**
   * The mutation key. With `optimistic` it is also the group overlapping writes coordinate in;
   * default {@link optimisticGroup} of `optimistic.queryKeys`.
   */
  mutationKey?: readonly unknown[];
  onSuccess?: (data: TData, variables: TVariables) => void;
  onError?: (error: Error, variables: TVariables) => void;
  onSettled?: (data: TData | undefined, error: Error | null, variables: TVariables) => void;
}

/**
 * A mutation with NO toast, success or error: the screen owns its copy (a download, a staging
 * upload, autosave, a read mark). The error is returned (`error`, the rejected `mutateAsync`),
 * never shown. Optional invalidation (awaited by default), optimistic update with rollback, and
 * refetch on refusal, like every arc-next write. The result is TanStack's `useMutation` result.
 *
 * @example
 * const stage = useQuietMutation((input: { file: File }) => api.stage(input.file));
 * const markRead = useQuietMutation((id: string) => runRouteAction(api, markReadAction, { id }), {
 *   optimistic: { queryKeys: [KEYS.custom("feed")], update: (page, id) => markRow(page, id) },
 *   invalidate: [KEYS.all],
 * });
 */
export function useQuietMutation<TData, TVariables = void>(
  mutationFn: (variables: TVariables) => Promise<TData>,
  options: QuietMutationOptions<TData, TVariables> = {},
): UseMutationResult<TData, Error, TVariables, unknown> {
  const queryClient = useQueryClient();
  const { invalidate, awaitInvalidation = true, optimistic } = options;
  const invalidateOnError = options.invalidateOnError ?? (optimistic ? true : undefined);
  const groupKey = optimistic
    ? (options.mutationKey ??
      optimisticGroup(optimistic.queryKeys as OptimisticUpdate<never>["queryKeys"]))
    : options.mutationKey;
  const refresh = (variables: TVariables): Promise<void> | undefined => {
    const keys = resolveKeys(invalidate, variables);
    if (keys.length === 0) return undefined;
    const settled = invalidateKeys(queryClient, keys);
    return awaitInvalidation ? settled : undefined;
  };
  const optimisticKeys = (variables: TVariables) => resolveKeys(optimistic?.queryKeys, variables);

  return useMutation<TData, Error, TVariables, OptimisticContext>({
    mutationFn: (variables) => mutationFn(variables),
    ...(groupKey ? { mutationKey: groupKey as unknown[] } : {}),
    ...(options.scope ? { scope: options.scope } : {}),
    onMutate: async (variables) => {
      if (!optimistic || !groupKey) return { snapshot: undefined };
      burstOf(queryClient, groupKey);
      return {
        snapshot: await applyOptimistic(
          queryClient,
          optimisticKeys(variables),
          variables,
          optimistic.update,
        ),
      };
    },
    onSuccess: async (data, variables) => {
      if (optimistic && groupKey) {
        const burst = burstOf(queryClient, groupKey);
        const keys = resolveKeys(invalidate, variables);
        if (keys.length > 0) burst.stale = true;
        burst.keys.push(...keys);
      } else {
        await refresh(variables);
      }
      options.onSuccess?.(data, variables);
    },
    onError: async (error, variables, context) => {
      const refetch = wantsErrorInvalidation(invalidateOnError, error, variables);
      if (optimistic && groupKey) {
        refuseOptimistic(queryClient, groupKey, context, optimisticKeys(variables));
        if (refetch) {
          const burst = burstOf(queryClient, groupKey);
          burst.stale = true;
          burst.keys.push(...resolveKeys(invalidate, variables), ...optimisticKeys(variables));
        }
      } else if (refetch) {
        await refresh(variables);
      }
      options.onError?.(error, variables);
    },
    onSettled: async (data, error, variables) => {
      if (optimistic && groupKey) {
        const done = settleBurst(queryClient, groupKey, awaitInvalidation);
        if (awaitInvalidation) await done;
      }
      options.onSettled?.(data, error, variables);
    },
  });
}

// ============================================================================
// Optimistic Mutation for CRUD Factory (handles multiple matching queries)
// ============================================================================

export interface CreateOptimisticMutationConfig<TData, TVariables> {
  /** TanStack's mutation function (`(variables, context)`); a one-argument function fits too. */
  mutationFn: MutationFunction<TData, TVariables>;
  queryClient: QueryClient;
  /**
   * The caches the write snapshots, updates optimistically and rolls back. A function receives the
   * write's variables, so a write reaches only the caches of the identity it is made as (arc's CRUD
   * writes pass the lists and details of the writer's partition, never an anonymous one).
   */
  queryKeys: QueryKey[] | ((variables: TVariables) => QueryKey[]);
  /**
   * Per-cache-entry optimistic updater. Receives the concrete query key of
   * the entry being updated so a single updater can treat list, detail, and
   * aggregation caches differently (merge the doc into `[e,'detail',id]`,
   * map items inside `[e,'list',…]`, leave `[e,'aggregation',…]` untouched).
   * Return the input unchanged to skip the write for that entry.
   */
  optimisticUpdate?: (oldData: unknown, variables: TVariables, queryKey: QueryKey) => unknown;
  /**
   * The group overlapping writes coordinate in. Settled invalidation fires only from the LAST
   * pending mutation of the group (`isMutating === 1`): rapid writes produce one refetch at the end
   * instead of N racing ones, a refetch for write #1 never clobbers write #2's optimistic state,
   * and a refused write is rolled back only when no other write of the group is in flight.
   * Default: {@link optimisticGroup} of `queryKeys`.
   */
  mutationKey?: readonly unknown[];
  /** Mutation `meta` (arc's CRUD writes carry `{ arc: { entity, op } }` for `useMutationState`). */
  meta?: Record<string, unknown>;
  /**
   * What to invalidate once the group settles. Default: every key in `queryKeys` (the snapshot
   * set). A CRUD write passes the change rule (`invalidateForChange`) so an update refreshes its
   * own record, not every record of the resource. Return its promise to let `awaitInvalidation`
   * wait for it.
   */
  invalidate?: (variables: TVariables) => unknown;
  /** `mutateAsync` resolves once the invalidated queries refetched (see `useMutationWithTransition`). */
  awaitInvalidation?: boolean;
  /**
   * Refetch when the write is refused. Default `true` (the snapshot it rolled back to may itself
   * be stale); `false` opts out.
   */
  invalidateOnError?: InvalidateOnError<TVariables>;
  /**
   * Post-success cache reconciliation, run BEFORE any invalidation while the
   * optimistic state is still in place. Use to swap temp IDs for server
   * documents or seed detail caches from the response.
   */
  reconcile?: (data: TData, variables: TVariables) => void;
  onSuccess?: (data: TData, variables: TVariables) => void;
  onError?: (error: Error, variables: TVariables) => void;
  onSettled?: (data: TData | undefined, error: Error | null, variables: TVariables) => void;
  messages?: MutationMessages<TData, TVariables>;
  /** Per-call toast guard — return false to suppress toast for this invocation */
  shouldToast?: () => boolean;
  toastHandler?: ToastHandler;
}

export function useOptimisticMutation<TData, TVariables>(
  config: CreateOptimisticMutationConfig<TData, TVariables>,
) {
  const {
    mutationFn,
    queryClient,
    queryKeys,
    optimisticUpdate,
    meta,
    invalidate,
    awaitInvalidation = false,
    invalidateOnError = true,
    reconcile,
    onSuccess,
    onError,
    onSettled,
    messages,
    toastHandler: instanceToast,
  } = config;
  const groupKey =
    config.mutationKey ?? optimisticGroup(queryKeys as OptimisticUpdate<never>["queryKeys"]);

  const keysFor = (variables: TVariables) => resolveKeys(queryKeys, variables);
  /** The group's settled refetch: the caller's `invalidate`, or the collected snapshot keys. */
  const refresh = invalidate
    ? (variables: TVariables) => () => invalidate(variables)
    : () => undefined;

  return useMutation<TData, Error, TVariables, OptimisticContext>({
    mutationFn,
    mutationKey: groupKey as unknown[],
    ...(meta ? { meta } : {}),

    // Cancel BEFORE snapshotting so an in-flight response can't land between the snapshot and the
    // optimistic write (it would then be captured as "previous" and re-applied on rollback).
    onMutate: async (variables) => {
      burstOf(queryClient, groupKey);
      return {
        snapshot: await applyOptimistic(
          queryClient,
          keysFor(variables),
          variables,
          optimisticUpdate,
        ),
      };
    },

    onSuccess: async (data, variables) => {
      const doToast = config.shouldToast?.() ?? true;
      if (doToast && messages?.success)
        showToast("success", messages, data, variables, undefined, instanceToast);
      reconcile?.(data, variables);
      const burst = burstOf(queryClient, groupKey);
      burst.stale = true;
      burst.keys.push(...keysFor(variables));
      onSuccess?.(data, variables);
    },

    onError: async (error, variables, context) => {
      refuseOptimistic(queryClient, groupKey, context, keysFor(variables));
      if (wantsErrorInvalidation(invalidateOnError, error, variables)) {
        const burst = burstOf(queryClient, groupKey);
        burst.stale = true;
        burst.keys.push(...keysFor(variables));
      }
      const doToast = config.shouldToast?.() ?? true;
      if (doToast) showToast("error", messages, null, variables, error, instanceToast);
      onError?.(error, variables);
    },

    onSettled: async (data, error, variables) => {
      // Last-standing invalidation: while other writes of the group are still pending, skip — the
      // final one refetches once, with every optimistic layer already applied. (`isMutating` still
      // counts THIS mutation during its own onSettled, hence === 1, not === 0.)
      const done = settleBurst(queryClient, groupKey, awaitInvalidation, refresh(variables));
      onSettled?.(data, error, variables);
      if (awaitInvalidation) await done;
    },
  });
}
