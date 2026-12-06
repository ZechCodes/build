import { watchSecretEditAudiences } from "./secretEditAudiences.js";
import { editSourceOf, sameEditSource } from "./secretEditMetadata.js";
import { fieldTraits } from "./fieldTraits.js";
import { ICON_EYE, ICON_EYE_OFF } from "./icons.js";
import { modalDialogHtml, openModal } from "./modal.js";
import { secretTtlSeconds } from "./secretComposer.js";
import { supportsManagementCoverage } from "./secretManagementSupport.js";
import { esc } from "./text.js";
import "../styles/secretEditDialog.css";

const dates = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "long" });
function deadlineText(seconds) {
  if (seconds == null) return "No expiry";
  const date = new Date(seconds * 1000);
  return Number.isNaN(date.getTime()) ? "Expiry unavailable" : dates.format(date);
}
const selectorKey = selector => JSON.stringify(selector);
const audienceKind = { project: "Project", task_attachments: "Project", agent: "Agent", environment: "Environment" };

function dialogHtml(row, attacher) {
  return modalDialogHtml(`<h3 id="secret-edit-title">Edit ${esc(row.name)}</h3>
    ${attacher ? `<p class="sub">Attached by ${esc(attacher)}</p>` : ""}
    <form data-secret-edit-form>
      <div data-secret-edit-fields>
        <label class="secret-field-label" for="secret-edit-value-mode">Value</label>
        <select id="secret-edit-value-mode"><option value="keep">Keep current value</option><option value="replace">Replace value</option></select>
        <div data-secret-edit-replacement hidden>
          <label class="secret-field-label" for="secret-edit-value">New value</label>
          <div class="secret-value-field">
            <input id="secret-edit-value" type="password" ${fieldTraits("identifier")}>
            <button class="iconbtn secret-reveal" type="button" data-secret-edit-reveal aria-pressed="false" aria-label="Show new value">${ICON_EYE}</button>
          </div>
        </div>
        <label class="secret-field-label" for="secret-edit-expiry">Expiry</label>
        <select id="secret-edit-expiry">
          <option value="keep">Keep current expiry</option><option value="none">No expiry</option>
          <option value="3600">In 1 hour</option><option value="86400">In 1 day</option>
          <option value="604800">In 7 days</option><option value="custom">Custom duration</option>
        </select>
        <div data-secret-edit-custom hidden><label class="secret-field-label" for="secret-edit-seconds">Seconds until expiry</label>
          <input id="secret-edit-seconds" type="number" min="60" max="2592000" step="1" ${fieldTraits("identifier")}></div>
        <p class="sub" data-secret-edit-deadline></p>
        <label class="secret-field-label" for="secret-edit-audience">Audience</label>
        <select id="secret-edit-audience"><option value="">Keep current audience</option></select>
      </div>
      <div data-secret-edit-confirmation hidden>
        <h4>Confirm audience change</h4>
        <p data-secret-edit-move></p>
        <p class="sub">The old ID will be revoked and the destination will receive a new ID. Prior recipients may already have a copy.</p>
        ${row.source.kind === "task" ? '<p class="sub">The task keeps the revoked attachment. Removing its chip later affects only the old grant.</p>' : ""}
      </div>
      <p class="warn secret-modal-error" role="alert" hidden></p>
      <div class="row secret-modal-actions">
        <button class="btn" type="button" data-secret-edit-cancel>Cancel</button>
        <button class="btn primary" type="submit" data-secret-edit-save>Save changes</button>
      </div>
    </form>`, { className: "modal-secret modal-secret-edit" });
}

function targetOptions(source, audiences, support) {
  return audiences.filter(({ grant }) => {
    if (sameEditSource(source, grant)) return false;
    if (source.scope === "task_attachments" && grant.scope === "project" && grant.project_id === source.project_id) return false;
    return grant.scope !== "environment" || support?.environment === true;
  });
}

function audienceLabel(source, audiences, agentName) {
  const found = audiences.find(({ grant }) => sameEditSource(source, grant)
    || source.scope === "task_attachments" && grant.scope === "project" && source.project_id === grant.project_id);
  if (found) return found.label;
  const name = source.agent_id ? agentName(source.agent_id) : source.project_id || source.environment_id;
  return `${audienceKind[source.scope]} · ${name}`;
}

