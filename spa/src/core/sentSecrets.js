// The bridge freezes these five public fields on each message. Keep the same
// shape on the local row, separate from the IDs used to post or retry it.
import { ICON_LOCK } from "./icons.js";
import { secretChipLabel, secretOverridesEnvironment } from "./secretLabels.js";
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

// A frozen deadline can outlive its inventory record. Where present, the
// inventory's server-clock status takes precedence.
export const secretExpired = ref => typeof ref?.expires_at === "string" && Date.parse(ref.expires_at) <= Date.now();

export function sentSecretChipHtml(metadata, suffix = "", overrides = false) {
  const label = secretChipLabel(metadata) || secretSummary([metadata]) || "Secret attachment";
  const status = suffix ? ` · ${suffix}` : "";
  const badge = overrides ? ' <span class="badge secret-override-chip">overrides environment</span>' : "";
  return `<span class="thread-secret-chip"><span class="secret-chip-icon" aria-hidden="true">${ICON_LOCK}</span><span>${esc(label + status)}${badge}</span></span>`;
}

function statusLabel(entry, ref) {
  if (!entry) return secretExpired(ref) ? "Expired" : "";
  if (entry.revoked_at != null || entry.status === "revoked") return "Revoked";
  if (entry.status === "expired") return "Expired";
  return entry.status === "unavailable" ? "Unavailable" : "";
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
    return sentSecretChipHtml(entry || ref || { name }, statusLabel(entry, ref), secretOverridesEnvironment(entry, entries));
  }).join("");
  return chips ? `<div class="thread-secret-chips">${chips}</div>` : "";
}
