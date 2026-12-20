/** Public authorization-code client for an Arc OAuth provider. One instance per tab and client. */
import type { TokenStorage } from "./auth-token.js";
import { challengeFor, localPath, verifierFor } from "./pkce.js";

export interface OAuthClientOptions {
  /** Trusted issuer mount, including the auth path. */
  authUrl: string;
  clientId: string;
  redirectUri: string;
  storage: TokenStorage;
  scopes: readonly string[];
  fetch?: typeof fetch;
  crypto?: Crypto;
  now?: () => number;
  timeoutMs?: number;
}

export interface OAuthTokens {
  accessToken: string;
  expiresAt: number;
  refreshToken: string | null;
  scopes: string[];
}

export interface OAuthProfile {
  sub: string;
  name?: string;
  email?: string;
  emailVerified?: boolean;
}

export type OAuthLoginErrorCode =
  | "login_not_started"
  | "login_expired"
  | "state_mismatch"
  | "redirect_mismatch"
  | "authorization_denied"
  | "token_exchange_failed"
  | "session_ended"
  | "invalid_response"
  | "unavailable";

export class OAuthLoginError extends Error {
  readonly code: OAuthLoginErrorCode;
  readonly detail?: string;
  constructor(code: OAuthLoginErrorCode, message: string, detail?: string) {
    super(message);
    this.name = "OAuthLoginError";
    this.code = code;
    this.detail = detail;
  }
}

export const PENDING_LOGIN_TTL_MS = 600_000;
const ended = () => new OAuthLoginError("session_ended", "Please sign in again.");
const invalid = () =>
  new OAuthLoginError("invalid_response", "Invalid response from the sign-in service.");
const unavailable = () => new OAuthLoginError("unavailable", "The sign-in service is unavailable.");
const describe = (code: unknown) =>
  typeof code === "string" && /^[a-z_]{1,64}$/.test(code) ? code : undefined;

function endpoint(input: string, field: string) {
  const url = new URL(input);
  const local = url.hostname === "localhost" || url.hostname === "127.0.0.1";
  if (
    (url.protocol !== "https:" && !(local && url.protocol === "http:")) ||
    url.username ||
    url.password ||
    url.href.includes("#") ||
    url.href.includes("?")
  ) {
    throw new Error(
      `${field} must use HTTPS (HTTP only on localhost), without credentials, query or fragment.`,
    );
  }
  return url.href;
}

function parse(raw: string | null): Record<string, unknown> {
  if (!raw) return {};
  try {
    const value: unknown = JSON.parse(raw);
    if (value && typeof value === "object" && !Array.isArray(value)) return { ...value };
  } catch {
    // Missing fields are refused at the protocol boundary.
  }
  return {};
}

function validToken(value: unknown): value is string {
  return typeof value === "string" && !!value && !/\s/.test(value);
}

