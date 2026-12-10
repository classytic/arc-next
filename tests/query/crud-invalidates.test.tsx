import type { QueryClient, QueryKey } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type CrudApi, createCrudHooks } from "../../src/query/hooks.js";
import { configureToast } from "../../src/query/mutation.js";
import { createTestQueryClient, createWrapper } from "../harness/query-client.js";

/**
 * `defaults.invalidates`: reads a host keeps under the resource's key root with its own shape (a
 * date-range view, a per-station count) are not in the change rule's set (lists, counts,
 * aggregations, details), so a create / update / delete left them stale. The resource names them
 * once and every write refreshes them too.
 */

interface Doc {
  _id: string;
  name: string;
}

const silentToast = { success: () => {}, error: () => {} };

function mockApi(): CrudApi<Doc> {
  return {
    getAll: vi.fn().mockResolvedValue({
      method: "offset",
      data: [],
      total: 0,
      page: 1,
      pages: 1,
      hasNext: false,
    }),
    getById: vi.fn().mockResolvedValue({ _id: "1", name: "A" }),
    create: vi.fn().mockResolvedValue({ _id: "2", name: "B" }),
    update: vi.fn().mockResolvedValue({ _id: "1", name: "A2" }),
    delete: vi.fn().mockResolvedValue({ message: "Deleted", id: "1" }),
  } as unknown as CrudApi<Doc>;
}

describe("defaults.invalidates", () => {
  let queryClient: QueryClient;

  beforeEach(() => {
    queryClient = createTestQueryClient();
    configureToast(silentToast);
  });

  afterEach(() => {
    queryClient.clear();
    vi.clearAllMocks();
  });

  it("create, update and remove also invalidate the declared keys (prefix match)", async () => {
    const entityKey = `inv-${crypto.randomUUID()}`;
    const hooks = createCrudHooks<Doc>({
      api: mockApi(),
      entityKey,
      singular: "Doc",
      defaults: { invalidates: [[entityKey, "range"]] },
    });
    const rangeKey = [entityKey, "range", { from: "2026-11-01" }];
    queryClient.setQueryData(rangeKey, { items: [] });
    const { result } = renderHook(() => hooks.useActions(), {
      wrapper: createWrapper(queryClient),
    });

    for (const write of [
      () => result.current.create({ data: { name: "B" } }),
      () => result.current.update({ id: "1", data: { name: "A2" } }),
      () => result.current.remove({ id: "1" }),
    ]) {
      queryClient.setQueryData(rangeKey, { items: [] });
      expect(queryClient.getQueryState(rangeKey)?.isInvalidated).toBe(false);
      await act(async () => {
        await write();
      });
      await waitFor(() => expect(queryClient.getQueryState(rangeKey)?.isInvalidated).toBe(true));
    }
  });

  it("without it, a host key under the root is left alone (the change rule stays narrow)", async () => {
    const entityKey = `inv-${crypto.randomUUID()}`;
    const hooks = createCrudHooks<Doc>({ api: mockApi(), entityKey, singular: "Doc" });
    const rangeKey = [entityKey, "range", { from: "2026-11-01" }];
    queryClient.setQueryData(rangeKey, { items: [] });
    const spy = vi.spyOn(queryClient, "invalidateQueries");
    const { result } = renderHook(() => hooks.useActions(), {
      wrapper: createWrapper(queryClient),
    });
    await act(async () => {
      await result.current.create({ data: { name: "B" } });
    });
    await waitFor(() => expect(spy).toHaveBeenCalledWith({ queryKey: hooks.KEYS.lists() }));
    expect(queryClient.getQueryState(rangeKey)?.isInvalidated).toBe(false);
  });
});

