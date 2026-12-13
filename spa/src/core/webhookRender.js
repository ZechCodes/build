// Markup for the webhook settings panel. Pure: it reads the cached inventory
// and calls the panel holds and returns HTML, every value escaped. Nothing
// here ever sees a credential; rotation lives in webhookRotateDialog.js.
import { esc } from "./text.js";
import "../styles/webhookSettings.css";
import { ageText, awaitsFirstCredential, callStateLabel, failureLabel, hookStateLabel, utcText } from "./webhookModel.js";

const plural = (count, one, many) => `${count} ${count === 1 ? one : many}`;

function targetText(hook) {
  if (hook.target.agent_name) return hook.target.agent_name;
  if (hook.state === "target_missing") return "Removed agent";
  return hook.target.agent_id || "Unknown agent";
}

function pendingText({ count, oldest_received_at_ms: oldest }, nowMs) {
  if (!count) return "No pending calls";
  const age = oldest !== null && nowMs !== null ? `, oldest ${ageText(oldest, nowMs)}` : "";
  return `${count} pending${age}`;
}

function outcomeText(call) {
  const failure = call.failure_code ? ` · ${failureLabel(call.failure_code)}` : "";
  const time = call.received_at_ms === null ? "" : `${utcText(call.received_at_ms)} · `;
  return `${time}${callStateLabel(call.state)}${failure}`;
}

export const FIRST_CREDENTIAL_NOTE = "Build shows a credential once and does not save it; if you lose it, getting a new one replaces it.";

function credentialText(hook) {
  if (awaitsFirstCredential(hook)) return `No credential yet. ${FIRST_CREDENTIAL_NOTE}`;
  const { key_version: version, rotated_at_ms: rotated, previous_valid_until_ms: previous } = hook.credential;
  const when = rotated === null ? "" : `, rotated ${utcText(rotated)}`;
  const overlap = previous === null ? "" : `; the old one works until ${utcText(previous)}`;
  return `Credential version ${version}${when}${overlap}`;
}

function callsHtml(hookId, page) {
  if (!page) return `<div class="webhook-calls" data-webhook-calls="${esc(hookId)}"><p class="dim">No saved calls yet.</p></div>`;
  const rows = page.calls.map(call => `<li data-patch-key="${esc(call.delivery_id)}">${esc(outcomeText(call))}</li>`).join("");
  const more = page.nextCursor
    ? `<button class="btn mini" type="button" data-webhook-action="more-calls" data-hook-id="${esc(hookId)}">More calls</button>` : "";
  return `<div class="webhook-calls" data-webhook-calls="${esc(hookId)}">
    ${rows ? `<ul class="webhook-call-list">${rows}</ul>` : '<p class="dim">No calls yet.</p>'}${more}</div>`;
}

// A hook whose device pairing was replaced belongs to an earlier pairing: it
// is read-only history, so it offers its calls and nothing else. An unknown
// state is never treated as active, so it offers no rotation either.
const ROTATABLE = new Set(["active", "target_missing", "revoked"]);
const READ_ONLY = new Set(["pairing_replaced"]);

const actionButton = (action, id, label, { disabled = false, danger = false } = {}) =>
  `<button class="btn mini${danger ? " danger" : ""}" type="button" data-webhook-action="${action}" data-hook-id="${id}"${disabled ? " disabled" : ""}>${label}</button>`;

function credentialActionHtml(hook, id) {
  if (awaitsFirstCredential(hook)) return actionButton("get-credential", id, "Get credential");
  if (!ROTATABLE.has(hook.state)) return "";
  return actionButton("rotate", id, "Rotate credential…", { disabled: hook.state === "revoked" });
}

function actionsHtml(hook, open) {
  const id = esc(hook.hook_id);
  const calls = `<button class="btn mini" type="button" data-webhook-action="calls" data-hook-id="${id}" aria-expanded="${open}">Recent calls</button>`;
  if (READ_ONLY.has(hook.state)) return `<div class="webhook-actions">${calls}</div>`;
  return `<div class="webhook-actions">
    ${calls}
    ${credentialActionHtml(hook, id)}
    ${actionButton("delete", id, "Delete…", { danger: true, disabled: hook.state === "revoked" })}
  </div>`;
}

/** Whether settings may change `hook` (delete, rotate, get a credential). */
export const isEditable = hook => !READ_ONLY.has(hook.state) && hook.state !== "revoked";

function hookHtml(hook, view) {
  const open = view.open.has(hook.hook_id);
  const facts = [
    view.projectId === null && hook.project_id ? hook.project_id : null,
    `Target: ${targetText(hook)}`,
    pendingText(hook.pending, view.serverNowMs),
    hook.last_call ? `Last call ${outcomeText(hook.last_call)}` : "No calls yet",
    credentialText(hook),
  ].filter(Boolean);
  return `<li class="webhook-row" data-webhook-row="${esc(hook.hook_id)}" data-patch-key="${esc(hook.hook_id)}">
    <div class="webhook-summary">
      <div><strong>${esc(hook.label || "Unnamed webhook")}</strong> <span class="webhook-state">${esc(hookStateLabel(hook.state))}</span></div>
      <p class="webhook-facts">${facts.map(fact => `<span>${esc(fact)}</span>`).join("")}</p>
    </div>
    ${actionsHtml(hook, open)}
    ${open ? callsHtml(hook.hook_id, view.calls.get(hook.hook_id)) : ""}
  </li>`;
}

function inventoryHtml(inventory, view) {
  if (!inventory) return '<p class="dim">No saved list yet.</p>';
  if (!inventory.hooks.length && !inventory.nextCursor) return '<p class="dim">No webhooks. Agents register them with their own tools.</p>';
  const rows = inventory.hooks.map(hook => hookHtml(hook, { ...view, serverNowMs: inventory.serverNowMs })).join("");
  const more = inventory.nextCursor
    ? '<button class="btn mini" type="button" data-webhook-action="more-hooks">Load more webhooks</button>' : "";
  return `${rows ? `<ul class="webhook-list">${rows}</ul>` : ""}${more}`;
}

/** The whole panel for one scope (`projectId` null: the whole device).
 *  `framed` draws it as a settings panel with its own heading. */
export function webhookPanelHtml({ inventory, calls, open, notice, error }, { projectId, framed }) {
  return `<section class="webhook-settings${framed ? " panel" : ""}" aria-label="Webhooks">
    ${framed ? "<h3>Webhooks</h3>" : ""}
    <p class="dim">Calls to a webhook reach its target agent through this device. Agents register webhooks themselves.</p>
    ${inventoryHtml(inventory, { projectId, calls, open })}
    <div role="status">${esc(notice)}</div><div role="alert" class="adderr">${esc(error)}</div>
  </section>`;
}

/** What deleting `hook` will cost, for the confirmation. */
export function deleteConfirmation(hook, countChanged) {
  const { count } = hook.pending;
  return {
    title: `Delete ${hook.label || "this webhook"}?`,
    intro: count
      ? `${plural(count, "pending call", "pending calls")} will be cancelled and never reach the agent.`
      : "No calls are pending.",
    warnings: countChanged ? ["The pending count changed since you opened this."] : [],
    actions: ["Stop accepting calls to this webhook.", "Cancel its pending calls."],
    confirmLabel: "Delete webhook",
    danger: true,
  };
}
