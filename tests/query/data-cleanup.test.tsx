/**
 * `createDataCleanupHooks`: each hook hits the route its server module mounts, a run sends the
 * previewed plan's own digest and confirmation phrase (no typed phrase), run status polls until a
 * terminal state, and archive runs carry the optional `partition`.
 */
import { act, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { configureClient } from "../../src/client/client.js";
import {
  type CleanupPlan,
  type CleanupRun,
  createDataCleanupHooks,
} from "../../src/query/data-cleanup.js";
import { renderWithClient } from "../harness/query-client.js";

interface Seen {
  method: string;
  path: string;
  search: string;
  body: unknown;
}

const PLAN: CleanupPlan = {
  recipeId: "cleanup.disposable",
  parameters: { before: "2026-12-01T00:00:00Z" },
  items: [{ stepId: "holds", resource: "expired holds", estimated: 4 }],
  retains: [],
  blockers: [],
  rebuildActions: [],
  warnings: [],
  estimatedTotal: 4,
  protectedTotal: 0,
  excludeSteps: ["otp"],
  confirmationPhrase: "REMOVE DISPOSABLE",
  digest: "d".repeat(64),
};

const run = (status: CleanupRun["status"]): CleanupRun =>
  ({ id: "r1", recipeId: PLAN.recipeId, status, sealedPlan: PLAN }) as CleanupRun;

let seen: Seen[];
let runStatuses: CleanupRun["status"][];
let fetchMock: ReturnType<typeof vi.spyOn>;

function answer(method: string, path: string, body: unknown): unknown {
  if (method === "GET" && path === "/api/governance/data-cleanup/recipes") {
    return {
      recipes: [
        {
          id: "cleanup.disposable",
          label: "Remove disposable data",
          destructive: true,
          parameters: {
            type: "object",
            properties: { before: { type: "string", format: "date-time" } },
            required: ["before"],
            additionalProperties: false,
          },
          confirmationPhrase: "REMOVE DISPOSABLE",
        },
      ],
    };
  }
  if (path === "/api/governance/data-cleanup/preview") return PLAN;
  if (path === "/api/governance/data-cleanup/runs") return run("queued");
  if (method === "GET" && path === "/api/governance/data-cleanup/runs/r1") {
    return run(runStatuses.shift() ?? "completed");
  }
  if (path === "/api/governance/data-cleanup/runs/r1/action") {
    return run((body as { action: string }).action === "cancel" ? "cancelled" : "queued");
  }
  if (path === "/api/governance/cleanup-runs")
    return { method: "offset", data: [run("completed")] };
  if (path === "/api/governance/cleanup-evidence") return { method: "offset", data: [] };
  if (path === "/api/archives/run") return { _id: "a1", ...(body as object) };
  if (path === "/api/archives/download/a1") return { url: "https://signed", expiresIn: 300 };
  if (path === "/api/archives") return { method: "offset", data: [] };
  throw new Error(`unexpected ${method} ${path}`);
}

beforeEach(() => {
  seen = [];
  runStatuses = [];
  configureClient({ baseUrl: "http://api.test" });
  fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init = {}) => {
    const url = new URL(String(input));
    const method = (init.method ?? "GET").toUpperCase();
    const body = typeof init.body === "string" ? JSON.parse(init.body) : undefined;
    seen.push({ method, path: url.pathname, search: url.search, body });
    return new Response(JSON.stringify(answer(method, url.pathname, body)), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  });
});

afterEach(() => fetchMock.mockRestore());

const hooks = createDataCleanupHooks({ api: { basePath: "/api" }, pollMs: 10 });

