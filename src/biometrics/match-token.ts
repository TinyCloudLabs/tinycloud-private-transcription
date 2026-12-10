import { createHmac, timingSafeEqual } from "node:crypto";

/**
 * Short-lived browser-safe capability token strictly scoped to `POST /v1/biometrics/voiceprint/match`.
 * Minted server-to-server via `POST /v1/biometrics/voiceprint/match-token` (requiring `biometrics:*` API key),
 * so browsers can send audio tracks directly to the attested PTX CVM without holding a long-lived API key.
 */
export const MATCH_TOKEN_PREFIX = "tcbm_";
export const DEFAULT_MATCH_TOKEN_TTL_SECS = 300;
export const MAX_MATCH_TOKEN_TTL_SECS = 900;

export interface MatchTokenPayload {
  v: 1;
  project_id: string;
  scope: "biometrics:match";
  exp: number;
}

export interface MintedMatchToken {
  token: string;
  expiresAt: string;
  ttlSeconds: number;
}

function signPayload(encodedPayload: string, secret: Uint8Array): string {
  return createHmac("sha256", secret).update(encodedPayload).digest("base64url");
}

/** Derives a domain-separated match-token HMAC key from a 32-byte sealing key when no separate secret is set. */
export function deriveMatchTokenSecret(sealKey: Uint8Array): Uint8Array {
  return new Uint8Array(createHmac("sha256", sealKey).update("tinycloud.biometrics.match-token/v1").digest());
}

export function mintMatchToken(input: {
  projectId: string;
  secret: Uint8Array;
  ttlSeconds?: number;
  nowMs?: number;
}): MintedMatchToken {
  const ttlSeconds = Math.max(1, Math.min(MAX_MATCH_TOKEN_TTL_SECS, Math.floor(input.ttlSeconds ?? DEFAULT_MATCH_TOKEN_TTL_SECS)));
  const nowMs = input.nowMs ?? Date.now();
  const exp = Math.floor(nowMs / 1000) + ttlSeconds;
  const payload: MatchTokenPayload = { v: 1, project_id: input.projectId, scope: "biometrics:match", exp };
  const encoded = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  const sig = signPayload(encoded, input.secret);
  return {
    token: `${MATCH_TOKEN_PREFIX}${encoded}.${sig}`,
    expiresAt: new Date(exp * 1000).toISOString(),
    ttlSeconds,
  };
}

export function verifyMatchToken(token: string, secret: Uint8Array, nowMs = Date.now()): MatchTokenPayload | null {
  if (!token.startsWith(MATCH_TOKEN_PREFIX)) return null;
  const body = token.slice(MATCH_TOKEN_PREFIX.length);
  const dot = body.indexOf(".");
  if (dot <= 0 || dot !== body.lastIndexOf(".")) return null;
  const encoded = body.slice(0, dot);
  const presentedSig = body.slice(dot + 1);
  if (!encoded || !presentedSig) return null;

  const expectedSig = signPayload(encoded, secret);
  const a = Buffer.from(presentedSig, "utf8");
  const b = Buffer.from(expectedSig, "utf8");
  if (a.length !== b.length || !timingSafeEqual(a, b)) return null;

  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8"));
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const p = parsed as Record<string, unknown>;
  if (p.v !== 1 || p.scope !== "biometrics:match" || typeof p.project_id !== "string" || !p.project_id) return null;
  if (typeof p.exp !== "number" || !Number.isSafeInteger(p.exp)) return null;
  if (p.exp <= Math.floor(nowMs / 1000)) return null;
  return { v: 1, project_id: p.project_id, scope: "biometrics:match", exp: p.exp };
}
