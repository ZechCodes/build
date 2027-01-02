import { spaceChoices } from "./spaceView.js";
import { hashFromRoute } from "./router.js";
import { esc } from "./text.js";
import "../styles/secretInventory.css";

const scopes = { project: "Project", agent: "Agent", environment: "Environment" };
const statuses = { available: "Available", staged: "Staged", expired: "Expired", revoked: "Revoked", unavailable: "Unavailable" };
export const canRevokeInventoryRow = row => ["available", "staged", "unavailable"].includes(row?.status);
const nameOrder = (left, right) => left.name.localeCompare(right.name) || left.secret_id.localeCompare(right.secret_id);

const localTime = new Intl.DateTimeFormat(undefined, { year: "numeric", month: "short", day: "numeric",
  hour: "numeric", minute: "2-digit", timeZoneName: "short" });

function displayTime(seconds) {
  if (!Number.isSafeInteger(seconds)) return "";
  const date = new Date(seconds * 1000);
  if (Number.isNaN(date.getTime())) return "";
  return localTime.format(date);
}

function originHtml({ source, origin, attaching_agent_id }, deviceId, agentName) {
  if (source.kind !== "task") return origin.kind === "scope_move" ? "Scope move" : "Conversation";
  const label = origin.kind === "task_body" ? "Task body" : "Task comment";
  const taskLink = origin.task_id && (origin.kind === "task_body" || origin.comment_id);
  const href = taskLink && hashFromRoute({ name: "trackerTask", deviceId, projectId: source.project_id,
    taskId: origin.task_id, commentId: origin.comment_id });
  const attacher = attaching_agent_id ? agentName(attaching_agent_id) : "you";
  return `${href ? `<a href="${esc(href)}">${label}</a>` : label}
    <span>Attached by ${esc(attacher)}</span>`;
}

function inventoryButton(action, label, id, { busy, expanded } = {}) {
  return `<button class="btn mini" type="button" data-patch-key="${action}" data-secret-${action}="${esc(id)}"${busy ? ' aria-disabled="true"' : ""}${expanded === undefined ? "" : ` aria-expanded="${expanded}"`}>${label}</button>`;
}

function editActions(row, options) {
  const id = row.secret_id;
  if (Object.hasOwn(options.pending || {}, id)) {
    return `<span role="status">Edit pending</span>${inventoryButton("edit-recover", "Check edit result", id, { busy: options.recovering })}`;
  }
  return options.canEdit && row.status === "available" ? inventoryButton("edit", "Edit", id) : "";
}

function rowActions(row, options) {
  const id = row.secret_id;
  return `<div class="secret-inventory-actions">
    ${inventoryButton("audit", "Audit", id, { expanded: options.audit.row?.secret_id === id })}
    ${inventoryButton("copy", "Copy ID", id)}
    ${editActions(row, options)}
    ${canRevokeInventoryRow(row) ? inventoryButton("revoke", "Revoke", id, { busy: options.revoking }) : ""}
  </div>`;
}

function rowHtml(row, options) {
  const recipient = row.recipient?.agent_id;
  const expiry = row.expires_at === null ? "No expiry" : displayTime(row.expires_at) || "Expiry unavailable";
  return `<li class="secret-inventory-row" data-secret-row data-patch-key="${esc(row.secret_id)}">
    <div class="secret-inventory-meta">
      <strong>${esc(row.name)}</strong>
      <div class="secret-inventory-facts">
        <span>${scopes[row.grant]}</span>${recipient ? `<span>${esc(options.agentName(recipient))}</span>` : ""}
        <span>${expiry}</span><span>${statuses[row.status]}</span>
      </div>
      <div class="secret-inventory-facts">${originHtml(row, options.deviceId, options.agentName)}
        ${row.overridden && row.status === "available" ? '<span class="badge">Overridden in a project</span>' : ""}
      </div>
    </div>
    ${rowActions(row, options)}
    ${options.audit.row?.secret_id === row.secret_id ? inventoryAuditHtml(options.audit, options.agentName) : ""}
  </li>`;
}

const optionHtml = (value, label, current) =>
  `<option data-patch-key="${esc(value)}" value="${esc(value)}"${value === current ? " selected" : ""}>${esc(label)}</option>`;

