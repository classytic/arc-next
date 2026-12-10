"use client";

/**
 * Hook half of the action descriptors, plus the one query helper for custom-route reads. Composes
 * `createCrudHooks` bundles (`useAction`, `useCustomMutation`, `KEYS.custom`) and the shared auth
 * gate; adds no transport of its own.
 *
 * - `useResourceAction(hooks, descriptor)`: binds an action-router verb to a resource's
 *   `createCrudHooks` bundle. Name, payload, result and message keys come FROM the descriptor; the
 *   mutation takes flat vars (`{ id, ...input }`). arc-next invalidates `KEYS.lists()` + `KEYS.detail(id)`.
 * - `useRouteAction(hooks, api, descriptor)`: the same for a custom-route verb. Invalidates the
 *   resource root by default.
 * - `useQuietRouteAction(api, descriptor)`: a custom-route verb with no toast at all.
 * - `useDownload(load, fallbackName)`: a streamed file download saved by the browser, quiet.
 * - `useRouteQuery(hooks, key, fn)`: a custom-route read. The cache key is ALWAYS
 *   `hooks.KEYS.custom(...)`; there is no other way to build one here.
 * - `useRouteList(hooks, query, load, defaults, options)`: a paged/filtered route list over
 *   `useRouteQuery` with the one list key (`['list', query]`) and the caller-facing `ListHookOptions`
 *   (`enabled`, `keepPrevious`, `placeholderData`) every list hook shares. Keeps the previous page by
 *   default, like `useList`.
 *
 * Every action hook takes the same write options: `awaitInvalidation`, `invalidateOnError`,
 * `optimistic` (with rollback).
 */

