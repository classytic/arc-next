/**
 * `configureAuth({ awaitOrg })`: while the app is still resolving the caller's organization (a dashboard picking its
 * branch), a request whose organization comes from `getOrgId` waits, then leaves with the resolved header; a request
 * naming its organization (or `null`, user-level) leaves at once. Absent `awaitOrg`, nothing waits.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createCrudApi } from "../../src/client/api.js";
import { configureAuth, configureClient } from "../../src/client/client.js";

let fetchMock: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(
    async () =>
      new Response(JSON.stringify({ data: [] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
  );
  configureClient({ baseUrl: "http://api.test" });
});
afterEach(() => {
  fetchMock.mockRestore();
  configureAuth({});
});

const orgOf = (i: number) =>
  new Headers((fetchMock.mock.calls[i]![1] as RequestInit).headers).get("x-organization-id");

describe("awaitOrg", () => {
  it("holds an org-scoped request until the organization resolves, then sends it with the header", async () => {
    let org: string | null = null;
    let release!: () => void;
    let pending: Promise<void> | null = new Promise<void>((r) => (release = r));
    configureAuth({ getToken: () => "t", getOrgId: () => org, awaitOrg: () => pending });
    const api = createCrudApi("todos");
    const call = api.getAll();
    await new Promise((r) => setTimeout(r, 20));
    expect(fetchMock).not.toHaveBeenCalled();
    org = "branch-1";
    pending = null;
    release();
    await call;
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(orgOf(0)).toBe("branch-1");
  });

  it("a request naming its organization, or none, leaves at once", async () => {
    configureAuth({
      getToken: () => "t",
      getOrgId: () => null,
      awaitOrg: () => new Promise<void>(() => {}),
    });
    const api = createCrudApi("iam");
    await api.getAll({ organizationId: null });
    await api.getAll({ organizationId: "b2" });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(orgOf(1)).toBe("b2");
  });

  it("without awaitOrg nothing waits", async () => {
    configureAuth({ getToken: () => "t", getOrgId: () => null });
    await createCrudApi("todos").getAll();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
