import { type QueryClient, useQuery } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type CrudApi, createCrudHooks } from "../../src/query/hooks.js";
import {
  configureToast,
  optimisticGroup,
  useOptimisticMutation,
  useQuietMutation,
} from "../../src/query/mutation.js";
import { createTestQueryClient, createWrapper } from "../harness/query-client.js";

/**
 * Optimistic writes on every write hook: the change is painted at once, rolled back on a refusal
 * when no other write of its group is in flight, and the caches refetch after a refusal by default
 * (the snapshot may itself be stale). Overlapping writes never erase each other's paint.
 */

type Feed = { rows: string[] };
const paint = (old: unknown, row: string) => (old ? { rows: [...(old as Feed).rows, row] } : old);
const later = <T,>(ms: number, value: T, fail = false) =>
  new Promise<T>((resolve, reject) =>
    setTimeout(() => (fail ? reject(new Error("refused")) : resolve(value)), ms),
  );

let queryClient: QueryClient;
let toast: {
  success: ReturnType<typeof vi.fn<(m: string) => void>>;
  error: ReturnType<typeof vi.fn<(m: string) => void>>;
};

beforeEach(() => {
  queryClient = createTestQueryClient();
  toast = { success: vi.fn<(m: string) => void>(), error: vi.fn<(m: string) => void>() };
  configureToast(toast);
});

afterEach(() => {
  queryClient.clear();
});

/** A mounted feed whose server truth is `server.rows`. */
function feed(server: Feed) {
  const read = vi.fn(async () => ({ rows: [...server.rows] }));
  return { read, useFeed: () => useQuery({ queryKey: ["feed"], queryFn: read }) };
}

describe("useQuietMutation", () => {
  it("never toasts; the error is returned; invalidation is awaited", async () => {
    const server = { rows: ["x"] };
    const { read, useFeed } = feed(server);
    const view = renderHook(
      () => ({
        feed: useFeed(),
        ok: useQuietMutation(async () => "done", { invalidate: [["feed"]] }),
        bad: useQuietMutation(async () => {
          throw new Error("nope");
        }),
      }),
      { wrapper: createWrapper(queryClient) },
    );
    await waitFor(() => expect(view.result.current.feed.data).toEqual({ rows: ["x"] }));
    server.rows = ["x", "y"];
    await act(async () => {
      await view.result.current.ok.mutateAsync();
      // Resolved after the feed refetched.
      expect(queryClient.getQueryData(["feed"])).toEqual({ rows: ["x", "y"] });
    });
    expect(read).toHaveBeenCalledTimes(2);
    await act(async () => {
      await view.result.current.bad.mutateAsync().catch(() => undefined);
    });
    await waitFor(() => expect(view.result.current.bad.error?.message).toBe("nope"));
    expect(toast.success).not.toHaveBeenCalled();
    expect(toast.error).not.toHaveBeenCalled();
  });

  it("optimistic: painted at once, rolled back on refusal, then refetched (default invalidateOnError)", async () => {
    const server = { rows: ["x", "server-side"] };
    const { read, useFeed } = feed({ rows: ["x"] });
    const view = renderHook(
      () => ({
        feed: useFeed(),
        add: useQuietMutation((row: string) => later(150, row, true), {
          optimistic: { queryKeys: [["feed"]], update: paint },
        }),
      }),
      { wrapper: createWrapper(queryClient) },
    );
    await waitFor(() => expect(view.result.current.feed.data).toEqual({ rows: ["x"] }));
    read.mockImplementation(async () => ({ rows: [...server.rows] }));
    let pending: Promise<unknown> = Promise.resolve();
    act(() => {
      pending = view.result.current.add.mutateAsync("new").catch(() => undefined);
    });
    await waitFor(() => expect(queryClient.getQueryData(["feed"])).toEqual({ rows: ["x", "new"] }));
    await act(async () => {
      await pending;
    });
    // Refetched after the refusal, so the cache is the server's, not the pre-write snapshot.
    expect(queryClient.getQueryData(["feed"])).toEqual({ rows: ["x", "server-side"] });
  });

  it("invalidateOnError: false opts out of the refetch after a refused optimistic write", async () => {
    const { read, useFeed } = feed({ rows: ["x"] });
    const view = renderHook(
      () => ({
        feed: useFeed(),
        add: useQuietMutation((row: string) => later(5, row, true), {
          optimistic: { queryKeys: [["feed"]], update: paint },
          invalidateOnError: false,
        }),
      }),
      { wrapper: createWrapper(queryClient) },
    );
    await waitFor(() => expect(view.result.current.feed.data).toEqual({ rows: ["x"] }));
    await act(async () => {
      await view.result.current.add.mutateAsync("new").catch(() => undefined);
    });
    expect(queryClient.getQueryData(["feed"])).toEqual({ rows: ["x"] });
    expect(read).toHaveBeenCalledTimes(1);
  });

  it("two overlapping optimistic writes: the first's refusal does not erase the second's paint", async () => {
    const { read, useFeed } = feed({ rows: [] });
    const view = renderHook(
      () => ({
        feed: useFeed(),
        // Two hook instances (two rows), one group: the caches they paint.
        a: useQuietMutation((row: string) => later(10, row, true), {
          optimistic: { queryKeys: [["feed"]], update: paint },
        }),
        b: useQuietMutation((row: string) => later(40, row), {
          optimistic: { queryKeys: [["feed"]], update: paint },
        }),
      }),
      { wrapper: createWrapper(queryClient) },
    );
    await waitFor(() => expect(view.result.current.feed.data).toEqual({ rows: [] }));
    read.mockImplementation(async () => ({ rows: ["b"] }));
    let first: Promise<unknown> = Promise.resolve();
    let second: Promise<unknown> = Promise.resolve();
    act(() => {
      first = view.result.current.a.mutateAsync("a").catch(() => undefined);
      second = view.result.current.b.mutateAsync("b");
    });
    // A is refused at 10 ms, B lands at 40 ms: look in between.
    await act(async () => {
      await later(20, null);
    });
    // A's rollback would have restored `[]`; the burst keeps B's paint until it settles.
    expect((queryClient.getQueryData(["feed"]) as Feed).rows).toContain("b");
    expect(read).toHaveBeenCalledTimes(1);
    await act(async () => {
      await Promise.all([first, second]);
    });
    // One refetch when the last write settled: server truth, A's paint gone.
    expect(queryClient.getQueryData(["feed"])).toEqual({ rows: ["b"] });
    expect(read).toHaveBeenCalledTimes(2);
  });
});