import {
  keepPreviousData,
  type QueryKey,
  queryOptions,
  type UseMutationResult,
  type UseQueryOptions,
  type UseQueryResult,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { queryAuthEnabled } from "../auth/auth-gate.js";
import type { WriteHookOptions } from "../query/crud-types.js";
import { warnIfNoFreshness } from "../query/defaults.js";
import { getToastHandler, type QuietMutationOptions, useQuietMutation } from "../query/mutation.js";
import {
  type ActionBody,
  type ActionDescriptor,
  type RouteActionDescriptor,
  type RouteApi,
  type RunRequestOptions,
  runRouteAction,
} from "./actions.js";
import { type DownloadResult, saveDownload } from "./download.js";
import { type CrudOperation, crudSuccessText } from "./messages.js";
import type { KeyRoot } from "./resource.js";

/** The slice of a `createCrudHooks` bundle `useResourceAction` needs (structural). */
export interface ActionHooksLike {
  useAction: <TResult, TBody extends Record<string, unknown>>(
    config: WriteHookOptions<{ id: string; action?: string; data?: TBody }> & {
      action: string;
      messages?: { success?: string; error?: string };
      invalidateQueries?: QueryKey[];
      onSuccess?: (data: TResult, variables: { id: string; action: string; data?: TBody }) => void;
    },
  ) => {
    mutate: (vars: { id: string; data?: TBody; options?: RunRequestOptions }) => void;
    mutateAsync: (vars: {
      id: string;
      data?: TBody;
      options?: RunRequestOptions;
    }) => Promise<TResult>;
    isPending: boolean;
    isError: boolean;
    error: Error | null;
  };
}

// biome-ignore lint/suspicious/noConfusingVoidType: a no-payload verb is typed `void`
export interface UseResourceActionOptions<TResult, TInput extends ActionBody | void = ActionBody>
  extends WriteHookOptions<ResourceActionVars<TInput>> {
  /** Cross-domain cache invalidation and side effects on success. */
  onSuccess?: (data: TResult) => void;
  /** Replace arc-next's default invalidation (lists, details, counts). */
  invalidateQueries?: QueryKey[];
  /**
   * Per-call request options (`idempotencyKey`, `signal`, `headerOptions`), read for each
   * `mutate` / `mutateAsync` from its variables (or from state the closure sees, e.g. a key minted
   * per sheet opening). Sent as request options, never in the body.
   */
  requestOptions?: (variables: ResourceActionVars<TInput>) => RunRequestOptions | undefined;
}

/** `useResourceAction`'s result: the id travels with the payload. */
// biome-ignore lint/suspicious/noConfusingVoidType: a no-payload verb is typed `void`
interface ResourceAction<TInput extends ActionBody | void, TResult> {
  isPending: boolean;
  isError: boolean;
  error: Error | null;
  mutate: (vars: ResourceActionVars<TInput>) => void;
  mutateAsync: (vars: ResourceActionVars<TInput>) => Promise<TResult>;
}

// biome-ignore lint/suspicious/noConfusingVoidType: a no-payload verb is typed `void`
type ResourceActionVars<TInput extends ActionBody | void> = TInput extends void
  ? { id: string }
  : { id: string } & TInput;

// biome-ignore lint/suspicious/noConfusingVoidType: a no-payload verb is typed `void`
export function useResourceAction<TInput extends ActionBody | void, TResult>(
  hooks: ActionHooksLike,
  descriptor: Pick<ActionDescriptor<TInput, TResult>, "verb" | "messages" | "__input" | "__result">,
  options?: UseResourceActionOptions<TResult, NoInfer<TInput>>,
): ResourceAction<TInput, TResult>;
/**
 * 0.19 signature: explicit type arguments that differ from a typed descriptor's markers resolve
 * here (the first overload accepts every call this one would infer).
 */
// biome-ignore lint/suspicious/noConfusingVoidType: a no-payload verb is typed `void`
export function useResourceAction<TInput extends ActionBody | void, TResult>(
  hooks: ActionHooksLike,
  descriptor: Pick<ActionDescriptor<NoInfer<TInput>, NoInfer<TResult>>, "verb" | "messages">,
  options?: UseResourceActionOptions<TResult, NoInfer<TInput>>,
): ResourceAction<TInput, TResult>;
// biome-ignore lint/suspicious/noConfusingVoidType: a no-payload verb is typed `void`
export function useResourceAction<TInput extends ActionBody | void, TResult>(
  hooks: ActionHooksLike,
  descriptor: Pick<ActionDescriptor<TInput, TResult>, "verb" | "messages">,
  options: UseResourceActionOptions<TResult, TInput> = {},
): ResourceAction<TInput, TResult> {
  type Vars = ResourceActionVars<TInput>;
  type Body = TInput & Record<string, unknown>;
  type ActionVars = { id: string; action?: string; data?: Body };
  // The action mutation's variables back to the flat vars the caller wrote (`{ id, ...input }`).
  const flat = (vars: ActionVars): Vars => ({ ...vars.data, id: vars.id }) as Vars;
  const { optimistic, invalidateOnError } = options;
  const mut = hooks.useAction<TResult, Body>({
    action: descriptor.verb,
    messages: descriptor.messages,
    ...(options.invalidateQueries ? { invalidateQueries: options.invalidateQueries } : {}),
    ...(options.onSuccess ? { onSuccess: (data) => options.onSuccess?.(data) } : {}),
    ...(options.silent ? { silent: true } : {}),
    ...(options.awaitInvalidation !== undefined
      ? { awaitInvalidation: options.awaitInvalidation }
      : {}),
    ...(invalidateOnError !== undefined
      ? {
          invalidateOnError:
            typeof invalidateOnError === "function"
              ? (error: Error, vars: ActionVars) => invalidateOnError(error, flat(vars))
              : invalidateOnError,
        }
      : {}),
    ...(optimistic
      ? {
          optimistic: {
            queryKeys: (vars: ActionVars) =>
              typeof optimistic.queryKeys === "function"
                ? optimistic.queryKeys(flat(vars))
                : optimistic.queryKeys,
            update: (old: unknown, vars: ActionVars, key: QueryKey) =>
              optimistic.update(old, flat(vars), key),
          },
        }
      : {}),
  });

  const split = (vars: Vars) => {
    const { id, ...rest } = vars as { id: string } & Record<string, unknown>;
    const requestOptions = options.requestOptions?.(vars);
    return {
      id,
      ...(Object.keys(rest).length > 0 ? { data: rest as TInput & Record<string, unknown> } : {}),
      ...(requestOptions ? { options: requestOptions } : {}),
    };
  };
  return {
    isPending: mut.isPending,
    isError: mut.isError,
    error: mut.error,
    mutate: (vars: Vars) => mut.mutate(split(vars)),
    mutateAsync: (vars: Vars): Promise<TResult> => mut.mutateAsync(split(vars)),
  };
}

/** The slice of a `createCrudHooks` bundle the route helpers need (structural). */
export interface RouteHooksLike {
  KEYS: { all: readonly string[]; custom: (key: string, ...args: unknown[]) => QueryKey };
  useCustomMutation: <TData, TVariables>(
    config: WriteHookOptions<TVariables> & {
      mutationFn: (variables: TVariables) => Promise<TData>;
      invalidateQueries?: QueryKey[];
      messages?: { success?: string; error?: string };
      onSuccess?: (data: TData, variables: TVariables) => void;
    },
  ) => {
    mutate: (vars: TVariables) => void;
    mutateAsync: (vars: TVariables) => Promise<TData>;
    isPending: boolean;
    isError: boolean;
    error: Error | null;
  };
}

export interface UseRouteActionOptions<TInput, TResult> extends WriteHookOptions<TInput> {
  onSuccess?: (data: TResult, input: TInput) => void;
  /** Default: the resource root (`hooks.KEYS.all`), plus the resource's `defaults.invalidates`. */
  invalidateQueries?: QueryKey[];
  /**
   * Per-call request options (`idempotencyKey`, `signal`, `headerOptions`), read for each
   * `mutate` / `mutateAsync` from its input; passed to `runRouteAction` as its `options`. The
   * descriptor's `body` decides what of the input is sent.
   */
  requestOptions?: (input: TInput) => RunRequestOptions | undefined;
}

export function useRouteAction<TInput, TResult, TRaw = TResult>(
  hooks: RouteHooksLike,
  api: RouteApi,
  descriptor: RouteActionDescriptor<TInput, TResult, TRaw>,
  options: UseRouteActionOptions<TInput, TResult> = {},
) {
  return hooks.useCustomMutation<TResult, TInput>({
    mutationFn: (input) => runRouteAction(api, descriptor, input, options.requestOptions?.(input)),
    invalidateQueries: options.invalidateQueries ?? [hooks.KEYS.all],
    messages: descriptor.messages,
    ...(options.onSuccess
      ? { onSuccess: (data: TResult, input: TInput) => options.onSuccess?.(data, input) }
      : {}),
    ...(options.silent ? { silent: true } : {}),
    ...(options.awaitInvalidation !== undefined
      ? { awaitInvalidation: options.awaitInvalidation }
      : {}),
    ...(options.invalidateOnError !== undefined
      ? { invalidateOnError: options.invalidateOnError }
      : {}),
    ...(options.optimistic ? { optimistic: options.optimistic } : {}),
  });
}

export interface RouteQueryOptions<TData> {
  /** The caller's own gate (a missing id); combined with the auth rule. */
  enabled?: boolean;
  /** The endpoint is public: no token needed. */
  public?: boolean;
  /** The endpoint answers for the signed-in user (`/mine`): needs that user's token. */
  user?: boolean;
  staleTime?: number;
  gcTime?: number;
  retry?: boolean | number;
  refetchOnWindowFocus?: boolean;
  refetchOnReconnect?: boolean;
  /**
   * Keep the previous key's data on screen while a new key loads (`isPlaceholderData`), so paging
   * or a filter change does not flash an empty table. Default `false` for `useRouteQuery`, `true`
   * for `useRouteList` (as `useList`). An explicit `placeholderData` wins.
   */
  keepPrevious?: boolean;
  /** Data to show while a new key loads (anything other than the previous key's data). */
  placeholderData?: UseQueryOptions<TData, Error>["placeholderData"];
  refetchInterval?:
    | number
    | false
    | ((query: { state: { data: TData | undefined } }) => number | false | undefined);
}

/**
 * A custom-route read. `key` is `[name, ...args]`; the cache key is `hooks.KEYS.custom(name, ...args)`,
 * so every key in the sdk shares its resource root.
 */
export function useRouteQuery<TData>(
  hooks: Pick<RouteHooksLike, "KEYS">,
  key: readonly [string, ...unknown[]],
  fn: (context: { signal: AbortSignal }) => Promise<TData>,
  options: RouteQueryOptions<TData> = {},
): UseQueryResult<TData, Error> {
  const [name, ...args] = key;
  const {
    enabled,
    public: isPublic,
    user,
    refetchInterval,
    keepPrevious,
    placeholderData,
    ...rest
  } = options;
  warnIfNoFreshness(useQueryClient(), rest.staleTime);
  return useQuery<TData, Error>({
    ...queryOptions({
      queryKey: hooks.KEYS.custom(name, ...args),
      queryFn: ({ signal }: { signal: AbortSignal }) => fn({ signal }),
    }),
    enabled: queryAuthEnabled({
      ...(enabled !== undefined ? { enabled } : {}),
      ...(isPublic !== undefined ? { public: isPublic } : {}),
      ...(user !== undefined ? { user } : {}),
    }),
    ...rest,
    ...(placeholderData !== undefined
      ? { placeholderData }
      : keepPrevious
        ? { placeholderData: keepPreviousData }
        : {}),
    ...(refetchInterval !== undefined
      ? {
          refetchInterval:
            typeof refetchInterval === "function"
              ? (query) => refetchInterval(query as { state: { data: TData | undefined } })
              : refetchInterval,
        }
      : {}),
  });
}

/** What every list hook lets its caller set. */
export interface ListHookOptions<TData> {
  /** Hold the request (a filter still being chosen, a role that may not read it). */
  enabled?: boolean;
  /**
   * Keep the current page's rows until the next page lands (`isPlaceholderData`). Default `true`;
   * `false` shows the loading state on every new query.
   */
  keepPrevious?: boolean;
  /** Data to show while a new query loads (wins over `keepPrevious`). */
  placeholderData?: RouteQueryOptions<TData>["placeholderData"];
}

/**
 * A route list read: the cache key is `hooks.KEYS.custom('list', query)`. `defaults` are the list's
 * own gates (`user`, `retry`); the caller's `options` can only add `enabled`, `keepPrevious` and
 * `placeholderData`. The previous page stays on screen while the next one loads, as with `useList`.
 */
export function useRouteList<TQuery, TData>(
  hooks: Pick<RouteHooksLike, "KEYS">,
  query: TQuery,
  load: (query: TQuery, context: { signal: AbortSignal }) => Promise<TData>,
  defaults: RouteQueryOptions<TData> = {},
  options: ListHookOptions<TData> = {},
): UseQueryResult<TData, Error> {
  return useRouteQuery(hooks, ["list", query], (context) => load(query, context), {
    keepPrevious: true,
    ...defaults,
    ...(options.enabled !== undefined ? { enabled: options.enabled } : {}),
    ...(options.keepPrevious !== undefined ? { keepPrevious: options.keepPrevious } : {}),
    ...(options.placeholderData !== undefined ? { placeholderData: options.placeholderData } : {}),
  });
}

export interface UseQuietRouteActionOptions<TInput, TResult>
  extends Omit<QuietMutationOptions<TResult, TInput>, "invalidate"> {
  /** Default: no invalidation (a quiet verb usually writes the cache itself). Awaited. */
  invalidate?: QuietMutationOptions<TResult, TInput>["invalidate"];
  /** Per-call request options (`idempotencyKey`, `signal`, `headerOptions`) from the input. */
  requestOptions?: (input: TInput) => RunRequestOptions | undefined;
}

/**
 * A custom-route verb with NO toast, success or error (autosave, progress pings, read marks): the
 * descriptor's route over `useQuietMutation` (`./mutation`). Optional `optimistic` update with
 * rollback, `invalidate` (awaited), `invalidateOnError`.
 */
export function useQuietRouteAction<TInput, TResult, TRaw = TResult>(
  api: RouteApi,
  descriptor: RouteActionDescriptor<TInput, TResult, TRaw>,
  options: UseQuietRouteActionOptions<TInput, TResult> = {},
): UseMutationResult<TResult, Error, TInput, unknown> {
  const { requestOptions, ...quiet } = options;
  return useQuietMutation<TResult, TInput>(
    (input) => runRouteAction(api, descriptor, input, requestOptions?.(input)),
    quiet,
  );
}

/** What a {@link useDownload} mutation resolves to. */
export interface SavedDownload {
  /** The file name the browser saved it under. */
  filename: string;
  /** The server cut the file at its row cap. */
  truncated: boolean;
}

/**
 * A streamed download (an export, a generated document) the browser saves as a file, as one quiet
 * mutation: `isPending` while it streams, the error returned (never toasted, the screen words it),
 * no cache touched. `load` returns the `DownloadResult` of `streamDownload` / `createDownloader`
 * (`./download`); `fallbackName` names the file when the server sends no `content-disposition`.
 *
 * @example
 * const pdf = useDownload(
 *   (input: { id: string }) => streamDownload({ path: `reports/${input.id}/pdf` }),
 *   (input) => `report-${input.id}.pdf`,
 * );
 * pdf.mutate({ id }); // pdf.data?.truncated, pdf.error
 */
export function useDownload<TInput = void>(
  load: (input: TInput) => Promise<DownloadResult>,
  fallbackName: string | ((input: TInput) => string),
  options: Pick<
    QuietMutationOptions<SavedDownload, TInput>,
    "onSuccess" | "onError" | "onSettled" | "scope"
  > = {},
): UseMutationResult<SavedDownload, Error, TInput, unknown> {
  return useQuietMutation<SavedDownload, TInput>(async (input) => {
    const result = await load(input);
    const filename =
      result.filename ?? (typeof fallbackName === "function" ? fallbackName(input) : fallbackName);
    const { truncated } = await saveDownload(result, filename);
    return { filename, truncated };
  }, options);
}

/**
 * Success-only toast. The CRUD mutations toast their own success AND failure; a create/edit sheet
 * that shows a refusal inline (`silent: true`) still wants the resource's standard success line.
 * This is that line, from the same message keys the hooks use, through the host's resolver. A no-op
 * for a routes-only resource.
 */
export function toastCrudSuccess(
  resource: { readonly keyRoot: KeyRoot },
  operation: CrudOperation,
): void {
  const text = crudSuccessText(resource.keyRoot[0], operation);
  if (text) getToastHandler().success(text);
}