describe("createDataCleanupHooks", () => {
  it("useRecipes reads the recipes with their parameter schema and phrase", async () => {
    const { result } = renderWithClient(() => hooks.useRecipes());
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(result.current.data?.[0]).toMatchObject({
      id: "cleanup.disposable",
      confirmationPhrase: "REMOVE DISPOSABLE",
      parameters: { required: ["before"] },
    });
  });

  it("useCleanupPreview posts the recipe, parameters and exclusions", async () => {
    const { result } = renderWithClient(() => hooks.useCleanupPreview());
    const plan = await act(() =>
      result.current.mutateAsync({
        recipe: "cleanup.disposable",
        parameters: { before: "2026-12-01T00:00:00Z" },
        excludeSteps: ["otp"],
      }),
    );
    expect(seen[0]).toMatchObject({
      method: "POST",
      path: "/api/governance/data-cleanup/preview",
      body: {
        recipe: "cleanup.disposable",
        parameters: { before: "2026-12-01T00:00:00Z" },
        excludeSteps: ["otp"],
      },
    });
    expect(plan.digest).toBe(PLAN.digest);
  });

  it("useRunCleanup sends the previewed plan with its own confirmation phrase", async () => {
    const { result, client } = renderWithClient(() => hooks.useRunCleanup());
    await act(() => result.current.mutateAsync({ plan: PLAN, reason: "nightly" }));
    expect(seen[0]).toEqual({
      method: "POST",
      path: "/api/governance/data-cleanup/runs",
      search: "",
      body: {
        recipe: "cleanup.disposable",
        parameters: PLAN.parameters,
        excludeSteps: ["otp"],
        planDigest: PLAN.digest,
        reason: "nightly",
        confirmation: "REMOVE DISPOSABLE",
      },
    });
    // The returned run seeds the live entry the status hook reads.
    expect(client.getQueryData(hooks.queries.run("r1").queryKey)).toMatchObject({
      status: "queued",
    });
  });

  it("useCleanupRun polls until the run is terminal, then stops", async () => {
    runStatuses = ["queued", "running", "finalizing", "completed"];
    const { result } = renderWithClient(() => hooks.useCleanupRun("r1"));
    await waitFor(() => expect(result.current.data?.status).toBe("completed"));
    const polls = () => seen.filter((s) => s.path.endsWith("/runs/r1")).length;
    const settledAt = polls();
    expect(settledAt).toBe(4);
    await new Promise((r) => setTimeout(r, 50));
    expect(polls()).toBe(settledAt);
  });

  it("useCleanupRun does not fetch without an id", async () => {
    renderWithClient(() => hooks.useCleanupRun(undefined));
    await new Promise((r) => setTimeout(r, 20));
    expect(seen).toEqual([]);
  });

  it("cancel and retry post the run action", async () => {
    const cancel = renderWithClient(() => hooks.useCancelCleanupRun());
    await act(() => cancel.result.current.mutateAsync({ id: "r1", reason: "wrong day" }));
    const retry = renderWithClient(() => hooks.useRetryCleanupRun());
    await act(() => retry.result.current.mutateAsync({ id: "r1" }));
    expect(seen.map((s) => [s.method, s.path, s.body])).toEqual([
      [
        "POST",
        "/api/governance/data-cleanup/runs/r1/action",
        { action: "cancel", reason: "wrong day" },
      ],
      ["POST", "/api/governance/data-cleanup/runs/r1/action", { action: "retry" }],
    ]);
    expect(cancel.result.current.data?.status).toBe("cancelled");
  });

  it("reads run history and evidence from the governance resources", async () => {
    const runs = renderWithClient(() => hooks.useCleanupRuns({ status: "completed" }));
    const evidence = renderWithClient(() => hooks.useCleanupEvidence());
    await waitFor(() => expect(runs.result.current.isSuccess).toBe(true));
    await waitFor(() => expect(evidence.result.current.isSuccess).toBe(true));
    expect(seen.map((s) => `${s.method} ${s.path}`).sort()).toEqual([
      "GET /api/governance/cleanup-evidence",
      "GET /api/governance/cleanup-runs",
    ]);
    expect(seen.find((s) => s.path.endsWith("/cleanup-runs"))?.search).toContain(
      "status=completed",
    );
  });

  it("useRunArchive posts the range with the partition and refreshes the archive list", async () => {
    const { result, client } = renderWithClient(() => ({
      list: hooks.useArchives(),
      run: hooks.useRunArchive(),
    }));
    await waitFor(() => expect(result.current.list.isSuccess).toBe(true));
    await act(() =>
      result.current.run.mutateAsync({
        type: "scans",
        rangeFrom: "2026-01-01",
        rangeTo: "2026-06-30",
        partition: "match-7",
      }),
    );
    expect(seen.find((s) => s.path === "/api/archives/run")?.body).toEqual({
      type: "scans",
      rangeFrom: "2026-01-01",
      rangeTo: "2026-06-30",
      partition: "match-7",
    });
    await waitFor(() => expect(seen.filter((s) => s.path === "/api/archives")).toHaveLength(2));
    expect(client.isMutating()).toBe(0);
  });

  it("useArchiveDownload fetches the signed link on demand", async () => {
    const { result } = renderWithClient(() => hooks.useArchiveDownload());
    expect(seen).toEqual([]);
    const link = await act(() => result.current.mutateAsync({ id: "a1" }));
    expect(link).toEqual({ url: "https://signed", expiresIn: 300 });
    expect(seen[0]).toMatchObject({ method: "GET", path: "/api/archives/download/a1" });
  });

  it("honours custom mount points", async () => {
    const custom = createDataCleanupHooks({
      api: { basePath: "/api" },
      paths: { cleanup: "/admin/cleanup/" },
    });
    fetchMock.mockImplementationOnce(async (input: string | URL | Request) => {
      seen.push({
        method: "GET",
        path: new URL(String(input)).pathname,
        search: "",
        body: undefined,
      });
      return new Response(JSON.stringify({ recipes: [] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    });
    const { result } = renderWithClient(() => custom.useRecipes());
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(seen[0]?.path).toBe("/api/admin/cleanup/recipes");
  });
});