function projectFilters(rows, { scopeFilter, recipientFilter, agentName }) {
  const recipients = [...new Set(rows.map(row => row.recipient?.agent_id).filter(Boolean))]
    .map(id => [id, agentName(id)]).sort((left, right) => left[1].localeCompare(right[1]));
  return `<div class="secret-inventory-filters">
    <div><label for="secret-inventory-scope">Scope</label> <select id="secret-inventory-scope" data-secret-scope-filter>${[["", "All scopes"], ["project", "Project"], ["agent", "Agent"]]
      .map(([value, label]) => optionHtml(value, label, scopeFilter)).join("")}</select></div>
    ${recipients.length ? `<div><label for="secret-inventory-recipient">Recipient</label> <select id="secret-inventory-recipient" data-secret-recipient-filter>${[["", "All recipients"], ...recipients]
      .map(([value, label]) => optionHtml(value, label, recipientFilter)).join("")}</select></div>` : ""}
  </div>`;
}

export function inventoryRowMatches(row, { scopeFilter, recipientFilter }) {
  return (!scopeFilter || row.grant === scopeFilter) && (!recipientFilter || row.recipient?.agent_id === recipientFilter);
}

const effectiveGroups = [["environment", "Environment"], ["project", "Project"], ["agent", "This agent"]];

function effectiveRowsHtml(rows, options) {
  return effectiveGroups.map(([grant, label]) => {
    const matches = rows.filter(row => row.grant === grant).sort(nameOrder);
    return matches.length ? `<section data-patch-key="${grant}">
      <h3>${label}</h3>
      <ul class="secret-inventory-list" aria-label="${label} grants">${matches.map(row => rowHtml(row, options)).join("")}</ul>
    </section>` : "";
  }).join("");
}

export function inventoryRowsHtml(snapshot, options) {
  if (!snapshot) return '<p class="dim">No saved list yet.</p>';
  if (!snapshot.secrets.length) return '<p class="dim">No secrets.</p>';
  if (snapshot.coverage.mode === "agent") return effectiveRowsHtml(snapshot.secrets, options);
  const rows = snapshot.secrets.filter(row => inventoryRowMatches(row, options))
    .sort((left, right) => Number(right.status === "available") - Number(left.status === "available")
      || left.grant.localeCompare(right.grant) || nameOrder(left, right));
  const filters = snapshot.coverage.mode === "project" ? projectFilters(snapshot.secrets, options) : "";
  return `${filters}${rows.length ? `<ul class="secret-inventory-list" aria-label="Secret grants">${rows.map(row => rowHtml(row, options)).join("")}</ul>`
    : '<p class="dim">No matching secrets.</p>'}`;
}

function auditActor(event, agentName) {
  if (event.actor_kind === "device_user") return "Device user";
  if (event.actor_id) return agentName(event.actor_id);
  return event.actor_kind === "agent" ? "Agent" : "Build";
}

function auditRowHtml(event, agentName) {
  const time = displayTime(event.occurred_at);
  const last = event.attempt_count > 1 && displayTime(event.last_occurred_at);
  return `<li data-patch-key="${event.sequence}">${esc(event.outcome)} · ${esc(auditActor(event, agentName))}
    ${time ? `<span>${time}</span>` : ""}
    ${last ? `<span>${event.attempt_count} attempts · Last ${last}</span>` : ""}
  </li>`;
}

export function inventoryAuditHtml(audit, agentName) {
  if (!audit.row) return "";
  const { record, row, busy } = audit;
  // Environment audits do not identify the actor's project.
  const name = row.source.kind === "environment" && spaceChoices().length > 1 ? () => "Agent" : agentName;
  const rows = record?.events.map(event => auditRowHtml(event, name)).join("");
  const empty = record ? "No audit events yet." : "No saved audit events yet.";
  return `<section data-secret-audit-results data-patch-key="${esc(row.secret_id)}" aria-label="Secret audit">
    <h5>Audit · ${esc(row.name)}</h5>
    ${rows ? `<ol>${rows}</ol>` : `<p class="dim">${empty}</p>`}
    ${record?.next ? inventoryButton("audit-more", "More audit events", row.secret_id, { busy }) : ""}
  </section>`;
}
