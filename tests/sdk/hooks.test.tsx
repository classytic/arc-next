import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getBasePath, getBaseUrl } from "../../src/client/client.js";
import { type CrudApi, createCrudHooks } from "../../src/query/hooks.js";
import { configureToast } from "../../src/query/mutation.js";
import { defineCommitAction, defineRouteAction, type RouteApi } from "../../src/sdk/actions.js";
import { clearServerErrors } from "../../src/sdk/error-capture.js";
import {
  useDownload,
  useQuietRouteAction,
  useResourceAction,
  useRouteAction,
  useRouteList,
  useRouteQuery,
} from "../../src/sdk/hooks.js";
import { initSDK } from "../../src/sdk/init.js";
import {
  configureMessages,
  localizeToastHandler,
  type MessageContext,
} from "../../src/sdk/messages.js";
import { defineSdkResource } from "../../src/sdk/resource.js";
import { requireGlobalTransport } from "../../src/sdk/transport.js";

type Item = { _id: string; name: string };

let token: string | null = "tok";

function boot(fetchImpl?: typeof fetch) {
  const toast = { success: vi.fn(), error: vi.fn() };
  initSDK({
    baseUrl: "http://api.test",
    basePath: "/api",
    getToken: () => token,
    toast,
    ...(fetchImpl ? { fetch: fetchImpl } : {}),
  });
  return toast;
}

function setup(apiOverrides: Partial<CrudApi<Item, { name: string }, { name: string }>> = {}) {
  const api = {
    getAll: vi.fn(),
    getById: vi.fn(),
    create: vi.fn(),
    update: vi.fn(),
    delete: vi.fn(),
    count: vi.fn().mockResolvedValue(0),
    dispatchAction: vi.fn().mockResolvedValue({ _id: "1", name: "done" }),
    ...apiOverrides,
  } as CrudApi<Item, { name: string }, { name: string }>;
  const hooks = createCrudHooks<Item, { name: string }, { name: string }>({
    api,
    entityKey: "items",
    singular: "Item",
  });
  const queryClient = new QueryClient({
    defaultOptions: { mutations: { retry: false }, queries: { retry: false } },
  });
  const wrapper = ({ children }: { children: React.ReactNode }) =>
    React.createElement(QueryClientProvider, { client: queryClient }, children);
  return { api, hooks, queryClient, wrapper };
}

beforeEach(() => {
  token = "tok";
});

afterEach(() => {
  configureMessages(undefined, { keyPrefix: "sdk" });
  clearServerErrors();
});