function expiryIntent(choice, seconds, now) {
  if (choice === "keep" || choice === "none") return { mode: choice };
  if (!Number.isFinite(now)) throw new Error("Refresh the inventory before setting a new expiry.");
  return { mode: "set", expires_at: Math.floor(now) + secretTtlSeconds(choice, seconds) };
}

const messages = {
  changed: "This grant changed. Close the editor and open it again.",
  refused: "The device refused the edit. Check the current grant and try again.",
  unavailable: "The device cannot accept this edit right now.",
  invalid: "Choose a change to save.",
  invalid_value: "Enter a nonempty replacement of at most 16 KiB without NUL characters.",
};

export function openSecretEditDialog({ row, overlay, active, apply, watchAudiences, agentName = id => id, onClose }) {
  const source = editSourceOf(row);
  const attacher = row.source.kind === "task" ? (row.attaching_agent_id ? agentName(row.attaching_agent_id) : "you") : null;
  let audiences = [], support, pending, clock, conflict, confirmation, busy = false, closed = false;
  let stopAudiences, message = "";
  const modal = openModal({ host: overlay, dialogHtml: dialogHtml(row, attacher), initialFocus: "#secret-edit-value-mode",
    scrimId: "secret-edit-scrim", canDismiss: () => { close(); return false; } });
  const by = selector => modal.body.querySelector(selector);
  const value = by("#secret-edit-value");
  const valueMode = by("#secret-edit-value-mode");
  const expiry = by("#secret-edit-expiry");
  const seconds = by("#secret-edit-seconds");
  const destination = by("#secret-edit-audience");
  const reveal = by("[data-secret-edit-reveal]");
  const submit = by("[data-secret-edit-save]");
  const form = by("[data-secret-edit-form]");
  modal.body.setAttribute("aria-labelledby", "secret-edit-title");

  function mask(revealed) {
    value.type = revealed ? "text" : "password";
    reveal.setAttribute("aria-pressed", String(revealed));
    reveal.setAttribute("aria-label", revealed ? "Hide new value" : "Show new value");
    reveal.innerHTML = revealed ? ICON_EYE_OFF : ICON_EYE;
  }

  function takeValue() {
    const typed = value.value;
    value.value = "";
    mask(false);
    return typed;
  }

  function close() {
    if (closed) return;
    closed = true;
    takeValue();
    stopAudiences?.();
    modal.setVisible(false);
    void modal.close();
    onClose?.();
  }

  function warning(next) {
    message = next;
    paintWarning();
  }

  function paintWarning() {
    const error = by("[role=alert]");
    const pendingElsewhere = pending && !busy ? "Edit pending in another tab." : "";
    error.textContent = conflict ? messages.changed : message || pendingElsewhere;
    error.hidden = !error.textContent;
  }

  const targets = () => targetOptions(source, audiences, support);
  const selected = () => targets().find(({ grant }) => selectorKey(grant) === destination.value);
  const stands = () => !closed && active() && !conflict;

  function updateOptions() {
    const held = destination.value;
    const options = targets().map(({ grant, label }) => new Option(label, selectorKey(grant)));
    if (held && !options.some(option => option.value === held)) options.push(new Option("Selected audience is unavailable", held));
    destination.replaceChildren(new Option(`Keep ${audienceLabel(source, audiences, agentName)}`, ""), ...options);
    destination.value = held;
  }

  const now = () => clock && clock.serverNow + (performance.now() - clock.received) / 1000;

  function deadline() {
    try {
      const intent = expiryIntent(expiry.value, seconds.value, now());
      return deadlineText(({ keep: row.expires_at, set: intent.expires_at })[intent.mode]);
    } catch {
      return "Choose a duration between 60 seconds and 30 days.";
    }
  }

  function updateForm() {
    by("[data-secret-edit-fields]").hidden = Boolean(confirmation);
    by("[data-secret-edit-confirmation]").hidden = !confirmation;
    by("[data-secret-edit-replacement]").hidden = valueMode.value !== "replace";
    by("[data-secret-edit-custom]").hidden = expiry.value !== "custom";
    by("[data-secret-edit-deadline]").textContent = deadline();
    submit.disabled = Boolean(busy || conflict || pending);
    submit.textContent = confirmation ? "Confirm move" : "Save changes";
    by("[data-secret-edit-cancel]").textContent = confirmation ? "Back" : "Cancel";
  }

  function canEditLatest(latest, archived) {
    return !archived && latest?.status === "available" && sameEditSource(source, editSourceOf(latest))
      && supportsManagementCoverage(support, { mode: row.source.kind, include_task_attachments: row.source.kind === "task" });
  }

  function checkSnapshot({ latest, cachedSupport, pendingEdit, serverNow, archived }) {
    support = cachedSupport;
    if (Number.isFinite(serverNow)) clock = { serverNow, received: performance.now() };
    if (!canEditLatest(latest, archived)) { close(); return; }
    conflict = latest.revision !== row.revision;
    pending = pendingEdit;
    paintWarning();
    updateOptions();
    updateForm();
  }

  function snapshotIntents() {
    const target = selected();
    if (destination.value && !target) throw new Error("Choose a current audience.");
    const intent = expiryIntent(expiry.value, seconds.value, now());
    return { valueMode: valueMode.value, expiry: intent, destination: target ? { mode: "set", grant: target.grant } : { mode: "keep" } };
  }

  function confirm(intents) {
    confirmation = intents;
    mask(false);
    const from = audienceLabel(source, audiences, agentName);
    const to = selected().label;
    const effectiveDeadline = { keep: row.expires_at, set: intents.expiry.expires_at }[intents.expiry.mode];
    by("[data-secret-edit-move]").textContent =
      `${from} loses access through the old grant. ${to} gains access through the new grant. ${deadlineText(effectiveDeadline)}.`;
    updateForm();
    by("[data-secret-edit-cancel]").focus();
  }

  async function save() {
    if (!stands() || busy || pending) return;
    let intents;
    try { intents = confirmation || snapshotIntents(); }
    catch (error) { warning(error.message); return; }
    const grant = intents.destination.grant;
    if (grant && !confirmation) { confirm(intents); return; }
    const owns = () => !closed && active() && (!grant || targets().some(target => sameEditSource(grant, target.grant)));
    if (!owns()) { warning("The selected audience changed. Choose it again."); return; }
    await dispatch(intents, owns);
  }

  async function dispatch(intents, owns) {
    busy = true;
    warning("");
    updateForm();
    const result = await apply(intents, { active: owns, takeValue }).catch(() => "unavailable");
    takeValue();
    busy = false;
    if (["accepted", "abandoned", "outcome_unavailable", "pending"].includes(result)) { close(); return; }
    confirmation = null;
    warning(messages[result] || messages.unavailable);
    updateForm();
  }

  form.onsubmit = event => { event.preventDefault(); void save(); };
  form.onchange = () => { if (valueMode.value === "keep") takeValue(); updateForm(); };
  form.oninput = () => { by("[data-secret-edit-deadline]").textContent = deadline(); };
  reveal.onclick = () => { mask(value.type === "password"); value.focus(); };
  by("[data-secret-edit-cancel]").onclick = () => {
    if (!confirmation || busy) { close(); return; }
    confirmation = null;
    updateForm();
    destination.focus();
  };
  stopAudiences = watchAudiences?.(choices => { audiences = choices; updateOptions(); });
  updateForm();
  return { close, checkSnapshot };
}

/** Inventory settings and chat pass the same cached row, coverage and overlay. */
export function secretInventoryEditor(context, audiences = {}) {
  return ({ row, overlay, active, agentName, coverage, onClose }) => openSecretEditDialog({
    row, overlay, active, agentName, onClose,
    watchAudiences: publish => watchSecretEditAudiences(context.deviceId, row, audiences, publish),
    apply: (intents, options) => context.secretManagementCache.applyEdit(coverage, row, intents, options),
  });
}
