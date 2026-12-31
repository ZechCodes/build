const HOUR_SECONDS = 60 * 60;
const DAY_SECONDS = 24 * HOUR_SECONDS;
const plural = (amount, unit) => `${amount} ${unit}${amount === 1 ? "" : "s"}`;

/** The lifetime stamped on a metadata-only secret chip. */
export function secretTtlLabel(ttlSeconds) {
  if (ttlSeconds === null) return "No expiry";
  const seconds = Number(ttlSeconds);
  if (!Number.isSafeInteger(seconds) || seconds <= 0) return "";
  if (seconds % DAY_SECONDS === 0) return `${plural(seconds / DAY_SECONDS, "day")} after sending`;
  if (seconds % HOUR_SECONDS === 0) return `${plural(seconds / HOUR_SECONDS, "hour")} after sending`;
  if (seconds % 60 === 0) return `${plural(seconds / 60, "minute")} after sending`;
  return `${plural(seconds, "second")} after sending`;
}

export function secretChipIdentity(metadata) {
  const name = metadata?.name;
  const scope = { agent: "Agent", project: "Project", environment: "Environment" }[metadata?.grant?.scope ?? metadata?.scope];
  return name && scope ? `${name} · ${scope}` : "";
}

/** Duration copy for staged chips and sends still awaiting a deadline. */
export function secretChipLabel(metadata) {
  const identity = secretChipIdentity(metadata);
  const ttl = secretTtlLabel(metadata?.ttl_seconds);
  return identity && ttl ? `${identity} · ${ttl}` : "";
}


/** Only live grants can shadow another live name. Staged uploads acquire
 * authority when the user's own message is accepted. */
export const secretIsAvailable = entry => entry?.status === "available" && entry.revoked_at == null;

export function secretOverridesEnvironment(secret, entries = []) {
  return secret?.grant?.scope === "project" && secretIsAvailable(secret)
    && entries.some(entry => entry.grant?.scope === "environment" && secretIsAvailable(entry) && entry.name === secret.name);
}
