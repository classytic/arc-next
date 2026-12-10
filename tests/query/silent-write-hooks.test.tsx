import type { QueryClient } from "@tanstack/react-query";
import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type CrudApi, createCrudHooks } from "../../src/query/hooks.js";
import { configureToast } from "../../src/query/mutation.js";
import { defineRouteAction, type RouteApi } from "../../src/sdk/actions.js";
import { useRouteAction } from "../../src/sdk/hooks.js";
import { createTestQueryClient, createWrapper } from "../harness/query-client.js";

/**
 * `silent` on the write hooks: a screen that shows its own feedback gets no toast from `useAction`,
 * `useCustomMutation` or `useRouteAction` (success or error), while the error still rejects. The
 * hooks return TanStack's full mutation result (`variables`, `status`, `isIdle`).
 */

interface Doc {
  _id: string;
  name: string;
}

const toast = { success: vi.fn(), error: vi.fn() };

function hooksFor(entityKey: string) {
  const api = {
    getAll: vi.fn(),
    getById: vi.fn(),
    create: vi.fn(),
    update: vi.fn(),
    delete: vi.fn(),
    action: vi.fn().mockRejectedValue(new Error("refused")),
  } as unknown as CrudApi<Doc>;
  return createCrudHooks<Doc>({ api, entityKey, singular: "Doc" });
}

describe("silent write hooks", () => {
  let queryClient: QueryClient;

  beforeEach(() => {
    queryClient = createTestQueryClient();
    configureToast(toast);
  });

  afterEach(() => {
    queryClient.clear();
    vi.clearAllMocks();
  });

  it("useCustomMutation: silent shows no toast on error or success; the error still rejects", async () => {
    const hooks = hooksFor(`s-${crypto.randomUUID()}`);
    const fail = vi.fn().mockRejectedValue(new Error("refused"));
    const { result } = renderHook(
      () => hooks.useCustomMutation({ mutationFn: fail, silent: true }),
      { wrapper: createWrapper(queryClient) },
    );
    await act(async () => {
      await expect(result.current.mutateAsync({ n: 1 })).rejects.toThrow("refused");
    });
    expect(toast.error).not.toHaveBeenCalled();

    const ok = renderHook(
      () =>
        hooks.useCustomMutation({
          mutationFn: async () => "done",
          silent: true,
          messages: { success: "Saved" },
        }),
      { wrapper: createWrapper(queryClient) },
    );
    await act(async () => {
      await ok.result.current.mutateAsync(undefined);
    });
    expect(toast.success).not.toHaveBeenCalled();
  });

  it("useCustomMutation without silent still toasts the error", async () => {
    const hooks = hooksFor(`s-${crypto.randomUUID()}`);
    const { result } = renderHook(
      () =>
        hooks.useCustomMutation({ mutationFn: vi.fn().mockRejectedValue(new Error("refused")) }),
      { wrapper: createWrapper(queryClient) },
    );
    await act(async () => {
      await expect(result.current.mutateAsync({})).rejects.toThrow("refused");
    });
    expect(toast.error).toHaveBeenCalledTimes(1);
  });

  it("useAction: silent shows no error toast", async () => {
    const hooks = hooksFor(`s-${crypto.randomUUID()}`);
    const { result } = renderHook(() => hooks.useAction({ action: "post", silent: true }), {
      wrapper: createWrapper(queryClient),
    });
    await act(async () => {
      await expect(result.current.mutateAsync({ id: "1" })).rejects.toThrow();
    });
    expect(toast.error).not.toHaveBeenCalled();
  });

  it("useRouteAction forwards silent", async () => {
    const hooks = hooksFor(`s-${crypto.randomUUID()}`);
    const api: RouteApi = {
      invokeRoute: vi.fn().mockRejectedValue(new Error("refused")),
      dispatchAction: vi.fn(),
    };
    const run = defineRouteAction<{ n: number }>({
      key: "test.silent-run",
      method: "POST",
      path: () => "/x",
      fallback: { error: "Failed" },
    });
    const { result } = renderHook(() => useRouteAction(hooks, api, run, { silent: true }), {
      wrapper: createWrapper(queryClient),
    });
    await act(async () => {
      await expect(result.current.mutateAsync({ n: 1 })).rejects.toThrow("refused");
    });
    expect(toast.error).not.toHaveBeenCalled();
  });

  it("returns TanStack's mutation result: variables, status, isIdle", async () => {
    const hooks = hooksFor(`s-${crypto.randomUUID()}`);
    const { result } = renderHook(
      () =>
        hooks.useCustomMutation({ mutationFn: async (v: { n: number }) => v.n * 2, silent: true }),
      { wrapper: createWrapper(queryClient) },
    );
    expect(result.current.isIdle).toBe(true);
    expect(result.current.status).toBe("idle");
    await act(async () => {
      await result.current.mutateAsync({ n: 2 });
    });
    expect(result.current.status).toBe("success");
    expect(result.current.variables).toEqual({ n: 2 });
    expect(result.current.data).toBe(4);
  });
});
