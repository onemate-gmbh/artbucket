import type { Scope } from "@/lib/scopes";

/**
 * onemate fork: the role someone gets on the landing project the first time
 * the organization's single sign-on lets them in (lib/core/sso.ts), from
 * `SSO_JOIN_SCOPE`. Read, propose or write; never admin, which manages people
 * and keys and stays a grant an admin gives by hand. Unset: read, as upstream
 * (decision 0016). Joining by email domain is untouched: no provider vouches
 * for those people.
 *
 * Pure: `pnpm test` runs it under plain Node.
 */
export const SSO_JOIN_SCOPES = ["read", "propose", "write"] as const satisfies readonly Scope[];
export type SsoJoinScope = (typeof SSO_JOIN_SCOPES)[number];

export function parseSsoJoinScope(raw: string | undefined): SsoJoinScope {
  const v = raw?.trim();
  if (!v) return "read";
  if ((SSO_JOIN_SCOPES as readonly string[]).includes(v)) return v as SsoJoinScope;
  throw new Error(`SSO_JOIN_SCOPE must be ${SSO_JOIN_SCOPES.join(", ")}; got "${v}"`);
}
