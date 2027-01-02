// The same editor for an Inbox row and a conversation header. Capture the
// addressed identity on opening, and the roster write just before saving.
import "../styles/editAgent.css";
import { agentNameRefusal, normalizedAgentName } from "./agentName.js";
import { agentNameInputAttributes, agentNameNoteHtml, showAgentNameError, wireAgentNameField } from "./agentNameField.js";
import { patchAgentIfUnwritten } from "./agentRowRecord.js";
import { bridgeCapabilities } from "./changeEvents.js";
import { commandRefusalMessage } from "./commandRefusal.js";
import { deviceMethodSupport } from "./deviceMethodSupport.js";
import { fieldTraits } from "./fieldTraits.js";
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
  const modal = openModal({
    dialogHtml: editorHtml(agent), initialFocus: "input", trap: true,
    canDismiss: () => !saving, restoreFocus: actions.restoreFocus || (() => origin),
  });
  const form = modal.body.querySelector("form");
  const input = form.querySelector("input");
  const cancel = form.querySelector('button[type="button"]');
  const save = form.querySelector('button[type="submit"]');
  wireAgentNameField(input);
  cancel.onclick = modal.close;
  function setSaving(pending) {
    saving = pending;
    input.readOnly = pending;
    cancel.disabled = save.disabled = pending;
    save.textContent = pending ? "Saving…" : "Save";
  }
  form.onsubmit = async (event) => {
    event.preventDefault();
    if (saving || modal.isClosing()) return;
    if (agentNameRefusal(input.value)) return input.focus();
    setSaving(true);
    try {
      await saveName(agent, actions, normalizedAgentName(input.value));
      void modal.close();
    } catch (error) {
      setSaving(false);
      showAgentNameError(input, commandRefusalMessage(error, UNSUPPORTED));
      input.focus();
    }
  };
  modal.admitFocus();
  input.select();
}
