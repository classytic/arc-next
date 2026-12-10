import { QueryClient } from "@tanstack/react-query";
import { renderHook, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type CrudApi, createCrudHooks } from "../../src/query/hooks.js";
import { useApiQuery, useListQuery } from "../../src/query/query.js";
import { makeQueryClient } from "../../src/query/query-client.js";
import { createWrapper } from "../harness/query-client.js";

/**
 * Freshness: read hooks inherit the QueryClient's defaults (staleTime, gcTime, retry,
 * refetchOnWindowFocus) unless the resource (`defaults`) or the call sets a value. They add none.
 */

interface Doc {
  _id: string;
  name: string;
}

function api(): CrudApi<Doc> {
  return {
    getAll: vi.fn().mockResolvedValue({ method: "offset", data: [], total: 0, page: 1, pages: 1 }),
    getById: vi.fn().mockResolvedValue({ _id: "1", name: "A" }),
    create: vi.fn(),
    update: vi.fn(),
    delete: vi.fn(),
    count: vi.fn().mockResolvedValue(3),
  } as unknown as CrudApi<Doc>;
}

const optionsOf = (client: QueryClient, key: readonly unknown[]) =>
  client.getQueryCache().findAll({ queryKey: key as unknown[] })[0]?.options as
    | { staleTime?: unknown; gcTime?: unknown; retry?: unknown }
    | undefined;

function setup(
  defaults: { staleTime?: number } = {},
  client = makeQueryClient({ staleTime: 30_000, retry: 2 }),
) {
  const hooks = createCrudHooks<Doc>({
    api: api(),
    entityKey: `fresh-${crypto.randomUUID()}`,
    singular: "Doc",
    defaults,
  });
  return { hooks, client, wrapper: createWrapper(client) };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("freshness inherits the QueryClient", () => {
  it("useList / useDetail / useCount take the client's staleTime and retry when the resource sets none", async () => {
    const { hooks, client, wrapper } = setup();
    const view = renderHook(
      () => ({
        list: hooks.useList({}, { public: true }),
        detail: hooks.useDetail("1", { public: true }),
        count: hooks.useCount({}, { public: true }),
      }),
      { wrapper },
    );
    await waitFor(() => expect(view.result.current.detail.item).not.toBeNull());
    for (const prefix of [hooks.KEYS.lists(), hooks.KEYS.detail("1"), hooks.KEYS.counts()]) {
      const opts = optionsOf(client, prefix);
      expect(opts?.staleTime).toBe(30_000);
      // The client's retry rule, not a hook-forced `0`.
      expect(typeof opts?.retry).toBe("function");
    }
  });

  it("a resource's defaults.staleTime wins over the client, a per-call value over both", async () => {
    const { hooks, client, wrapper } = setup({ staleTime: 600_000 });
    const view = renderHook(
      () => ({
        list: hooks.useList({}, { public: true }),
        call: hooks.useList({ page: 2 }, { public: true, staleTime: 1_000 }),
      }),
      { wrapper },
    );
    await waitFor(() => expect(view.result.current.call.isSuccess).toBe(true));
    expect(optionsOf(client, hooks.KEYS.list({}))?.staleTime).toBe(600_000);
    expect(optionsOf(client, hooks.KEYS.list({ page: 2 }))?.staleTime).toBe(1_000);
  });

  it("useListQuery and useApiQuery add no freshness of their own", async () => {
    const client = makeQueryClient({ staleTime: 45_000 });
    const wrapper = createWrapper(client);
    renderHook(
      () => ({
        list: useListQuery({ queryKey: ["fl"], queryFn: async () => [] }),
        api: useApiQuery({ queryKey: ["fa"], queryFn: async () => 1 }),
      }),
      { wrapper },
    );
    await waitFor(() => expect(client.getQueryData(["fa"])).toBe(1));
    expect(optionsOf(client, ["fl"])?.staleTime).toBe(45_000);
    expect(optionsOf(client, ["fa"])?.staleTime).toBe(45_000);
  });
});

describe("dev warning: a QueryClient with no default staleTime", () => {
  it("warns once per client when a read has no freshness of its own, pointing at getQueryClient()", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { hooks, wrapper } = setup(
      {},
      new QueryClient({ defaultOptions: { queries: { retry: false } } }),
    );
    const view = renderHook(
      () => ({ a: hooks.useList({}, { public: true }), b: hooks.useDetail("1", { public: true }) }),
      { wrapper },
    );
    await waitFor(() => expect(view.result.current.b.item).not.toBeNull());
    const ours = warn.mock.calls.filter(([m]) => String(m).includes("[arc-next]"));
    expect(ours).toHaveLength(1);
    expect(String(ours[0]?.[0])).toContain("getQueryClient()");
  });

  it("is silent under arc's client, or when the resource sets a staleTime", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const arc = setup();
    renderHook(() => arc.hooks.useList({}, { public: true }), { wrapper: arc.wrapper });
    const own = setup({ staleTime: 1_000 }, new QueryClient());
    renderHook(() => own.hooks.useList({}, { public: true }), { wrapper: own.wrapper });
    expect(warn.mock.calls.filter(([m]) => String(m).includes("[arc-next]"))).toHaveLength(0);
  });
});
