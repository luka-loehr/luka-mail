import type { Env } from "./types";

const DEFAULT_BOTS_SSO_AUDIENCE = "lmail";
const JWKS_TTL_MS = 5 * 60 * 1000;
const JWKS_MIN_REFRESH_GAP_MS = 15 * 1000;
const JWKS_FETCH_TIMEOUT_MS = 5000;

interface JwksEntry {
  keys: Map<string, CryptoKey>;
  fetchedAt: number;
}

const jwksCache = new Map<string, JwksEntry>();

export function clearBotsJwksCache(): void {
  jwksCache.clear();
}

function base64UrlDecode(value: string): Uint8Array<ArrayBuffer> | null {
  if (!/^[A-Za-z0-9_-]*$/.test(value) || value.length % 4 === 1) return null;
  const padded = value.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (value.length % 4)) % 4);
  try {
    const binary = atob(padded);
    const out = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
    return out;
  } catch {
    return null;
  }
}

function decodeJsonSegment(segment: string): Record<string, unknown> | null {
  const bytes = base64UrlDecode(segment);
  if (!bytes) return null;
  try {
    const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    const parsed: unknown = JSON.parse(text);
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function isInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value);
}

export function isEdDsaJwt(token: string): boolean {
  const dot = token.indexOf(".");
  if (dot <= 0) return false;
  const header = decodeJsonSegment(token.slice(0, dot));
  return header !== null && header.alg === "EdDSA";
}

interface RawJwk {
  kty?: unknown;
  crv?: unknown;
  kid?: unknown;
  x?: unknown;
  use?: unknown;
  alg?: unknown;
}

async function fetchJwks(
  jwksUrl: string,
  fetcher: typeof fetch,
  nowMs: number,
): Promise<Map<string, CryptoKey> | null> {
  try {
    const response = await fetcher(jwksUrl, {
      method: "GET",
      headers: { Accept: "application/json" },
      signal: AbortSignal.timeout(JWKS_FETCH_TIMEOUT_MS),
    });
    if (!response.ok) return null;
    const body = (await response.json()) as { keys?: unknown };
    if (!Array.isArray(body.keys)) return null;

    const keys = new Map<string, CryptoKey>();
    for (const raw of body.keys as RawJwk[]) {
      if (
        !raw ||
        typeof raw !== "object" ||
        raw.kty !== "OKP" ||
        raw.crv !== "Ed25519" ||
        typeof raw.kid !== "string" ||
        raw.kid.length === 0 ||
        typeof raw.x !== "string" ||
        raw.x.length === 0
      ) {
        continue;
      }
      if (raw.use !== undefined && raw.use !== "sig") continue;
      if (raw.alg !== undefined && raw.alg !== "EdDSA") continue;
      try {
        const key = await crypto.subtle.importKey(
          "jwk",
          { kty: "OKP", crv: "Ed25519", x: raw.x },
          { name: "Ed25519" },
          false,
          ["verify"],
        );
        keys.set(raw.kid, key);
      } catch {
        // Skip malformed JWK entries.
      }
    }
    jwksCache.set(jwksUrl, { keys, fetchedAt: nowMs });
    return keys;
  } catch {
    return null;
  }
}

async function resolvePublicKey(
  kid: string,
  jwksUrl: string,
  fetcher: typeof fetch,
  nowMs: number,
): Promise<CryptoKey | null> {
  const cached = jwksCache.get(jwksUrl);
  if (cached && nowMs - cached.fetchedAt < JWKS_TTL_MS) {
    const hit = cached.keys.get(kid);
    if (hit) return hit;
    if (nowMs - cached.fetchedAt < JWKS_MIN_REFRESH_GAP_MS) return null;
  }
  const fresh = await fetchJwks(jwksUrl, fetcher, nowMs);
  if (!fresh) return cached?.keys.get(kid) ?? null;
  return fresh.get(kid) ?? null;
}

export interface VerifiedBotsSso {
  sub: string;
}

export interface VerifyBotsSsoOptions {
  nowSeconds?: number;
  fetcher?: typeof fetch;
}

export async function verifyBotsSsoJwt(
  env: Pick<Env, "BOTS_SSO_ISSUER" | "BOTS_SSO_JWKS_URL" | "BOTS_SSO_AUDIENCE" | "BOTS_SSO_ALLOWED_SUBS">,
  token: string,
  options: VerifyBotsSsoOptions = {},
): Promise<VerifiedBotsSso | null> {
  const issuer = env.BOTS_SSO_ISSUER?.trim();
  const allowedRaw = env.BOTS_SSO_ALLOWED_SUBS?.trim();
  if (!issuer || !allowedRaw) return null;

  const allowedSubs = new Set(allowedRaw.split(",").map((s) => s.trim()).filter(Boolean));
  if (allowedSubs.size === 0) return null;

  const audience = env.BOTS_SSO_AUDIENCE?.trim() || DEFAULT_BOTS_SSO_AUDIENCE;
  const jwksUrl = env.BOTS_SSO_JWKS_URL?.trim() || `${issuer.replace(/\/+$/, "")}/.well-known/jwks.json`;

  const parts = token.split(".");
  if (parts.length !== 3) return null;
  const [headerSeg, payloadSeg, signatureSeg] = parts as [string, string, string];

  const header = decodeJsonSegment(headerSeg);
  if (!header || header.alg !== "EdDSA") return null;
  const kid = header.kid;
  if (typeof kid !== "string" || kid.length === 0) return null;

  const claims = decodeJsonSegment(payloadSeg);
  if (!claims) return null;

  const nowSeconds = options.nowSeconds ?? Math.floor(Date.now() / 1000);
  const { iss, sub, aud, exp, iat, nbf } = claims;

  if (iss !== issuer) return null;
  const audMatch = aud === audience || (Array.isArray(aud) && aud.some((entry) => entry === audience));
  if (!audMatch) return null;
  if (!isInteger(exp) || exp <= nowSeconds) return null;
  if (iat !== undefined && !isInteger(iat)) return null;
  if (nbf !== undefined && (!isInteger(nbf) || nbf > nowSeconds + 60)) return null;
  if (typeof sub !== "string" || !allowedSubs.has(sub)) return null;

  const signature = base64UrlDecode(signatureSeg);
  if (!signature) return null;

  const key = await resolvePublicKey(kid, jwksUrl, options.fetcher ?? fetch, nowSeconds * 1000);
  if (!key) return null;

  const valid = await crypto.subtle.verify(
    "Ed25519",
    key,
    signature,
    new TextEncoder().encode(`${headerSeg}.${payloadSeg}`),
  );
  if (!valid) return null;

  return { sub };
}