export function createOAuthClient(options: OAuthClientOptions) {
  const issuer = endpoint(options.authUrl, "authUrl").replace(/\/+$/, "");
  const callback = endpoint(options.redirectUri, "redirectUri");
  const {
    clientId,
    storage,
    now = Date.now,
    crypto = globalThis.crypto,
    timeoutMs = 15_000,
  } = options;
  const send = options.fetch ?? globalThis.fetch.bind(globalThis);
  const scopes = [...new Set(options.scopes)];
  if (!clientId.trim()) throw new Error("clientId is required.");
  if (!scopes.includes("openid") || scopes.some((scope) => !scope || /\s/.test(scope))) {
    throw new Error("Use individual scopes including openid.");
  }
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1)
    throw new Error("Provide a positive timeoutMs.");
  if (!crypto?.subtle || !crypto.getRandomValues) throw new Error("Web Crypto is required.");
  const key = `arc:oauth:${JSON.stringify([issuer, clientId, callback, [...scopes].sort()])}`;
  const pendingKey = `${key}:pending`;
  const tokensKey = `${key}:tokens`;
  let epoch = 0;
  let exchanges = 0;
  let serial = Promise.resolve();
  let refreshing: Promise<OAuthTokens | null> | undefined;
  let profile: Promise<OAuthProfile | null> | undefined;

  // Serialize asynchronous storage only. Logout can proceed during an outstanding network request.
  function exclusive<T>(work: () => Promise<T>) {
    const result = serial.then(work);
    serial = result.then(
      () => {},
      () => {},
    );
    return result;
  }

  function advance() {
    refreshing = undefined;
    profile = undefined;
    return ++epoch;
  }

  function check(version: number) {
    if (version !== epoch) throw ended();
  }

  async function read() {
    const raw = await storage.getItem(tokensKey);
    if (!raw) return null;
    const { accessToken, refreshToken, expiresAt, scopes } = parse(raw);
    if (
      !validToken(accessToken) ||
      !(refreshToken === null || validToken(refreshToken)) ||
      typeof expiresAt !== "number" ||
      !Number.isFinite(expiresAt) ||
      !Array.isArray(scopes) ||
      !scopes.every((s) => typeof s === "string")
    )
      throw ended();
    return { accessToken, refreshToken, expiresAt, scopes } satisfies OAuthTokens;
  }

  async function request(path: string, init: RequestInit) {
    try {
      const res = await send(`${issuer}/oauth2/${path}`, {
        ...init,
        credentials: "omit",
        redirect: "error",
        cache: "no-store",
        signal: AbortSignal.timeout(timeoutMs),
      });
      return { status: res.status, body: parse(await res.text()) };
    } catch {
      throw unavailable();
    }
  }

  function post(path: string, fields: Record<string, string>) {
    return request(path, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
      body: new URLSearchParams({ ...fields, client_id: clientId }).toString(),
    });
  }

  async function revoke(tokens: OAuthTokens) {
    try {
      const { status } = await post("revoke", {
        token: tokens.refreshToken ?? tokens.accessToken,
        token_type_hint: tokens.refreshToken ? "refresh_token" : "access_token",
      });
      return status === 200;
    } catch {
      return false;
    }
  }

  async function exchange(version: number, fields: Record<string, string>, previous?: string) {
    check(version);
    exchanges++;
    try {
      return await issue(version, fields, previous);
    } finally {
      exchanges--;
    }
  }

  async function issue(version: number, fields: Record<string, string>, previous?: string) {
    const { status, body } = await post("token", fields);
    if (status === 429 || status >= 500) throw unavailable();
    if (status !== 200) {
      throw new OAuthLoginError(
        previous ? "session_ended" : "token_exchange_failed",
        "Please start sign-in again.",
        describe(body.error),
      );
    }
    const { access_token, refresh_token, token_type, expires_in, scope } = body;
    if (
      !validToken(access_token) ||
      String(token_type).toLowerCase() !== "bearer" ||
      typeof expires_in !== "number" ||
      !Number.isSafeInteger(expires_in) ||
      expires_in < 1 ||
      (refresh_token !== undefined && !validToken(refresh_token))
    )
      throw invalid();
    const tokens: OAuthTokens = {
      accessToken: access_token,
      refreshToken: refresh_token ?? previous ?? null,
      expiresAt: now() + expires_in * 1000,
      scopes: typeof scope === "string" && scope.trim() ? scope.trim().split(/\s+/) : [],
    };
    const saved = await exclusive(async () => {
      if (epoch !== version) return false;
      await storage.setItem(tokensKey, JSON.stringify(tokens));
      return true;
    });
    if (!saved) await revoke(tokens);
    check(version);
    return tokens;
  }

  function refresh(): Promise<OAuthTokens | null> {
    if (refreshing) return refreshing;
    const version = epoch;
    const operation = exclusive(async () => {
      check(version);
      const held = await read();
      if (!held?.refreshToken) return null;
      // A rotating refresh token is single-use, including when the reply is lost.
      await storage.removeItem(tokensKey);
      return held.refreshToken;
    })
      .then((previous) => {
        check(version);
        return previous
          ? exchange(version, { grant_type: "refresh_token", refresh_token: previous }, previous)
          : null;
      })
      .finally(() => {
        if (refreshing === operation) refreshing = undefined;
      });
    refreshing = operation;
    return operation;
  }

  async function accessToken(): Promise<string | null> {
    const version = epoch;
    const held = await (refreshing ?? exclusive(read));
    check(version);
    if (refreshing) return (await refreshing)?.accessToken ?? null;
    if (!held) return null;
    if (!held.refreshToken) return held.expiresAt > now() ? held.accessToken : null;
    if (held.expiresAt - 30_000 > now()) return held.accessToken;
    return (await refresh())?.accessToken ?? null;
  }

  async function userInfo(version: number) {
    const first = await accessToken();
    if (!first) return null;
    const get = (token: string) =>
      request("userinfo", {
        headers: { authorization: `Bearer ${token}`, accept: "application/json" },
      });
    let res = await get(first);
    check(version);
    if (res.status === 401) {
      const current = await accessToken();
      const renewed = current === first ? (await refresh())?.accessToken : current;
      if (!renewed) return null;
      res = await get(renewed);
      check(version);
    }
    if (res.status !== 200) throw unavailable();
    const { sub, name, email, email_verified } = res.body;
    if (typeof sub !== "string" || !sub) throw invalid();
    return {
      sub,
      ...(typeof name === "string" && { name }),
      ...(typeof email === "string" && { email }),
      ...(typeof email_verified === "boolean" && { emailVerified: email_verified }),
    };
  }

  return {
    async startLogin(input: { returnTo?: string } = {}) {
      const version = epoch;
      const state = verifierFor(crypto);
      const verifier = verifierFor(crypto);
      const returnTo = input.returnTo === undefined ? null : localPath(input.returnTo);
      const url = new URL(`${issuer}/oauth2/authorize`);
      url.search = new URLSearchParams({
        response_type: "code",
        client_id: clientId,
        redirect_uri: callback,
        state,
        scope: scopes.join(" "),
        code_challenge: await challengeFor(crypto, verifier),
        code_challenge_method: "S256",
      }).toString();
      await exclusive(async () => {
        check(version);
        await storage.setItem(
          pendingKey,
          JSON.stringify({ state, verifier, returnTo, createdAt: now() }),
        );
      });
      return { url: url.href };
    },

    async handleCallback(callbackUrl: string | URL) {
      const url = new URL(callbackUrl);
      if (url.origin + url.pathname !== callback || url.username || url.password || url.hash) {
        throw new OAuthLoginError("redirect_mismatch", "Unexpected sign-in return address.");
      }
      const params = url.searchParams;
      const started = epoch;
      const { version, verifier, code, returnTo } = await exclusive(async () => {
        const pending = parse(await storage.getItem(pendingKey));
        if (!pending.state || typeof pending.verifier !== "string") {
          throw new OAuthLoginError("login_not_started", "No sign-in in progress.");
        }
        if (params.getAll("state").length !== 1 || params.get("state") !== pending.state) {
          throw new OAuthLoginError("state_mismatch", "Unexpected sign-in state.");
        }
        await storage.removeItem(pendingKey);
        if (
          typeof pending.createdAt !== "number" ||
          pending.createdAt > now() ||
          now() - pending.createdAt > PENDING_LOGIN_TTL_MS
        ) {
          throw new OAuthLoginError("login_expired", "Please start sign-in again.");
        }
        if (params.has("error")) {
          throw new OAuthLoginError(
            "authorization_denied",
            "Sign-in was declined.",
            describe(params.get("error")),
          );
        }
        const code = params.get("code");
        if (params.getAll("code").length !== 1 || !code) throw invalid();
        if (
          params.has("iss") &&
          (params.getAll("iss").length !== 1 || params.get("iss") !== issuer)
        )
          throw invalid();
        check(started);
        const version = advance();
        await storage.removeItem(tokensKey);
        return {
          version,
          code,
          verifier: pending.verifier,
          returnTo: pending.returnTo === null ? null : localPath(pending.returnTo),
        };
      });
      const tokens = await exchange(version, {
        grant_type: "authorization_code",
        code,
        redirect_uri: callback,
        code_verifier: verifier,
      });
      return { returnTo, tokens };
    },

    refresh,
    accessToken,
    getUserInfo() {
      if (profile) return profile;
      const operation = userInfo(epoch).finally(() => {
        if (profile === operation) profile = undefined;
      });
      profile = operation;
      return operation;
    },

    async logout() {
      let uncertain = exchanges > 0 || !!refreshing;
      advance();
      const held = await exclusive(async () => {
        const value = await read().catch(() => {
          uncertain = true;
          return null;
        });
        await storage.removeItem(tokensKey);
        await storage.removeItem(pendingKey);
        return value;
      });
      if (!held) return { revoked: !uncertain };
      return { revoked: (await revoke(held)) && !uncertain };
    },
  };
}