describe("useOptimisticMutation and useAction share the burst rule", () => {
  it("useOptimisticMutation with no mutationKey: overlapping writes, the first refused", async () => {
    const { read, useFeed } = feed({ rows: [] });
    const make = (ms: number, fail: boolean) => () =>
      useOptimisticMutation<string, string>({
        mutationFn: (row) => later(ms, row, fail),
        queryClient,
        queryKeys: [["feed"]],
        optimisticUpdate: paint,
        shouldToast: () => false,
      });
    const useA = make(10, true);
    const useB = make(40, false);
    const view = renderHook(() => ({ feed: useFeed(), a: useA(), b: useB() }), {
      wrapper: createWrapper(queryClient),
    });
    await waitFor(() => expect(view.result.current.feed.data).toEqual({ rows: [] }));
    read.mockImplementation(async () => ({ rows: ["b"] }));
    let first: Promise<unknown> = Promise.resolve();
    let second: Promise<unknown> = Promise.resolve();
    act(() => {
      first = view.result.current.a.mutateAsync("a").catch(() => undefined);
      second = view.result.current.b.mutateAsync("b");
    });
    await act(async () => {
      await later(20, null);
    });
    expect((queryClient.getQueryData(["feed"]) as Feed).rows).toContain("b");
    await act(async () => {
      await Promise.all([first, second]);
    });
    await waitFor(() => expect(queryClient.getQueryData(["feed"])).toEqual({ rows: ["b"] }));
  });

  it("useAction optimistic: the first refusal keeps a concurrent paint, one refetch at the end", async () => {
    let calls = 0;
    const api = {
      getAll: vi.fn(),
      getById: vi.fn(),
      create: vi.fn(),
      update: vi.fn(),
      delete: vi.fn(),
      dispatchAction: vi.fn(async ({ id }: { id: string }) => {
        calls += 1;
        return later(calls === 1 ? 10 : 40, { id }, calls === 1);
      }),
    } as unknown as CrudApi<{ _id: string }>;
    const hooks = createCrudHooks<{ _id: string }>({ api, entityKey: "rows", singular: "Row" });
    const read = vi.fn(async () => ({ rows: ["b"] }));
    const view = renderHook(
      () => ({
        feed: useQuery({ queryKey: hooks.KEYS.custom("feed"), queryFn: read }),
        mark: hooks.useAction<unknown, Record<string, unknown>>({
          action: "mark",
          optimistic: {
            queryKeys: [hooks.KEYS.custom("feed")],
            update: (old, vars) => paint(old, vars.id),
          },
        }),
      }),
      { wrapper: createWrapper(queryClient) },
    );
    await waitFor(() => expect(view.result.current.feed.data).toEqual({ rows: ["b"] }));
    queryClient.setQueryData(hooks.KEYS.custom("feed"), { rows: [] });
    let first: Promise<unknown> = Promise.resolve();
    let second: Promise<unknown> = Promise.resolve();
    act(() => {
      first = view.result.current.mark.mutateAsync({ id: "a" }).catch(() => undefined);
      second = view.result.current.mark.mutateAsync({ id: "b" });
    });
    await act(async () => {
      await later(20, null);
    });
    expect((queryClient.getQueryData(hooks.KEYS.custom("feed")) as Feed).rows).toContain("b");
    await act(async () => {
      await Promise.all([first, second]);
    });
    await waitFor(() =>
      expect(queryClient.getQueryData(hooks.KEYS.custom("feed"))).toEqual({ rows: ["b"] }),
    );
    expect(toast.error).toHaveBeenCalledTimes(1);
  });

  it("optimisticGroup: the painted roots, else the resource, else one global group", () => {
    expect(optimisticGroup([["b", 1], ["a"], ["b", 2]])).toEqual(["arc-optimistic", "a", "b"]);
    expect(optimisticGroup(() => [], "orders")).toEqual(["arc-optimistic", "orders"]);
    expect(optimisticGroup(() => [])).toEqual(["arc-optimistic"]);
  });
});
