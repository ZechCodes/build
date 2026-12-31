// The bridge freezes these five public fields on each message. Keep the same
// shape on the local row, separate from the IDs used to post or retry it.
import { ICON_LOCK } from "./icons.js";
import { secretTimeHtml } from "./chatPresentation.js";
import { secretChipIdentity, secretChipLabel, secretOverridesEnvironment } from "./secretLabels.js";
import { esc } from "./text.js";

const text = value => typeof value === "string" && value.length > 0 && value.length <= 256;

const scopeOf = ref => ref?.grant?.scope ?? ref?.scope;

function publicRef(ref) {
  const { secret_id, name, ttl_seconds, expires_at } = ref || {};
  const scope = scopeOf(ref);
  if (!text(secret_id) || !text(name) || !["agent", "project", "environment"].includes(scope)) return [];
  if (ttl_seconds !== null && !Number.isSafeInteger(ttl_seconds)) return [];
  return [{ secret_id, name, scope, ttl_seconds, expires_at: text(expires_at) ? expires_at : null }];
}

const messageSecretRefs = refs => Array.isArray(refs) ? refs.flatMap(publicRef) : [];

export function provisionalSecrets({ secret_ids, secrets }) {
  if (!Array.isArray(secret_ids)) return {};
  const refs = messageSecretRefs(secrets).filter(ref => secret_ids.includes(ref.secret_id));
  return { secret_ids: [...secret_ids], ...(refs.length ? { secrets: refs } : {}) };
}

export function cacheMessageSecrets(item) {
  if (item?.type !== "message" || !Object.hasOwn(item.data || {}, "secrets")) return item;
  return { ...item, data: { ...item.data, secrets: messageSecretRefs(item.data.secrets) } };
}

export const secretSummary = secrets => Array.isArray(secrets)
  ? secrets.map(ref => ref?.name).filter(text).join(", ") : "";

function lifetimeHtml(metadata) {
  if (metadata.revoked_at != null || metadata.status === "revoked") {
    return secretTimeHtml(metadata.revoked_at, "Revoked") || "Revoked";
  }
  if (metadata.status === "expired") return secretTimeHtml(metadata.expires_at, "Expired") || "Expired";
  return secretTimeHtml(metadata.expires_at, metadata.status ? "Expires" : "");
}

export function sentSecretChipHtml(metadata, { overrides, revoking, fallbackStatus } = {}) {
  const lifetime = lifetimeHtml(metadata);
  const identity = lifetime ? secretChipIdentity(metadata) : secretChipLabel(metadata);
  const label = identity || secretSummary([metadata]) || "Secret attachment";
  const suffix = statusLabel(metadata, revoking, lifetime ? "" : fallbackStatus);
  const status = suffix ? ` · ${esc(suffix)}` : "";
  const badge = overrides ? ' <span class="badge secret-override-chip">overrides environment</span>' : "";
  const timing = lifetime ? ` <span class="secret-chip-lifetime">· ${lifetime}</span>` : "";
  return `<span class="thread-secret-chip"><span class="secret-chip-icon" aria-hidden="true">${ICON_LOCK}</span><span>${esc(label)}${timing}${status}${badge}</span></span>`;
}

function statusLabel(metadata, revoking, fallback) {
  if (revoking) return "Revoking";
  return metadata.status === "unavailable" ? "Unavailable" : fallback;
}

function messageSecretIds(message, refs) {
  const ids = message.secret_ids;
  return Array.isArray(ids) && ids.length ? ids : refs.map(ref => ref.secret_id);
}

export function messageSecretsHtml(message, inventory) {
  const refs = messageSecretRefs(message.secrets);
  const ids = messageSecretIds(message, refs);
  if (!ids.length) return "";
  const entries = inventory instanceof Map ? [...inventory.values()] : Object.values(inventory || {});
  const chips = ids.map((id, index) => {
    const ref = refs.find(secret => secret.secret_id === id);
    const entry = entries.find(secret => secret?.secret_id === id && (!ref || secret.status !== "staged"));
    // Older outboxes may only know a name, or just that there was a secret.
    const name = message.local_post?.secret_names?.[index];
    if (!entry && !ref && !name && message.body) return "";
    return sentSecretChipHtml(entry || ref || { name }, { overrides: secretOverridesEnvironment(entry, entries) });
  }).join("");
  return chips ? `<div class="thread-secret-chips">${chips}</div>` : "";
}