describe("initSDK", () => {
  it("configures the transport, the toast with message-key resolution and the global transport", async () => {
    const toast = boot();
    expect(getBaseUrl()).toBe("http://api.test");
    expect(getBasePath()).toBe("/api");
    expect(requireGlobalTransport().baseUrl).toBe("http://api.test");

    configureMessages((context) => `loc:${context.key}`, { keyPrefix: "app" });
    const resource = defineSdkResource({
      path: "init-things",
      singular: "Thing",
      plural: "Things",
      permission: null,
    });
    const messages = resource.hooksConfig.defaults?.messages as Record<string, string>;
    // The handler installed by initSDK resolves keys at display time.
    const { getToastHandler } = await import("../../src/query/mutation.js");
    getToastHandler().success(messages.createSuccess ?? "");
    expect(toast.success).toHaveBeenCalledWith("loc:app.crud.init-things.create.success");
  });

  it("a refused response's code and details reach the message context", async () => {
    const refusal = (async () =>
      Response.json(
        {
          code: "thing.exists",
          message: "Already there",
          details: [{ path: "name", message: "taken" }],
        },
        { status: 409 },
      )) as unknown as typeof fetch;
    const toast = boot(refusal);
    const seen: MessageContext[] = [];
    configureMessages((context) => {
      seen.push(context);
      return `code=${context.code}`;
    });
    const resource = defineSdkResource({
      path: "init-things2",
      singular: "Thing",
      plural: "Things",
      permission: null,
    });
    const { result, queryClient } = (() => {
      const hooks = createCrudHooks({ ...resource.hooksConfig });
      const qc = new QueryClient({ defaultOptions: { mutations: { retry: false } } });
      const wrapper = ({ children }: { children: React.ReactNode }) =>
        React.createElement(QueryClientProvider, { client: qc }, children);
      return { result: renderHook(() => hooks.useActions(), { wrapper }).result, queryClient: qc };
    })();
    await act(async () => {
      await result.current.create({ data: { name: "x" } } as never).catch(() => undefined);
    });
    expect(toast.error).toHaveBeenCalledTimes(1);
    expect(toast.error.mock.calls[0]?.[0]).toBe("code=thing.exists");
    expect(seen[0]).toMatchObject({
      kind: "crud",
      operation: "create",
      code: "thing.exists",
      details: [{ path: "name", message: "taken" }],
    });
    queryClient.clear();
  });

  it("captureErrors: false leaves the context without a server code", async () => {
    const refusal = (async () =>
      Response.json(
        { code: "thing.exists", message: "Already there" },
        { status: 409 },
      )) as unknown as typeof fetch;
    const toast = { success: vi.fn(), error: vi.fn() };
    initSDK({
      baseUrl: "http://api.test",
      getToken: () => token,
      toast,
      fetch: refusal,
      captureErrors: false,
    });
    const codes: Array<string | undefined> = [];
    configureMessages((context) => {
      codes.push(context.code);
      return undefined;
    });
    const resource = defineSdkResource({
      path: "init-things3",
      singular: "Thing",
      plural: "Things",
      permission: null,
    });
    const hooks = createCrudHooks({ ...resource.hooksConfig });
    const qc = new QueryClient({ defaultOptions: { mutations: { retry: false } } });
    const wrapper = ({ children }: { children: React.ReactNode }) =>
      React.createElement(QueryClientProvider, { client: qc }, children);
    const { result } = renderHook(() => hooks.useActions(), { wrapper });
    await act(async () => {
      await result.current.create({ data: { name: "x" } } as never).catch(() => undefined);
    });
    expect(codes).toEqual([undefined]);
    expect(toast.error.mock.calls[0]?.[0]).toContain("Failed to create thing");
  });
});

describe("useResourceAction", () => {
  it("dispatches the verb with flat vars split into id and data, and shows the key-resolved toast", async () => {
    const toast = boot();
    const { api, hooks, wrapper } = setup();
    const publish = defineCommitAction<{ version: number }, Item>("publish", {
      key: "hooks.publish",
      fallback: { success: "Published!" },
    });
    const { result } = renderHook(() => useResourceAction(hooks, publish), { wrapper });
    await act(async () => {
      await result.current.mutateAsync({ id: "1", version: 4 });
    });
    expect(api.dispatchAction).toHaveBeenCalledWith(
      expect.objectContaining({ id: "1", action: "publish", data: { version: 4 } }),
    );
    expect(toast.success).toHaveBeenCalledWith("Published!");
  });

  it("no-payload verbs send no data", async () => {
    boot();
    const { api, hooks, wrapper } = setup();
    const archive = defineCommitAction<void, Item>("archive", {
      key: "hooks.archive",
      silent: true,
    });
    const { result } = renderHook(() => useResourceAction(hooks, archive), { wrapper });
    await act(async () => {
      await result.current.mutateAsync({ id: "9" });
    });
    const call = (api.dispatchAction as ReturnType<typeof vi.fn>).mock.calls[0]?.[0];
    expect(call).toMatchObject({ id: "9", action: "archive" });
    expect(call.data).toBeUndefined();
  });

  it("requestOptions: per-call options (idempotencyKey) from the variables reach dispatchAction, not the body", async () => {
    boot();
    const { api, hooks, wrapper } = setup();
    const close = defineCommitAction<{ note: string }, Item>("close", {
      key: "hooks.close",
      silent: true,
    });
    let press = "press-1";
    const { result } = renderHook(
      () =>
        useResourceAction(hooks, close, {
          requestOptions: (vars) => ({ idempotencyKey: `${press}:${vars.id}` }),
        }),
      { wrapper },
    );
    await act(async () => {
      await result.current.mutateAsync({ id: "7", note: "n" });
    });
    press = "press-2";
    await act(async () => {
      await result.current.mutateAsync({ id: "8", note: "m" });
    });
    const calls = (api.dispatchAction as ReturnType<typeof vi.fn>).mock.calls.map((c) => c[0]);
    expect(calls[0]).toMatchObject({
      id: "7",
      action: "close",
      data: { note: "n" },
      options: { idempotencyKey: "press-1:7" },
    });
    expect(calls[1]).toMatchObject({ id: "8", options: { idempotencyKey: "press-2:8" } });
  });
});

