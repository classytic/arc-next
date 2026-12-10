import { partialMatchKey, type QueryClient, type QueryKey } from "@tanstack/react-query";

// Freshness defaults: the one source for arc-next's QueryClient (`./query-client`). Hooks never
// apply them themselves: a read inherits the QueryClient's defaults unless the resource or the call
// sets a value. Internal module (no subpath of its own); `./cache` is where hosts import these
// from. Kept apart so `./query-client` does not pull the whole cache module into its bundle.

export const DEFAULT_QUERY_CONFIG = {
  staleTime: 5 * 60 * 1000,
  gcTime: 30 * 60 * 1000,
  refetchOnWindowFocus: false,
  retry: 0,
} as const;

/** Pre-built query config presets for common data freshness patterns. */
export const QUERY_CONFIGS = {
  /** Live data: 20s stale, 30s polling */
  realtime: { staleTime: 20_000, refetchInterval: 30_000 },
  /** Frequently updated: 60s stale */
  frequent: { staleTime: 60_000 },
  /** Stable data: 5min stale (same as default) */
  stable: { staleTime: 300_000 },
  /** Rarely changes: 10min stale */
  static: { staleTime: 600_000 },
} as const;

/**
 * The options a hook passes on, without the unset ones. TanStack spreads a query's options over the
 * QueryClient's defaults, so an explicit `staleTime: undefined` would erase the client's value
 * (and read as `0`); an omitted key inherits it.
 */
export function definedOptions<T extends Record<string, unknown>>(options: T): Partial<T> {
  const out: Partial<T> = {};
  for (const key of Object.keys(options) as Array<keyof T>) {
    if (options[key] !== undefined) out[key] = options[key];
  }
  return out;
}

/**
 * Each key once: equal keys keep the first, and a key under another key of the set is dropped
 * (the prefix already reaches it), so one write never refetches the same query twice.
 */
export function uniqueKeys(keys: readonly QueryKey[]): QueryKey[] {
  return keys.filter(
    (key, index) =>
      !keys.some(
        (other, j) =>
          j !== index && partialMatchKey(key, other) && (other.length < key.length || j < index),
      ),
  );
}

const warnedClients = new WeakSet<QueryClient>();

/**
 * Development only, once per QueryClient: a read with no freshness of its own (no resource or call
 * `staleTime`) runs under a client whose default is TanStack's `0`, so it refetches on every mount
 * and focus. Hooks inherit the client's freshness; arc's client (`getQueryClient()`) sets 5 minutes.
 */
export function warnIfNoFreshness(queryClient: QueryClient, staleTime: unknown): void {
  if (staleTime !== undefined || warnedClients.has(queryClient)) return;
  const env = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process
    ?.env?.NODE_ENV;
  if (env === "production") return;
  const fallback = queryClient.getDefaultOptions().queries?.staleTime;
  if (fallback !== undefined && fallback !== 0) return;
  warnedClients.add(queryClient);
  console.warn(
    "[arc-next] This QueryClient has no default staleTime, so arc-next reads refetch on every " +
      "mount and focus (TanStack's 0). Use getQueryClient() from @classytic/arc-next/query-client, " +
      "or set defaultOptions.queries.staleTime, or a resource's defaults.staleTime.",
  );
}
