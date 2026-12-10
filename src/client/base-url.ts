// The one rule for joining a request path to the configured `baseUrl`. Internal (no subpath):
// requests (`./client`), uploads (`./upload`) and downloads (`/sdk/download`) import it, so the
// small download subpath does not pull the whole client.

/** A same-origin `baseUrl`: a path (`"/"`, `"/api"`), not an address (`https://...`, `//host`). */
export const isPathBase = (baseUrl: string) => baseUrl.startsWith("/") && !baseUrl.startsWith("//");

/**
 * The request URL for `path` under `baseUrl`, the one rule every transport (requests, streams,
 * uploads, downloads) builds with. An absolute `path`, or an absolute `baseUrl`, is used as given.
 * A path-relative `baseUrl` (`"/"`, `"/api"`: an app served from the same origin as its API)
 * joins without a doubled slash and resolves against the page in a browser; on a server there is
 * no page, so it throws instead of failing on a URL nothing can resolve.
 */
export function joinBaseUrl(baseUrl: string, path: string): string {
  // An absolute base (or none) joins exactly as before 0.25.
  if (!isPathBase(baseUrl)) return `${baseUrl}${path}`;
  if (/^https?:\/\//i.test(path)) return path;
  if (typeof window === "undefined") {
    throw new Error(
      `[arc-next] baseUrl "${baseUrl}" is same-origin (a path), which only resolves in a browser. ` +
        `On the server give the API's absolute address: createServerClient({ baseUrl: "https://api.example.com" }) ` +
        `or createRequestClient (\`/server\`), or your SDK's server config.`,
    );
  }
  const head = baseUrl.replace(/\/+$/, "");
  return `${head}${path.startsWith("/") ? path : `/${path}`}`;
}