describe("useRouteAction / useQuietRouteAction", () => {
  const routeApi = (impl: RouteApi["invokeRoute"]): RouteApi => ({
    invokeRoute: impl,
    dispatchAction: vi.fn() as never,
  });

  it("runs the route verb, invalidates the resource root by default, toasts the success key", async () => {
    const toast = boot();
    const { hooks, queryClient, wrapper } = setup();
    const invalidate = vi.spyOn(queryClient, "invalidateQueries");
    const invoke = vi.fn(async () => ({ ok: true }));
    const sweep = defineRouteAction<{ id: string }, { ok: boolean }>({
      key: "hooks.sweep",
      method: "POST",
      path: ({ id }) => `/${id}/sweep`,
      body: () => ({ force: true }),
      fallback: { success: "Swept" },
    });
    const { result } = renderHook(() => useRouteAction(hooks, routeApi(invoke as never), sweep), {
      wrapper,
    });
    await act(async () => {
      await result.current.mutateAsync({ id: "s1" });
    });
    expect(invoke).toHaveBeenCalledWith({
      method: "POST",
      path: "/s1/sweep",
      data: { force: true },
    });
    expect(toast.success).toHaveBeenCalledWith("Swept");
    expect(invalidate).toHaveBeenCalledWith(expect.objectContaining({ queryKey: hooks.KEYS.all }));
  });

  it("requestOptions: per-call options derived from the input reach invokeRoute", async () => {
    boot();
    const { hooks, wrapper } = setup();
    const invoke = vi.fn(async () => ({ ok: true }));
    const declare = defineRouteAction<{ title: string; key: string }, { ok: boolean }>({
      key: "hooks.declare",
      method: "POST",
      path: () => "/",
      body: ({ title }) => ({ title }),
      silent: true,
    });
    const { result } = renderHook(
      () =>
        useRouteAction(hooks, routeApi(invoke as never), declare, {
          requestOptions: (input) => ({ idempotencyKey: input.key }),
        }),
      { wrapper },
    );
    await act(async () => {
      await result.current.mutateAsync({ title: "t", key: "k-9" });
    });
    expect(invoke).toHaveBeenCalledWith({
      method: "POST",
      path: "/",
      data: { title: "t" },
      options: { idempotencyKey: "k-9" },
    });
  });

  it("the quiet variant never toasts, success or error, and invalidates only what it is told", async () => {
    const toast = boot();
    const { queryClient, wrapper } = setup();
    const invalidate = vi.spyOn(queryClient, "invalidateQueries");
    const ping = defineRouteAction<void, unknown>({
      key: "hooks.ping",
      method: "POST",
      path: () => "/ping",
    });
    const ok = renderHook(() => useQuietRouteAction(routeApi((async () => ({})) as never), ping), {
      wrapper,
    });
    await act(async () => {
      await ok.result.current.mutateAsync();
    });
    expect(invalidate).not.toHaveBeenCalled();
    const bad = renderHook(
      () =>
        useQuietRouteAction(
          routeApi(async () => {
            throw new Error("boom");
          }),
          ping,
          { invalidate: [["x"]] },
        ),
      { wrapper },
    );
    await act(async () => {
      await bad.result.current.mutateAsync().catch(() => undefined);
    });
    expect(toast.success).not.toHaveBeenCalled();
    expect(toast.error).not.toHaveBeenCalled();
  });
});

