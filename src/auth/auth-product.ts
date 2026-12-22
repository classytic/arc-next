/** One browser tab, one product callback. The product server exchanges the code and issues a local bearer. */
export interface ProductLoginOptions {
  apiUrl: string;
  redirectUri: string;
  storage: Pick<Storage, "getItem" | "setItem" | "removeItem">;
  fetch?: typeof fetch;
}

function endpoint(input: string) {
  const url = new URL(input);
  const local = url.protocol === "http:" && ["localhost", "127.0.0.1"].includes(url.hostname);
  if ((!local && url.protocol !== "https:") || url.href !== url.origin + url.pathname) {
    throw new Error("Expected an HTTPS endpoint with no credentials, query or fragment.");
  }
  return url.href;
}

const invalid = () => new Error("Start sign-in again from the product.");
function text(value: unknown) {
  if (typeof value !== "string" || !value || /\s/.test(value)) throw invalid();
  return value;
}

export function createProductLogin(options: ProductLoginOptions) {
  const api = endpoint(options.apiUrl).replace(/\/+$/, "");
  const callback = endpoint(options.redirectUri);
  const key = "arc:product:" + JSON.stringify([api, callback]);
  const { storage, fetch: send = globalThis.fetch.bind(globalThis) } = options;

  async function post(action: string, body: object, token?: string) {
    const result = await send(api + "/product-login/" + action, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(token !== undefined && { authorization: "Bearer " + text(token) }),
      },
      credentials: "omit",
      cache: "no-store",
      redirect: "error",
      signal: AbortSignal.timeout(15000),
      body: JSON.stringify(body),
    });
    if (action === "finish" && result.status === 403) {
      const refusal = await result.json().catch(() => null);
      const code: unknown = refusal?.code;
      // The product chooses its words from the code. The server's own text is never shown.
      if (typeof code === "string" && /^[A-Z][A-Z0-9_]{2,63}$/.test(code)) {
        const message =
          code === "PRODUCT_LOGIN_STALE"
            ? "Sign in again to connect this account."
            : "Use your local sign-in to check your connected account.";
        const email: unknown = refusal?.email;
        throw Object.assign(new Error(message), {
          code,
          ...(typeof email === "string" && /^[^\s@]+@[^\s@]+$/.test(email) && { email }),
        });
      }
    }
    if (result.status === 401 || result.status === 403) {
      throw new Error("Use your local sign-in to check your connected account.");
    }
    if (!result.ok)
      throw new Error("Unable to confirm the result. Check your account before retrying.");
    const data: unknown = await result.json();
    if (!data || typeof data !== "object" || Array.isArray(data)) throw invalid();
    return data as Record<string, unknown>;
  }

  async function start(token?: string, recent = false) {
    const link = token !== undefined;
    const result = await post(link ? "link" : "start", recent ? { recent: true } : {}, token);
    const state = text(result.state),
      proof = text(result.proof);
    const target = new URL(text(result.url));
    const q = target.searchParams;
    if (
      target.protocol !== "https:" ||
      target.username ||
      target.password ||
      target.hash ||
      q.get("redirect_uri") !== callback ||
      q.get("state") !== state ||
      q.get("code_challenge_method") !== "S256" ||
      q.get("response_type") !== "code" ||
      !target.pathname.endsWith("/oauth2/authorize")
    )
      throw invalid();
    const issuer = target.origin + target.pathname.slice(0, -"/oauth2/authorize".length);
    storage.setItem(
      key,
      JSON.stringify({ state, proof, link, issuer, expires: Date.now() + 300000 }),
    );
    return { url: target.href };
  }

  function read(state: string) {
    try {
      const record = JSON.parse(storage.getItem(key) ?? "null");
      if (
        state &&
        record?.state === state &&
        Number.isFinite(record.expires) &&
        record.expires > Date.now()
      )
        return record;
    } catch {
      return null;
    }
    return null;
  }

  function take(callbackUrl: string, link: boolean) {
    const url = new URL(callbackUrl);
    const q = url.searchParams;
    const state = text(q.get("state"));
    const attempt = read(state);
    if (
      url.origin + url.pathname !== callback ||
      url.hash ||
      url.username ||
      url.password ||
      q.getAll("state").length !== 1 ||
      attempt?.link !== link
    )
      throw invalid();
    storage.removeItem(key);
    if (
      q.has("error") ||
      q.getAll("code").length !== 1 ||
      (q.has("iss") && (q.getAll("iss").length !== 1 || q.get("iss") !== attempt.issuer))
    )
      throw invalid();
    return { state, code: text(q.get("code")), proof: text(attempt.proof) };
  }

  return {
    start: () => start(),
    startRecent: () => start(undefined, true),
    startLink: (token: string) => start(text(token)),
    pending: (state: string) => Boolean(read(state)),
    async finish(callbackUrl: string) {
      const body = await post("finish", take(callbackUrl, false));
      return { token: text(body.token) };
    },
    async previewLink(callbackUrl: string, token: string) {
      const result = await post("preview", take(callbackUrl, true), text(token));
      return { email: text(result.email), confirmation: text(result.confirmation) };
    },
    async confirmLink(confirmation: string, token: string) {
      if (
        (await post("confirm", { confirmation: text(confirmation) }, text(token))).linked !== true
      )
        throw invalid();
    },
  };
}
