// The same editor for an Inbox row and a conversation header. Capture the
// addressed identity on opening, and the roster write just before saving.
import "../styles/editAgent.css";
import { agentNameRefusal, normalizedAgentName } from "./agentName.js";
import { agentNameInputAttributes, agentNameNoteHtml, showAgentNameError, wireAgentNameField } from "./agentNameField.js";
import { patchAgentIfUnwritten } from "./agentRowRecord.js";
import { bridgeCapabilities } from "./changeEvents.js";
import { commandRefusalMessage } from "./commandRefusal.js";
import { deviceMethodSupport } from "./deviceMethodSupport.js";
import { splitDeviceKey } from "./deviceKey.js";
import { fieldTraits } from "./fieldTraits.js";
import { mountIconPicker } from "./iconPicker.js";
import { modalDialogHtml, openModal } from "./modal.js";

const NAME_ID = "edit-agent-name";
const UNSUPPORTED = "Update this computer’s Build bridge to rename agents.";

export const canRenameAgent = (deviceId) => deviceMethodSupport(deviceId, "agent.rename") === true;

function nameField(name) {
  // An automatically derived project name can be longer than a chosen name.
  const value = agentNameRefusal(name) ? "" : name;
  return `<div class="edit-agent-field">
    <label for="${NAME_ID}">Name</label>
    <input type="text" ${fieldTraits("line")} ${agentNameInputAttributes(NAME_ID, value)} placeholder="Automatic" />
    ${agentNameNoteHtml(NAME_ID, value)}
    <p class="sub">Leave blank to restore the automatic name.</p>
  </div>`;
}

function editorHtml(agent) {
  return modalDialogHtml(`<form>
    <h3 id="edit-agent-title">Edit agent</h3>
    ${nameField(agent.name)}
    <div data-agent-icon></div>
    <div class="adderr" data-edit-error role="alert"></div>
    <div class="row">
      <button class="btn" type="button">Cancel</button>
      <button class="btn primary" type="submit">Save</button>
    </div>
  </form>`, { className: "edit-agent", labelledBy: "edit-agent-title" });
}

async function saveName({ deviceId, entityId, agentId }, { capture, call }, name) {
  const seen = await capture(entityId);
  if (!seen?.live()) throw new Error("This agent is no longer available.");
  if (!bridgeCapabilities(deviceId).agents.rename) throw new Error(UNSUPPORTED);
  const answer = await call("agent.rename", { entity_id: entityId, agent_id: agentId, name });
  if (answer?.agent_id !== agentId || (answer.name !== null && typeof answer.name !== "string")) {
    throw new Error("This computer did not confirm the new name.");
  }
  await patchAgentIfUnwritten(seen, agentId, (agent) => ({ ...agent, name: answer.name }));
}

export function openAgentEditor(agent, actions) {
  const origin = document.activeElement;
  let saving = false;
  let picker;
  const modal = openModal({
    dialogHtml: editorHtml(agent), initialFocus: "input", trap: true,
    isCovered: () => Boolean(picker?.isOpen()),
    onClosing: () => picker?.dispose(),
    canDismiss: () => !saving, restoreFocus: actions.restoreFocus || (() => origin),
  });
  const form = modal.body.querySelector("form");
  const input = form.querySelector("input");
  const cancel = form.querySelector('button[type="button"]');
  const save = form.querySelector('button[type="submit"]');
  const holder = form.querySelector("[data-agent-icon]");
  const problem = form.querySelector("[data-edit-error]");
  let confirmed = normalizedAgentName(input.value);
  const updateSave = () => { save.disabled = saving || !picker.valid(); };
  picker = mountIconPicker(holder, {
    deviceId: agent.deviceId, agent: { id: agent.agentId, provider: agent.provider },
    project: { id: agent.projectId, name: agent.projectBadge?.name || agent.project,
      environment_id: splitDeviceKey(agent.projectBadge?.key)?.projectId },
    isProjectAgent: agent.isProjectAgent, onChange: updateSave,
  });
  wireAgentNameField(input);
  cancel.onclick = modal.close;
  function setSaving(pending) {
    saving = pending;
    input.readOnly = pending;
    holder.inert = pending;
    cancel.disabled = pending;
    updateSave();
    save.textContent = pending ? "Saving…" : "Save";
  }
  form.onsubmit = async (event) => {
    event.preventDefault();
    if (saving || modal.isClosing() || !picker.valid()) return;
    if (agentNameRefusal(input.value)) return input.focus();
    problem.textContent = "";
    setSaving(true);
    const name = normalizedAgentName(input.value);
    const renaming = name !== confirmed;
    try {
      if (renaming) await saveName(agent, actions, name);
    } catch (error) {
      setSaving(false);
      showAgentNameError(input, commandRefusalMessage(error, UNSUPPORTED));
      return input.focus();
    }
    // Separate bridge operations. Keep a failed draft and retry only the
    // change that still needs saving, even when the name already landed.
    confirmed = name;
    try {
      await picker.save();
      void modal.close();
    } catch (error) {
      setSaving(false);
      const reason = commandRefusalMessage(error, "Update this computer’s Build bridge to save icons.");
      problem.textContent = renaming ? `Name saved. Icon not saved. ${reason}` : reason;
    }
  };
  modal.admitFocus();
  input.select();
}