describe("useRouteQuery / useRouteList", () => {
  it("keys under the resource root and runs when signed in", async () => {
    boot();
    const { hooks, queryClient, wrapper } = setup();
    const { result } = renderHook(() => useRouteQuery(hooks, ["summary", "a1"], async () => 42), {
      wrapper,
    });
    await waitFor(() => expect(result.current.data).toBe(42));
    expect(queryClient.getQueryData(hooks.KEYS.custom("summary", "a1"))).toBe(42);
    expect(hooks.KEYS.custom("summary", "a1")[0]).toBe(hooks.KEYS.all[0]);
  });

  it("enabled: false holds the request; user: true waits for a token; public ignores the token", async () => {
    boot();
    token = null;
    const { hooks, wrapper } = setup();
    const fn = vi.fn(async () => 1);
    const held = renderHook(
      () => useRouteQuery(hooks, ["a"], fn, { enabled: false, public: true }),
      { wrapper },
    );
    const signedOut = renderHook(() => useRouteQuery(hooks, ["b"], fn, { user: true }), {
      wrapper,
    });
    expect(held.result.current.fetchStatus).toBe("idle");
    expect(signedOut.result.current.fetchStatus).toBe("idle");
    expect(fn).not.toHaveBeenCalled();
    const open = renderHook(() => useRouteQuery(hooks, ["c"], fn, { public: true }), { wrapper });
    await waitFor(() => expect(open.result.current.data).toBe(1));
  });

  it("useRouteList: one list key, enabled and placeholderData from the caller, previous rows kept while paging", async () => {
    boot();
    const { hooks, queryClient, wrapper } = setup();
    const load = vi.fn(async (query: { page: number }) => ({ rows: [query.page] }));
    const { result, rerender } = renderHook(
      ({ page, enabled }) =>
        useRouteList(
          hooks,
          { page },
          load,
          { retry: false },
          {
            enabled,
            placeholderData: (previous) => previous,
          },
        ),
      { wrapper, initialProps: { page: 1, enabled: true } },
    );
    await waitFor(() => expect(result.current.data).toEqual({ rows: [1] }));
    expect(queryClient.getQueryData(hooks.KEYS.custom("list", { page: 1 }))).toEqual({ rows: [1] });

    rerender({ page: 2, enabled: true });
    expect(result.current.data).toEqual({ rows: [1] });
    expect(result.current.isPlaceholderData).toBe(true);
    await waitFor(() => expect(result.current.data).toEqual({ rows: [2] }));

    rerender({ page: 3, enabled: false });
    expect(load).toHaveBeenCalledTimes(2);
  });

  it("refetchInterval as a function receives the query state", async () => {
    boot();
    const { hooks, wrapper } = setup();
    const seen: unknown[] = [];
    const { result } = renderHook(
      () =>
        useRouteQuery(hooks, ["poll"], async () => 7, {
          refetchInterval: (query) => {
            seen.push(query.state.data);
            return false;
          },
        }),
      { wrapper },
    );
    await waitFor(() => expect(result.current.data).toBe(7));
    expect(seen).toContain(7);
  });
});

describe("toastCrudSuccess", () => {
  it("toasts the resource's localized success line and is a no-op for a routes-only resource", async () => {
    const toast = { success: vi.fn(), error: vi.fn() };
    configureToast(localizeToastHandler(toast));
    const { toastCrudSuccess } = await import("../../src/sdk/hooks.js");
    const crud = defineSdkResource({
      path: "ts-things",
      singular: "Gizmo",
      plural: "Gizmos",
      permission: null,
    });
    toastCrudSuccess(crud, "update");
    expect(toast.success).toHaveBeenCalledWith("Gizmo updated successfully");
    const routes = defineSdkResource({
      path: "ts-routes",
      singular: "R",
      plural: "Rs",
      permission: null,
      routesOnly: true,
    });
    toastCrudSuccess(routes, "update");
    expect(toast.success).toHaveBeenCalledTimes(1);
  });
});

