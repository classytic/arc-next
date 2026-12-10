import { afterEach, describe, expect, it, vi } from "vitest";
import { buildStreamUrl, configureClient, createClient } from "../../src/client/client.js";
import { uploadWithProgress } from "../../src/client/upload.js";
import { createDownloader } from "../../src/sdk/download.js";
import { resolveTransport } from "../../src/sdk/transport.js";

/**
 * Same-origin apps: a path `baseUrl` (`"/"`, `"/api"`) resolves against the page in a browser, joined
 * without a doubled slash, on every transport. An empty one still throws; an absolute one is unchanged.
 */

const okFetch = () =>
  vi.fn(async (_url: string, _init?: RequestInit) => Response.json({ ok: true }));

afterEach(() => {
  configureClient({ baseUrl: "" });
});

describe("baseUrl: same origin (browser)", () => {
  it.each([
    ["/", "/api/things", "/api/things"],
    ["/api", "/things", "/api/things"],
    ["/api/", "/things", "/api/things"],
  ])("baseUrl %s + %s requests %s", async (baseUrl, endpoint, expected) => {
    const fetch = okFetch();
    const client = createClient({ baseUrl, fetch: fetch as unknown as typeof globalThis.fetch });
    await client.request("GET", endpoint);
    expect(fetch.mock.calls[0]?.[0]).toBe(expected);
  });

  it("an absolute baseUrl is unchanged", async () => {
    const fetch = okFetch();
    const client = createClient({
      baseUrl: "https://api.example.com",
      fetch: fetch as unknown as typeof globalThis.fetch,
    });
    await client.request("GET", "/api/things");
    expect(fetch.mock.calls[0]?.[0]).toBe("https://api.example.com/api/things");
  });

  it('an empty baseUrl still throws, and suggests baseUrl: "/" for a same-origin app', async () => {
    const client = createClient({ baseUrl: "", fetch: okFetch() as unknown as typeof fetch });
    await expect(client.request("GET", "/api/things")).rejects.toThrow(/baseUrl: "\/"/);
  });

  it("streams: SSE takes the relative URL, a WebSocket the page's own ws address", () => {
    configureClient({ baseUrl: "/", authMode: "cookie" });
    expect(buildStreamUrl("/events/stream")).toBe("/events/stream");
    expect(buildStreamUrl("/ws", {}, "ws")).toBe(`${location.origin.replace(/^http/, "ws")}/ws`);
  });

  it('downloads through an SDK transport with baseUrl "/"', async () => {
    const fetch = vi.fn(async (_url: string) => new Response("a,b", { status: 200 }));
    const transport = resolveTransport({
      baseUrl: "/",
      basePath: "/api",
      getToken: () => "t",
      fetch: fetch as unknown as typeof globalThis.fetch,
    });
    expect(transport.baseUrl).toBe("/");
    await createDownloader(transport)({ path: "reports/export", params: { kind: "csv" } });
    expect(fetch.mock.calls[0]?.[0]).toBe("/api/reports/export?kind=csv");
  });

  it("uploads join a same-origin base without a doubled slash", () => {
    configureClient({ baseUrl: "/" });
    const open = vi.fn();
    class FakeXHR {
      upload = { addEventListener: () => {} };
      open = open;
      setRequestHeader() {}
      addEventListener() {}
      send() {}
      abort() {}
    }
    vi.stubGlobal("XMLHttpRequest", FakeXHR);
    void uploadWithProgress({ url: "/api/media", formData: new FormData() }).catch(() => undefined);
    expect(open.mock.calls[0]?.[1]).toBe("/api/media");
    vi.unstubAllGlobals();
  });
});
