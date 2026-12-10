/**
 * Live delegation status for voiceprint matching (Details: TC-4611). A candidate is compared only when its delegation
 * is confirmed `active` at request time; anything else (revoked, unknown, missing, verifier error) is refused before
 * any template is opened.
 */
export type DelegationStatus = "active" | "revoked" | "unknown";

export interface DelegationQuery {
  /** Authenticated project of the caller (null outside an authenticated app, e.g. in tests). */
  projectId: string | null;
  delegateIds: readonly string[];
}

export interface BiometricDelegationVerifier {
  /** Must return a status for each id; ids it omits count as `unknown`. May throw; callers fail closed. */
  verify(query: DelegationQuery): Promise<Map<string, DelegationStatus>>;
}

/** Default when no verifier is configured: nothing can be confirmed, so every match is refused. */
export const failClosedVerifier: BiometricDelegationVerifier = {
  async verify({ delegateIds }) {
    return new Map(delegateIds.map((id) => [id, "unknown" as const]));
  },
};

/**
 * Asks an external endpoint: `POST {url}` with `{"project_id","delegate_ids":[...]}`, expecting
 * `{"delegations":[{"delegate_id","status":"active"|"revoked"}]}`. Any other answer is `unknown`.
 */
export function httpDelegationVerifier(
  url: string,
  timeoutMs: number,
  fetchImpl: typeof fetch = fetch,
  bearerToken = "",
): BiometricDelegationVerifier {
  return {
    async verify({ projectId, delegateIds }) {
      const statuses = new Map<string, DelegationStatus>(delegateIds.map((id) => [id, "unknown"]));
      const headers: Record<string, string> = { "content-type": "application/json" };
      if (bearerToken) headers.authorization = `Bearer ${bearerToken}`;
      const response = await fetchImpl(url, {
        method: "POST",
        headers,
        body: JSON.stringify({ project_id: projectId, delegate_ids: delegateIds }),
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!response.ok) throw new Error("delegation verifier unavailable");
      const body = (await response.json()) as { delegations?: unknown };
      if (!Array.isArray(body.delegations)) throw new Error("delegation verifier unavailable");
      for (const entry of body.delegations as { delegate_id?: unknown; status?: unknown }[]) {
        if (typeof entry?.delegate_id !== "string" || !statuses.has(entry.delegate_id)) continue;
        if (entry.status === "active" || entry.status === "revoked") statuses.set(entry.delegate_id, entry.status);
      }
      return statuses;
    },
  };
}

export function verifierFromConfig(config: {
  delegationVerifyUrl: string;
  delegationVerifyToken?: string;
  delegationVerifyTimeoutMs: number;
}): BiometricDelegationVerifier {
  return config.delegationVerifyUrl
    ? httpDelegationVerifier(config.delegationVerifyUrl, config.delegationVerifyTimeoutMs, fetch, config.delegationVerifyToken ?? "")
    : failClosedVerifier;
}
