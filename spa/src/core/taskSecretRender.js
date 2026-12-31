import { esc } from "./text.js";
import { secretChipsHtml } from "./secretComposer.js";
import { secretExpired, sentSecretChipHtml } from "./sentSecrets.js";
import { taskSecretCanRevoke } from "./taskSecretRevocation.js";

const statuses = {
  available: "Available", unavailable: "Unavailable", revoked: "Revoked",
  expired: "Expired",
};

function revokeButton(id, entry, pending) {
  if (!pending && !taskSecretCanRevoke(entry)) return "";
  const disabled = pending && !pending.retry ? " disabled" : "";
  return `<button type="button" class="btn mini" data-task-secret-revoke="${esc(id)}"${disabled}>${pending?.retry ? "Retry revoke" : "Revoke"}</button>`;
}

function actions(id, entry, pending, supported) {
  if (!supported) return "";
  const revoke = revokeButton(id, entry, pending);
  const audit = entry ? `<button type="button" class="btn mini" data-task-secret-audit="${esc(id)}">Audit</button>` : "";
  return revoke + audit;
}

const empty = { entries: new Map(), pending: {}, supported: false };

function statusLabel(ref, entry, pending) {
  if (pending) return "Revoking";
  if (statuses[entry?.status]) return statuses[entry.status];
  if (secretExpired(ref)) return "Expired";
  // A receipt may land before the grant replaces its staged inventory row.
  return entry?.status === "staged" ? "" : "Unknown";
}

function chip(ref, model) {
  if (!ref?.secret_id || ref.scope !== "project") return "";
  const id = ref.secret_id;
  const entry = model.entries.get(id);
  const pending = Object.hasOwn(model.pending, id) ? model.pending[id] : null;
  const metadata = entry?.status === "staged" ? ref : entry || ref;
  return `<div class="task-secret-chip" data-task-secret-id="${esc(id)}">
    ${sentSecretChipHtml(metadata, statusLabel(ref, entry, pending))}
    ${actions(id, entry, pending, model.supported)}
    ${taskSecretActionsHtml(id, model)}
  </div>`;
}

export function taskSecretChipsHtml(refs, model = empty) {
  if (model.hidden || !Array.isArray(refs) || !refs.length) return "";
  return `<div class="thread-secret-chips">${refs.map(ref => chip(ref, model)).join("")}</div>`;
}

function taskSecretActionsHtml(id, model) {
  const auditName = model.auditId === id ? model.auditName : "";
  const error = model.error?.id === id ? model.error.message : "";
  if (!auditName && !error) return "";
  return `<section data-task-secret-actions aria-label="Task secret actions">
    ${auditName ? auditHtml(auditName, model.audit) : ""}
    ${error ? `<p class="adderr" role="alert">${esc(error)}</p>` : ""}
  </section>`;
}

function auditHtml(name, audit) {
  const history = audit?.events.map(row => `<li>${esc(row.outcome)} · ${esc(row.actor_id)} · ${esc(new Date(row.occurred_at * 1000).toLocaleString())}</li>`).join("");
  return `<h3>Audit for ${esc(name)}</h3>
    <button type="button" class="btn mini" data-task-secret-audit-close>Close audit</button>
    ${audit ? `<div data-task-secret-audit-results>${history ? `<ol>${history}</ol>` : '<p class="dim">No audit events yet.</p>'}</div>` : ""}
    ${audit?.next ? '<button type="button" class="btn mini" data-task-secret-audit-more>More audit events</button>' : ""}`;
}

export const taskSecretFormStatusHtml = '<p class="warn" role="status" data-task-secret-form-status hidden></p>'
  + '<button class="btn mini" type="button" data-task-secret-retry hidden>Retry</button>';

export const taskComposerSecretChips = (refs, removable) =>
  secretChipsHtml(refs, { removable });

export const pendingTaskSecretChips = refs =>
  `<div class="thread-secret-chips">${refs.map(ref => sentSecretChipHtml(ref)).join("")}</div>`;

/** A comment's secrets: as sent while it is on its way, then with their status. */
export const taskCommentSecretsHtml = (row, model) =>
  (row.pending && row.secrets ? pendingTaskSecretChips(row.secrets) : taskSecretChipsHtml(row.secrets, model));

export function pendingTaskCreateHtml(attempt) {
  if (!attempt) return "";
  return `<div data-pending-task-create="${esc(attempt.localId)}" role="status">
    <strong>${esc(attempt.params.title)}</strong> · Filing
    ${pendingTaskSecretChips(attempt.refs)}
  </div>`;
}
