/**
 * onemate fork: what may leave through share links and portals, by a custom
 * field. With SHARE_RELEASE_FIELD set (e.g. `freigabe`), an asset goes out
 * to people outside (a share link, a portal, the URLs they signed) only when
 * its effective value of that field (own over inherited, as search reads it)
 * is one of SHARE_RELEASE_VALUES (e.g. `freigegeben`). No value, or any other
 * (`intern`, `zurückgezogen`), stays inside. Unset: nothing changes.
 *
 * Pure: `pnpm test` runs it under plain Node.
 */

export type ReleaseGate = { field: string; values: string[] } | null;

/** The gate from the environment's two variables; a field without values lets nothing out. */
export function releaseGate(field: string | undefined, values: string | undefined): ReleaseGate {
  const key = field?.trim();
  if (!key) return null;
  return {
    field: key,
    values: (values ?? "")
      .split(",")
      .map((v) => v.trim())
      .filter(Boolean),
  };
}

type Valued = { fields?: Record<string, unknown> | null; inherited?: Record<string, unknown> | null };

/** The value search sees: the asset's own over what it inherits from its collections. */
const effective = (a: Valued, key: string) => ({ ...(a.inherited ?? {}), ...(a.fields ?? {}) })[key];

/** Whether the gate lets it out. No gate: everything that is otherwise deliverable. */
export function released(a: Valued, gate: ReleaseGate): boolean {
  if (!gate) return true;
  const v = effective(a, gate.field);
  return typeof v === "string" && gate.values.includes(v);
}

/** Channels that stay inside: an unreleased asset may be used there. */
export const INSIDE_CHANNELS = ["intern", "internal"];

/**
 * onemate fork: the use check (lib/core/check.ts) weighs the same gate. Unreleased and
 * used outside: refused. No channel given: a warning, so the caller learns to say it.
 */
export function releaseReason(a: Valued, gate: ReleaseGate, channel: string | undefined) {
  if (!gate || released(a, gate)) return null;
  if (channel && INSIDE_CHANNELS.includes(channel.toLowerCase())) return null;
  const v = effective(a, gate.field);
  const why = `Not released for use outside (${gate.field}: ${typeof v === "string" && v ? v : "not set"})`;
  return channel
    ? { code: "not_released" as const, blocking: true, message: `${why}; ask whoever releases assets first` }
    : { code: "not_released" as const, blocking: false, message: `${why}: inside only. Give the channel to settle it` };
}
