import { describe, expect, it, vi } from "vitest";
import { createOAuthClient, type OAuthClientOptions } from "../../src/auth/auth-oauth.js";

const callback = "https://app.test/account/callback";
const authUrl = "https://login.test/api/auth";
const grant = (id: string) =>
  Response.json({
    access_token: `access-${id}`,
    refresh_token: `refresh-${id}`,
    token_type: "Bearer",
    expires_in: 600,
  });
function fixture(overrides: Partial<OAuthClientOptions> = {}) {
  const data = new Map<string, string>();
  const fetch = vi.fn<typeof globalThis.fetch>(async () => grant("one"));
  const options = {
    authUrl,
    redirectUri: callback,
    clientId: "public",
    scopes: ["openid"],
    fetch,
    storage: {
      getItem: async (key: string) => data.get(key) ?? null,
      setItem: async (key: string, value: string) => void data.set(key, value),
      removeItem: async (key: string) => void data.delete(key),
    },
    ...overrides,
  };
  const client = createOAuthClient(options);
  async function start(returnTo?: string) {
    const url = new URL((await client.startLogin({ returnTo })).url);
    return `${callback}?code=one&state=${url.searchParams.get("state")}`;
  }
  return { options, client, start, fetch, data };
}

describe("public OAuth client", () => {
  it("consumes the verifier once even for concurrent callbacks and async storage", async () => {
    const { client, start, fetch } = fixture();
    const url = await start("//different.test");
    const results = await Promise.allSettled([
      client.handleCallback(url),
      client.handleCallback(url),
    ]);
    expect(results[0]).toMatchObject({ status: "fulfilled", value: { returnTo: "/" } });
    expect(results[1]).toMatchObject({ status: "rejected", reason: { code: "login_not_started" } });
    expect(fetch).toHaveBeenCalledOnce();
    expect(fetch.mock.calls[0]?.[1]).toMatchObject({
      credentials: "omit",
      redirect: "error",
      cache: "no-store",
    });
  });

  it.each(["&state=extra", "&code=other", "&iss=https://other.test", "#fragment"])(
    "rejects ambiguous callbacks before sending the verifier (%s)",
    async (suffix) => {
      const { client, start, fetch } = fixture();
      await expect(client.handleCallback((await start()) + suffix)).rejects.toThrow();
      expect(fetch).not.toHaveBeenCalled();
    },
  );

  it("shares concurrent userinfo calls without holding an idle profile cache", async () => {
    const { client, start, fetch } = fixture();
    await client.handleCallback(await start());
    fetch.mockImplementation(async () => Response.json({ sub: "scoped", email_verified: true }));
    expect(await Promise.all([client.getUserInfo(), client.getUserInfo()])).toEqual([
      { sub: "scoped", emailVerified: true },
      { sub: "scoped", emailVerified: true },
    ]);
    expect(fetch).toHaveBeenCalledTimes(2);
    await client.getUserInfo();
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it("does not replay a rotating credential after losing the reply", async () => {
    const { client, start, fetch } = fixture();
    await client.handleCallback(await start());
    fetch.mockRejectedValue(new Error("untrusted transport detail"));
    await expect(client.refresh()).rejects.toMatchObject({ code: "unavailable" });
    expect(await client.accessToken()).toBeNull();
    expect(await client.refresh()).toBeNull();
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("rejects a late exchange and revokes the token returned after logout", async () => {
    const { client, start, fetch, data } = fixture();
    let finish!: (value: Response) => void;
    const pending = new Promise<Response>((resolve) => {
      finish = resolve;
    });
    fetch.mockImplementationOnce(() => pending);
    const result = client.handleCallback(await start());
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledOnce());
    expect(await client.logout()).toEqual({ revoked: false });
    finish(grant("late"));
    await expect(result).rejects.toMatchObject({ code: "session_ended" });
    expect(data.size).toBe(0);
    expect(fetch.mock.calls[1]?.[0]).toBe(`${authUrl}/oauth2/revoke`);
  });

  it("separates permission sets and rejects malformed issuer addresses", async () => {
    const { client, start, options } = fixture();
    await client.handleCallback(await start());
    const other = createOAuthClient({ ...options, scopes: ["openid", "email"] });
    expect(await other.accessToken()).toBeNull();
    expect(() => createOAuthClient({ ...options, authUrl: `${authUrl}?other` })).toThrow();
  });
});

it("access-only tokens last until expiry even when refresh is unavailable", async () => {
  let now = 10;
  const { client, start, fetch } = fixture({ now: () => now });
  fetch.mockResolvedValueOnce(
    Response.json({ access_token: "access", token_type: "Bearer", expires_in: 20 }),
  );
  await client.handleCallback(await start());
  expect(await client.refresh()).toBeNull();
  now += 19_999;
  expect(await client.accessToken()).toBe("access");
  now++;
  expect(await client.accessToken()).toBeNull();
  expect(fetch).toHaveBeenCalledOnce();
});

it("logout clears corrupt local data without claiming remote revocation", async () => {
  const { client, start, data } = fixture();
  await client.handleCallback(await start());
  for (const key of data.keys()) data.set(key, "{");
  await start();
  expect(await client.logout()).toEqual({ revoked: false });
  expect(data.size).toBe(0);
});
