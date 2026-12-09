import { beforeEach, describe, expect, it } from "vitest";
import { clearBotsJwksCache, isEdDsaJwt, verifyBotsSsoJwt } from "../src/worker/bots-sso";

function base64UrlEncode(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function makeKeyPair(kid: string) {
  const pair = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"])) as CryptoKeyPair;
  const pubJwk = (await crypto.subtle.exportKey("jwk", pair.publicKey)) as JsonWebKey;
  return {
    privateKey: pair.privateKey,
    jwk: { kty: "OKP", crv: "Ed25519", alg: "EdDSA", use: "sig", kid, x: pubJwk.x! },
  };
}

async function signEdDsa(privateKey: CryptoKey, kid: string, claims: Record<string, unknown>): Promise<string> {
  const header = base64UrlEncode(new TextEncoder().encode(JSON.stringify({ alg: "EdDSA", typ: "JWT", kid })));
  const payload = base64UrlEncode(new TextEncoder().encode(JSON.stringify(claims)));
  const input = `${header}.${payload}`;
  const sig = await crypto.subtle.sign("Ed25519", privateKey, new TextEncoder().encode(input));
  return `${input}.${base64UrlEncode(new Uint8Array(sig))}`;
}

describe("bots-sso EdDSA verification", () => {
  const now = 1_765_260_000;
  const env = {
    BOTS_SSO_ISSUER: "https://bots.example.test",
    BOTS_SSO_JWKS_URL: "https://bots.example.test/.well-known/jwks.json",
    BOTS_SSO_AUDIENCE: "lmail",
    BOTS_SSO_ALLOWED_SUBS: "acct-allowed-1",
  };

  beforeEach(() => {
    clearBotsJwksCache();
  });

  it("verifies a valid EdDSA token and caches JWKS", async () => {
    const { privateKey, jwk } = await makeKeyPair("k1");
    const token = await signEdDsa(privateKey, "k1", {
      iss: env.BOTS_SSO_ISSUER,
      sub: "acct-allowed-1",
      aud: "lmail",
      iat: now - 5,
      exp: now + 900,
    });
    expect(isEdDsaJwt(token)).toBe(true);

    let fetches = 0;
    const fetcher: typeof fetch = async () => {
      fetches++;
      return new Response(JSON.stringify({ keys: [jwk] }), { status: 200 });
    };

    expect(await verifyBotsSsoJwt(env, token, { nowSeconds: now, fetcher })).toEqual({ sub: "acct-allowed-1" });
    expect(await verifyBotsSsoJwt(env, token, { nowSeconds: now + 10, fetcher })).toEqual({ sub: "acct-allowed-1" });
    expect(fetches).toBe(1);
  });

  it("rejects expired, wrong issuer, wrong audience, unallowed sub, and tampered tokens", async () => {
    const { privateKey, jwk } = await makeKeyPair("k1");
    const fetcher: typeof fetch = async () => new Response(JSON.stringify({ keys: [jwk] }), { status: 200 });
    const base = {
      iss: env.BOTS_SSO_ISSUER,
      sub: "acct-allowed-1",
      aud: "lmail",
      iat: now - 5,
      exp: now + 900,
    };

    expect(await verifyBotsSsoJwt(env, await signEdDsa(privateKey, "k1", { ...base, exp: now }), { nowSeconds: now, fetcher })).toBeNull();
    expect(await verifyBotsSsoJwt(env, await signEdDsa(privateKey, "k1", { ...base, iss: "https://evil.test" }), { nowSeconds: now, fetcher })).toBeNull();
    expect(await verifyBotsSsoJwt(env, await signEdDsa(privateKey, "k1", { ...base, aud: "orin" }), { nowSeconds: now, fetcher })).toBeNull();
    expect(await verifyBotsSsoJwt(env, await signEdDsa(privateKey, "k1", { ...base, sub: "other-acct" }), { nowSeconds: now, fetcher })).toBeNull();

    const valid = await signEdDsa(privateKey, "k1", base);
    expect(await verifyBotsSsoJwt(env, `${valid.slice(0, -4)}AAAA`, { nowSeconds: now, fetcher })).toBeNull();
  });

  it("returns null when BOTS_SSO_ALLOWED_SUBS is unconfigured", async () => {
    const { privateKey, jwk } = await makeKeyPair("k1");
    const fetcher: typeof fetch = async () => new Response(JSON.stringify({ keys: [jwk] }), { status: 200 });
    const token = await signEdDsa(privateKey, "k1", {
      iss: env.BOTS_SSO_ISSUER,
      sub: "acct-allowed-1",
      aud: "lmail",
      iat: now - 5,
      exp: now + 900,
    });
    expect(await verifyBotsSsoJwt({ ...env, BOTS_SSO_ALLOWED_SUBS: "" }, token, { nowSeconds: now, fetcher })).toBeNull();
  });
});
