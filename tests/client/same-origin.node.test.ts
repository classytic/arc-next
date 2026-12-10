import { describe, expect, it, vi } from "vitest";
import { createClient } from "../../src/client/client.js";

/** On a server there is no page to resolve a same-origin base against: a clear error, not a bad URL. */
describe("baseUrl: same origin on a server", () => {
  it("a path baseUrl throws, pointing at an absolute server client", async () => {
    const fetch = vi.fn();
    const client = createClient({
      baseUrl: "/api",
      fetch: fetch as unknown as typeof globalThis.fetch,
    });
    await expect(client.request("GET", "/things")).rejects.toThrow(/createServerClient/);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("an absolute baseUrl works unchanged", async () => {
    const fetch = vi.fn(async () => Response.json({ ok: true }));
    const client = createClient({
      baseUrl: "https://api.example.com",
      fetch: fetch as unknown as typeof globalThis.fetch,
    });
    await client.request("GET", "/things");
    expect((fetch.mock.calls[0] as unknown[])[0]).toBe("https://api.example.com/things");
  });
});