describe("0.25 write and paging options on the sdk hooks", () => {
  const routeApi = (impl: RouteApi["invokeRoute"]): RouteApi => ({
    invokeRoute: impl,
    dispatchAction: vi.fn() as never,
  });

  it("useRouteList keeps the previous page by default; keepPrevious: false opts out", async () => {
    boot();
    const { hooks, wrapper } = setup();
    const load = vi.fn(async (query: { page: number }) => ({ rows: [query.page] }));
    const kept = renderHook(({ page }) => useRouteList(hooks, { page }, load), {
      wrapper,
      initialProps: { page: 1 },
    });
    await waitFor(() => expect(kept.result.current.data).toEqual({ rows: [1] }));
    kept.rerender({ page: 2 });
    expect(kept.result.current.data).toEqual({ rows: [1] });
    expect(kept.result.current.isPlaceholderData).toBe(true);
    await waitFor(() => expect(kept.result.current.data).toEqual({ rows: [2] }));

    const dropped = renderHook(
      ({ page }) => useRouteList(hooks, { page, v: "x" }, load, {}, { keepPrevious: false }),
      { wrapper, initialProps: { page: 1 } },
    );
    await waitFor(() => expect(dropped.result.current.data).toEqual({ rows: [1] }));
    dropped.rerender({ page: 3 });
    expect(dropped.result.current.data).toBeUndefined();
    expect(dropped.result.current.isPlaceholderData).toBe(false);
  });

  it("useRouteQuery: keepPrevious opts in for a paged route read", async () => {
    boot();
    const { hooks, wrapper } = setup();
    const { result, rerender } = renderHook(
      ({ page }) => useRouteQuery(hooks, ["queue", page], async () => page, { keepPrevious: true }),
      { wrapper, initialProps: { page: 1 } },
    );
    await waitFor(() => expect(result.current.data).toBe(1));
    rerender({ page: 2 });
    expect(result.current.data).toBe(1);
    await waitFor(() => expect(result.current.data).toBe(2));
  });

  it("useRouteAction: the resource's defaults.invalidates applied once, awaitInvalidation, invalidateOnError", async () => {
    boot();
    const api = {
      getAll: vi.fn(),
      getById: vi.fn(),
      create: vi.fn(),
      update: vi.fn(),
      delete: vi.fn(),
    } as unknown as CrudApi<Item>;
    const hooks = createCrudHooks<Item>({
      api,
      entityKey: "graded",
      singular: "Item",
      defaults: { invalidates: [["kpi"]] },
    });
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: 60_000 }, mutations: { retry: false } },
    });
    const wrapper = ({ children }: { children: React.ReactNode }) =>
      React.createElement(QueryClientProvider, { client: queryClient }, children);
    let version = 1;
    const read = vi.fn(async () => {
      await new Promise((r) => setTimeout(r, 20));
      return { version };
    });
    let refuse = false;
    const grade = defineRouteAction<{ id: string }, { ok: boolean }>({
      key: "hooks.grade",
      method: "POST",
      path: ({ id }) => `/${id}/grade`,
      silent: true,
    });
    const invoke = vi.fn(async () => {
      if (refuse) throw new Error("stale version");
      version += 1;
      return { ok: true };
    });
    const spy = vi.spyOn(queryClient, "invalidateQueries");
    const view = renderHook(
      () => ({
        record: useRouteQuery(hooks, ["detail", "g1"], read, { public: true }),
        grade: useRouteAction(hooks, routeApi(invoke as never), grade, {
          awaitInvalidation: true,
          invalidateOnError: true,
          invalidateQueries: [hooks.KEYS.all, ["kpi"]],
        }),
      }),
      { wrapper },
    );
    await waitFor(() => expect(view.result.current.record.data).toEqual({ version: 1 }));
    await act(async () => {
      await view.result.current.grade.mutateAsync({ id: "g1" });
      // Awaited: the route read already holds the new version.
      expect(queryClient.getQueryData(hooks.KEYS.custom("detail", "g1"))).toEqual({ version: 2 });
    });
    const kpi = spy.mock.calls.filter(([f]) => JSON.stringify(f?.queryKey) === '["kpi"]');
    expect(kpi).toHaveLength(1);

    refuse = true;
    version = 7; // someone else graded meanwhile
    await act(async () => {
      await view.result.current.grade.mutateAsync({ id: "g1" }).catch(() => undefined);
      expect(queryClient.getQueryData(hooks.KEYS.custom("detail", "g1"))).toEqual({ version: 7 });
    });
  });

  it("useResourceAction optimistic: the update sees the flat vars; rolled back on refusal", async () => {
    boot();
    const { api, hooks, queryClient, wrapper } = setup({
      dispatchAction: vi.fn(async () => {
        await new Promise((r) => setTimeout(r, 200));
        throw new Error("refused");
      }),
    });
    const rename = defineCommitAction<{ name: string }, Item>("rename", {
      key: "hooks.rename",
      silent: true,
    });
    const key = hooks.KEYS.custom("board");
    queryClient.setQueryData(key, { name: "old" });
    const seen: unknown[] = [];
    const { result } = renderHook(
      () =>
        useResourceAction(hooks, rename, {
          invalidateOnError: false,
          optimistic: {
            queryKeys: [key],
            update: (_old, vars) => {
              seen.push(vars);
              return { name: vars.name };
            },
          },
        }),
      { wrapper },
    );
    let pending: Promise<unknown> = Promise.resolve();
    act(() => {
      pending = result.current.mutateAsync({ id: "1", name: "new" }).catch(() => undefined);
    });
    await waitFor(() => expect(queryClient.getQueryData(key)).toEqual({ name: "new" }));
    expect(seen[0]).toEqual({ id: "1", name: "new" });
    await act(async () => {
      await pending;
    });
    expect(queryClient.getQueryData(key)).toEqual({ name: "old" });
    expect(api.dispatchAction).toHaveBeenCalledTimes(1);
  });

  it("useQuietRouteAction optimistic: painted at once, no toast, rolled back and refetched on refusal", async () => {
    const toast = boot();
    const { hooks, queryClient, wrapper } = setup();
    const key = hooks.KEYS.custom("unread");
    const read = vi.fn(async () => ({ count: 4 }));
    const markRead = defineRouteAction<{ id: string }, unknown>({
      key: "hooks.markRead",
      method: "POST",
      path: ({ id }) => `/${id}/read`,
    });
    const view = renderHook(
      () => ({
        unread: useRouteQuery(hooks, ["unread"], read, { public: true }),
        mark: useQuietRouteAction(
          routeApi(async () => {
            await new Promise((r) => setTimeout(r, 200));
            throw new Error("gone");
          }),
          markRead,
          {
            optimistic: {
              queryKeys: [key],
              update: (old) => ({ count: (old as { count: number }).count - 1 }),
            },
          },
        ),
      }),
      { wrapper },
    );
    await waitFor(() => expect(view.result.current.unread.data).toEqual({ count: 4 }));
    read.mockResolvedValue({ count: 2 });
    let pending: Promise<unknown> = Promise.resolve();
    act(() => {
      pending = view.result.current.mark.mutateAsync({ id: "n1" }).catch(() => undefined);
    });
    await waitFor(() => expect(queryClient.getQueryData(key)).toEqual({ count: 3 }));
    await act(async () => {
      await pending;
    });
    // Refetched after the refusal (default for an optimistic write): the server's count.
    expect(queryClient.getQueryData(key)).toEqual({ count: 2 });
    expect(toast.error).not.toHaveBeenCalled();
  });

  it("useDownload saves the file under the server's name (or the fallback), quietly, and reports truncation", async () => {
    const toast = boot();
    const { wrapper } = setup();
    const clicks: string[] = [];
    const createElement = document.createElement.bind(document);
    const make = vi.spyOn(document, "createElement").mockImplementation(((tag: string) => {
      const el = createElement(tag) as HTMLAnchorElement;
      if (tag === "a") el.click = () => clicks.push(el.download);
      return el;
    }) as typeof document.createElement);
    const url = URL as unknown as { createObjectURL?: unknown; revokeObjectURL?: unknown };
    url.createObjectURL = () => "blob:x";
    url.revokeObjectURL = () => {};
    const file = (filename: string | null, truncated: boolean) => ({
      status: 200,
      filename,
      contentType: "text/csv",
      truncated,
      stream: null,
      blob: async () => new Blob(["a,b"]),
    });
    const { result } = renderHook(
      () =>
        useDownload(
          async (input: { named: boolean }) =>
            input.named ? file("report.csv", true) : file(null, false),
          (input) => (input.named ? "unused.csv" : "fallback.csv"),
        ),
      { wrapper },
    );
    await act(async () => {
      expect(await result.current.mutateAsync({ named: true })).toEqual({
        filename: "report.csv",
        truncated: true,
      });
      await result.current.mutateAsync({ named: false });
    });
    expect(clicks).toEqual(["report.csv", "fallback.csv"]);
    const failing = renderHook(
      () =>
        useDownload(async () => {
          throw new Error("refused");
        }, "x.csv"),
      { wrapper },
    );
    await act(async () => {
      await failing.result.current.mutateAsync().catch(() => undefined);
    });
    await waitFor(() => expect(failing.result.current.error?.message).toBe("refused"));
    expect(toast.error).not.toHaveBeenCalled();
    make.mockRestore();
  });
});