describe("defaults.invalidates on every write hook", () => {
  let queryClient: QueryClient;

  beforeEach(() => {
    queryClient = createTestQueryClient();
    configureToast(silentToast);
  });

  afterEach(() => {
    queryClient.clear();
    vi.clearAllMocks();
  });

  function withAction(invalidates: QueryKey[]) {
    const api = {
      ...mockApi(),
      dispatchAction: vi.fn().mockResolvedValue({ _id: "1", name: "done" }),
      restore: vi.fn().mockResolvedValue({ _id: "1", name: "back" }),
    } as unknown as CrudApi<Doc>;
    const entityKey = `inv-${crypto.randomUUID()}`;
    const hooks = createCrudHooks<Doc>({
      api,
      entityKey,
      singular: "Doc",
      defaults: { invalidates },
    });
    return { api, hooks, entityKey };
  }

  it("useAction invalidates the resource's declared keys too, each once", async () => {
    const { hooks } = withAction([["kpi"]]);
    const spy = vi.spyOn(queryClient, "invalidateQueries");
    const { result } = renderHook(
      () =>
        hooks.useAction({
          action: "approve",
          // The hook names the same root again: it must still be invalidated once.
          invalidateQueries: [hooks.KEYS.lists(), ["kpi"], ["kpi", "summary"]],
        }),
      { wrapper: createWrapper(queryClient) },
    );
    await act(async () => {
      await result.current.mutateAsync({ id: "1" });
    });
    await waitFor(() => expect(spy).toHaveBeenCalledWith({ queryKey: ["kpi"] }));
    const keys = spy.mock.calls.map(([filters]) => JSON.stringify(filters?.queryKey));
    expect(keys.filter((k) => k === JSON.stringify(["kpi"]))).toHaveLength(1);
    // A key under a key already in the set is reached by the prefix, not invalidated again.
    expect(keys).not.toContain(JSON.stringify(["kpi", "summary"]));
    expect(keys).toContain(JSON.stringify(hooks.KEYS.detail("1")));
  });

  it("useCustomMutation, restore and bulk writes apply them as well", async () => {
    const { api, hooks } = withAction([["kpi"]]);
    (api as unknown as { bulkDelete: unknown }).bulkDelete = vi
      .fn()
      .mockResolvedValue({ deletedCount: 2 });
    const spy = vi.spyOn(queryClient, "invalidateQueries");
    const { result } = renderHook(
      () => ({
        custom: hooks.useCustomMutation({ mutationFn: async () => 1 }),
        actions: hooks.useActions(),
        bulk: hooks.useBulkActions(),
      }),
      { wrapper: createWrapper(queryClient) },
    );
    for (const write of [
      () => result.current.custom.mutateAsync(undefined),
      () => result.current.actions.restore({ id: "1" }),
      () => result.current.bulk.bulkRemove({ filter: { stale: true } }),
    ]) {
      spy.mockClear();
      await act(async () => {
        await write();
      });
      await waitFor(() => expect(spy).toHaveBeenCalledWith({ queryKey: ["kpi"] }));
    }
  });
});

describe("awaitInvalidation", () => {
  let queryClient: QueryClient;

  beforeEach(() => {
    queryClient = createTestQueryClient();
    configureToast(silentToast);
  });

  afterEach(() => {
    queryClient.clear();
    vi.clearAllMocks();
  });

  /** A resource whose detail refetch lands later than the write and carries a newer value. */
  function slowRefetch() {
    const api = mockApi();
    let reads = 0;
    (api.getById as ReturnType<typeof vi.fn>).mockImplementation(async () => {
      reads += 1;
      if (reads === 1) return { _id: "1", name: "A" };
      await new Promise((resolve) => setTimeout(resolve, 30));
      return { _id: "1", name: "A3" };
    });
    const entityKey = `await-${crypto.randomUUID()}`;
    const hooks = createCrudHooks<Doc>({
      api,
      entityKey,
      singular: "Doc",
      defaults: { invalidates: [[entityKey, "range"]] },
    });
    const view = renderHook(
      () => ({
        detail: hooks.useDetail("1", { public: true }),
        actions: hooks.useActions(),
      }),
      { wrapper: createWrapper(queryClient) },
    );
    return { api, hooks, entityKey, view };
  }

  it("update resolves after the record's detail (and the declared keys) refetched", async () => {
    const { view, entityKey } = slowRefetch();
    await waitFor(() => expect(view.result.current.detail.item?.name).toBe("A"));
    const rangeKey = [entityKey, "range", {}];
    queryClient.setQueryData(rangeKey, { n: 1 });

    let resolvedWith: string | undefined;
    await act(async () => {
      await view.result.current.actions.update(
        { id: "1", data: { name: "A2" } },
        { awaitInvalidation: true },
      );
      resolvedWith = (
        queryClient.getQueriesData<Doc>({ queryKey: [entityKey, "detail", "1"] })[0]?.[1] as Doc
      )?.name;
    });
    // The refetch, not the write's own answer ("A2"), is in the cache when update() resolves.
    expect(resolvedWith).toBe("A3");
    expect(queryClient.getQueryState(rangeKey)?.isInvalidated).toBe(true);
  });

  it("without it, update resolves with the write's answer while the refetch is still running", async () => {
    const { view, entityKey } = slowRefetch();
    await waitFor(() => expect(view.result.current.detail.item?.name).toBe("A"));
    let resolvedWith: string | undefined;
    await act(async () => {
      await view.result.current.actions.update({ id: "1", data: { name: "A2" } });
      resolvedWith = (
        queryClient.getQueriesData<Doc>({ queryKey: [entityKey, "detail", "1"] })[0]?.[1] as Doc
      )?.name;
    });
    expect(resolvedWith).toBe("A2");
    await waitFor(() => expect(view.result.current.detail.item?.name).toBe("A3"));
  });

  it("a burst: each awaiting write resolves once the last write's invalidation refetched", async () => {
    const { view, api, entityKey } = slowRefetch();
    await waitFor(() => expect(view.result.current.detail.item?.name).toBe("A"));
    (api.update as ReturnType<typeof vi.fn>).mockImplementation(async ({ id }: { id: string }) => ({
      _id: id,
      name: "B",
    }));
    let resolvedWith: string | undefined;
    await act(async () => {
      await Promise.all([
        view.result.current.actions.update(
          { id: "1", data: { name: "x" } },
          { awaitInvalidation: true },
        ),
        view.result.current.actions.update(
          { id: "2", data: { name: "y" } },
          { awaitInvalidation: true },
        ),
      ]);
      resolvedWith = (
        queryClient.getQueriesData<Doc>({ queryKey: [entityKey, "detail", "1"] })[0]?.[1] as Doc
      )?.name;
    });
    // Both resolved only after the burst's one invalidation refetched the record (not "B").
    expect(resolvedWith).toBe("A3");
  });

  it("useAction: mutateAsync resolves after the invalidated queries refetched", async () => {
    const api = {
      ...mockApi(),
      dispatchAction: vi.fn().mockResolvedValue({ ok: true }),
    } as unknown as CrudApi<Doc>;
    let reads = 0;
    (api.getById as ReturnType<typeof vi.fn>).mockImplementation(async () => {
      reads += 1;
      await new Promise((resolve) => setTimeout(resolve, reads === 1 ? 0 : 30));
      return { _id: "1", name: reads === 1 ? "A" : "approved" };
    });
    const hooks = createCrudHooks<Doc>({
      api,
      entityKey: `act-${crypto.randomUUID()}`,
      singular: "Doc",
    });
    const view = renderHook(
      () => ({
        detail: hooks.useDetail("1", { public: true }),
        approve: hooks.useAction({ action: "approve", awaitInvalidation: true }),
      }),
      { wrapper: createWrapper(queryClient) },
    );
    await waitFor(() => expect(view.result.current.detail.item?.name).toBe("A"));
    let resolvedWith: string | undefined;
    await act(async () => {
      await view.result.current.approve.mutateAsync({ id: "1" });
      resolvedWith = (
        queryClient.getQueriesData<Doc>({ queryKey: hooks.KEYS.detail("1") })[0]?.[1] as Doc
      )?.name;
    });
    expect(reads).toBe(2);
    expect(resolvedWith).toBe("approved");
  });
});

