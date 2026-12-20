import { expect, it, vi } from "vitest";
import { createProductLogin } from "../../src/auth/auth-product.js";

const redirectUri = "https://product.example.test/auth/callback";
const issuer = "https://identity.example.test/api/auth";
const callback = redirectUri + "?state=tab&code=grant";
function world() {
  const store = new Map<string, string>();
  const url =
    issuer +
    "/oauth2/authorize?" +
    new URLSearchParams({
      redirect_uri: redirectUri,
      state: "tab",
      response_type: "code",
      code_challenge_method: "S256",
    });
  const send = vi.fn(async (input: string | URL | Request, _init?: RequestInit) => {
    switch (String(input).split("/").pop()) {
      case "finish":
        return Response.json({ token: "local" });
      case "preview":
        return Response.json({ email: "tester@example.test", confirmation: "confirm" });
      case "confirm":
        return Response.json({ linked: true });
      default:
        return Response.json({ url, proof: "private-tab", state: "tab" });
    }
  });
  const login = createProductLogin({
    apiUrl: "https://product.example.test/api/auth",
    redirectUri,
    fetch: send,
    storage: {
      getItem: (k) => store.get(k) ?? null,
      setItem: (k, v) => void store.set(k, v),
      removeItem: (k) => void store.delete(k),
    },
  });
  return { login, store, send };
}

it("consumes only one matching callback in the initiating tab", async () => {
  const { login, store, send } = world();
  expect((await login.start()).url).not.toContain("private-tab");
  expect(login.pending("tab")).toBe(true);
  await expect(world().login.finish(callback)).rejects.toThrow();
  await expect(login.finish(callback + "&state=other")).rejects.toThrow();
  await expect(login.finish(callback.replace("product.", "unrelated."))).rejects.toThrow();
  await expect(login.previewLink(callback, "owner")).rejects.toThrow();
  await expect(login.finish(callback + "&iss=" + encodeURIComponent(issuer))).resolves.toEqual({
    token: "local",
  });
  await expect(login.finish(callback)).rejects.toThrow();
  expect(store.size).toBe(0);
  expect(send).toHaveBeenCalledTimes(2);
  expect(send.mock.calls[1]?.[1]).toMatchObject({
    credentials: "omit",
    redirect: "error",
    cache: "no-store",
    body: JSON.stringify({ state: "tab", code: "grant", proof: "private-tab" }),
  });
});
it("links explicitly under the local bearer and persists neither email nor session", async () => {
  const { login, store, send } = world();
  await login.startLink("owner");
  expect([...store.values()].join("")).not.toContain("owner");
  await expect(login.finish(callback)).rejects.toThrow();
  const preview = await login.previewLink(callback, "owner");
  expect(preview.email).toBe("tester@example.test");
  expect(store.size).toBe(0);
  expect(send).toHaveBeenCalledTimes(2);
  await login.confirmLink(preview.confirmation, "owner");
  for (const [, init] of send.mock.calls)
    expect(new Headers(init?.headers).get("authorization")).toBe("Bearer owner");
});
it.each(["&iss=https://other.test", "&error=access_denied", "&code=two"])(
  "consumes malformed or refused grants before exchange %s",
  async (suffix) => {
    const { login, send } = world();
    await login.start();
    await expect(login.finish(callback + suffix)).rejects.toThrow();
    expect(login.pending("tab")).toBe(false);
    expect(send).toHaveBeenCalledTimes(1);
  },
);