describe("invalidateOnError", () => {
  let queryClient: QueryClient;

  beforeEach(() => {
    queryClient = createTestQueryClient();
    configureToast(silentToast);
  });

  afterEach(() => {
    queryClient.clear();
    vi.clearAllMocks();
  });

  function refusing(defaults: { invalidateOnError?: boolean } = {}) {
    const api = mockApi();
    (api.update as ReturnType<typeof vi.fn>).mockRejectedValue(new Error("stale version"));
    const hooks = createCrudHooks<Doc>({
      api,
      entityKey: `err-${crypto.randomUUID()}`,
      singular: "Doc",
      defaults,
    });
    const view = renderHook(
      () => ({ detail: hooks.useDetail("1", { public: true }), actions: hooks.useActions() }),
      { wrapper: createWrapper(queryClient) },
    );
    return { api, view };
  }

  it("a refused update refetches the record when asked per call (and the call can await it)", async () => {
    const { api, view } = refusing();
    await waitFor(() => expect(view.result.current.detail.item?.name).toBe("A"));
    expect(api.getById).toHaveBeenCalledTimes(1);
    await act(async () => {
      await view.result.current.actions
        .update(
          { id: "1", data: { name: "A2" } },
          { invalidateOnError: true, awaitInvalidation: true },
        )
        .catch(() => undefined);
      // Awaited: the record was read again before the rejection reached the caller.
      expect(api.getById).toHaveBeenCalledTimes(2);
    });
  });

  it("defaults.invalidateOnError sets it for the resource; without it the detail is not refetched", async () => {
    const plain = refusing();
    await waitFor(() => expect(plain.view.result.current.detail.item?.name).toBe("A"));
    await act(async () => {
      await plain.view.result.current.actions
        .update({ id: "1", data: { name: "A2" } }, { awaitInvalidation: true })
        .catch(() => undefined);
    });
    expect(plain.api.getById).toHaveBeenCalledTimes(1);

    const declared = refusing({ invalidateOnError: true });
    await waitFor(() => expect(declared.view.result.current.detail.item?.name).toBe("A"));
    await act(async () => {
      await declared.view.result.current.actions
        .update({ id: "1", data: { name: "A2" } }, { awaitInvalidation: true })
        .catch(() => undefined);
    });
    expect(declared.api.getById).toHaveBeenCalledTimes(2);
  });

  it("useAction: invalidateOnError refetches the acted-on record on a refusal", async () => {
    const api = {
      ...mockApi(),
      dispatchAction: vi.fn().mockRejectedValue(new Error("conflict")),
    } as unknown as CrudApi<Doc>;
    const hooks = createCrudHooks<Doc>({
      api,
      entityKey: `ae-${crypto.randomUUID()}`,
      singular: "Doc",
    });
    const view = renderHook(
      () => ({
        detail: hooks.useDetail("1", { public: true }),
        approve: hooks.useAction({
          action: "approve",
          invalidateOnError: true,
          awaitInvalidation: true,
        }),
      }),
      { wrapper: createWrapper(queryClient) },
    );
    await waitFor(() => expect(view.result.current.detail.item?.name).toBe("A"));
    await act(async () => {
      await view.result.current.approve.mutateAsync({ id: "1" }).catch(() => undefined);
    });
    expect(api.getById).toHaveBeenCalledTimes(2);
  });
});
