import { panelCloseHtml } from "./hostedChatHead.js";
import { ICON_LOCK } from "./icons.js";
import { readCachedMany, subscribeCache } from "./localCache.js";
import { isProvisionalKey } from "./optimistic.js";
import { retainMarkup } from "./retainedMarkup.js";
import { mountSecretInventory } from "./secretInventoryPanel.js";

const title = "Secrets this agent can use";
const triggerSelector = "[data-chat-secret-grants-trigger]";

export function effectiveGrantRecipient(agent, { projectId, ownerId, workspaceId }) {
  if (!projectId || !ownerId || !agent?.id || !agent.thread_id || agent.state === "ended" || isProvisionalKey(agent.id)) return null;
  return { project_id: projectId, owner_id: ownerId, agent_id: agent.id,
    conversation_id: agent.conversation_id || agent.id, generation: agent.thread_id, workspaceId };
}

function retainWithScroll(host, scroller) {
  return retainMarkup(host, update => {
    const offsets = [scroller, ...scroller.querySelectorAll("*")]
      .filter(node => node.scrollLeft || node.scrollTop)
      .map(node => [node, node.scrollLeft, node.scrollTop]);
    update();
    for (const [node, left, top] of offsets) {
      if (node.scrollLeft !== left) node.scrollLeft = left;
      if (node.scrollTop !== top) node.scrollTop = top;
    }
  });
}

function membershipAddresses(deviceId, recipient) {
  const project = { deviceId, entityId: "", kind: "projects" };
  const thread = { deviceId, entityId: recipient.owner_id, kind: "thread", sub: recipient.conversation_id };
  return recipient.workspaceId ? [project, thread, { ...project, kind: "workspaces" }] : [project, thread];
}

function currentGeneration(thread, generation) {
  const { thread_id, retired_thread_ids } = thread || {};
  return !retired_thread_ids?.includes(generation) && (!thread_id || thread_id === generation);
}

function matchesOwner(recipient, project, workspaces) {
  const { workspaceId, project_id, owner_id } = recipient;
  const owner = workspaceId ? workspaces?.find(row =>
    (row.workspace_id || row.id) === workspaceId && row.project_id === project_id) : project;
  return (owner?.entity_id || owner?.run_id) === owner_id;
}

function inventoryScope(recipient, [projects, thread, workspaces]) {
  const { workspaceId: _workspaceId, ...identity } = recipient;
  const project = projects?.value?.find(row => row.project_id === identity.project_id);
  if (!project || project.archived_at || !currentGeneration(thread?.value, identity.generation)) return null;
  if (!matchesOwner(recipient, project, workspaces?.value)) return null;
  return { mode: "agent", ...identity, ...(project.environment_id ? { environmentId: project.environment_id } : {}) };
}

function watchRecipient(deviceId, recipient, current, publish) {
  if (!recipient) {
    publish(null);
    return () => {};
  }
  const addresses = membershipAddresses(deviceId, recipient);
  let sequence = 0;
  const read = async () => {
    const request = ++sequence;
    const records = await readCachedMany(addresses);
    if (request === sequence && current()) publish(inventoryScope(recipient, records));
  };
  const refresh = () => void read().catch(() => {});
  const stops = addresses.map(address => subscribeCache(address, refresh));
  refresh();
  return () => {
    sequence += 1;
    stops.forEach(stop => stop());
  };
}

function syncTrigger(panel, enabled, onOpen) {
  const head = panel?.querySelector(".rail-head");
  if (!head) return;
  const existing = head.querySelector(triggerSelector);
  if (!enabled) { existing?.remove(); return; }
  if (existing) return;
  const template = panel.ownerDocument.createElement("template");
  template.innerHTML = `<button class="btn mini rail-mode chat-secret-grants-trigger" type="button"
    data-chat-secret-grants-trigger title="${title}" aria-label="${title}">${ICON_LOCK}</button>`;
  const trigger = template.content.firstElementChild;
  trigger.onclick = onOpen;
  const actions = head.querySelector("[data-chat-head-actions]");
  if (actions) actions.prepend(trigger);
  else head.querySelector(".rail-who")?.after(trigger);
}

function restoreHeaderFocus(panel) {
  const target = panel.querySelector(triggerSelector) || panel.querySelector(".rail-who");
  if (!target) return;
  if (target.matches(".rail-who")) target.tabIndex = -1;
  target.focus({ preventScroll: true });
}

function createPanel(panel, onClose) {
  panel.insertAdjacentHTML("beforeend", `<section class="chat-secret-grants" aria-labelledby="chat-secret-grants-title">
    <header class="chat-secret-grants-head">
      <button class="btn mini" type="button" data-chat-secret-grants-back>Back to chat</button>
      <h2 id="chat-secret-grants-title" tabindex="-1">${title}</h2>
      ${panelCloseHtml()}
    </header>
    <div class="chat-secret-grants-scroll"><div data-chat-secret-grants-list></div></div>
    <div data-chat-secret-grants-overlay></div>
  </section>`);
  const root = panel.lastElementChild;
  const heading = root.querySelector("h2");
  root.querySelector("[data-chat-secret-grants-back]").onclick = onClose;
  heading.focus({ preventScroll: true });
  return { root, heading };
}

export function createChatSecretGrants({ context, onOpen, onClose, active, onEdit, agentName }) {
  let view, stopWatching, inventory, recipientKey, scopeKey;
  const inventoryContext = { deviceId: context.deviceId, rpc: context.call,
    secretManagementCache: context.secretManagementCache, accountActive: active };

  function clearInventory() {
    inventory?.dispose();
    inventory = null;
    view?.root.querySelector("[data-chat-secret-grants-list]").replaceChildren();
  }

  function close() {
    stopWatching?.();
    stopWatching = null;
    clearInventory();
    view?.root.remove();
    view = null;
    recipientKey = scopeKey = undefined;
  }

  function showScope(scope, current) {
    const next = JSON.stringify(scope);
    if (next === scopeKey) return;
    scopeKey = next;
    const restoreFocus = view.root.contains(view.root.ownerDocument.activeElement);
    clearInventory();
    if (restoreFocus) view.heading.focus({ preventScroll: true });
    const host = view.root.querySelector("[data-chat-secret-grants-list]");
    if (!scope) {
      host.innerHTML = '<p class="dim">Secrets are unavailable for this chat.</p>';
      return;
    }
    const scroller = host.parentElement;
    scroller.scrollTop = 0;
    inventory = mountSecretInventory(host, {
      context: inventoryContext, scope, current: () => current() && scopeKey === next,
      overlay: view.root.querySelector("[data-chat-secret-grants-overlay]"),
      retain: retainWithScroll(host, scroller), focusFallback: () => view.heading, onEdit, agentName,
    });
  }

  function sync(panel, { recipient, open, canOpen, current }) {
    syncTrigger(panel, canOpen, onOpen);
    if (!open) {
      const restoreFocus = view?.root.contains(panel.ownerDocument.activeElement);
      close();
      if (restoreFocus) restoreHeaderFocus(panel);
      return;
    }
    if (view?.root.parentElement !== panel) {
      close();
      view = createPanel(panel, onClose);
    }
    const key = JSON.stringify(recipient);
    if (key === recipientKey) return;
    recipientKey = key;
    stopWatching?.();
    clearInventory();
    scopeKey = undefined;
    const stands = () => active() && view?.root.isConnected && current() && recipientKey === key;
    stopWatching = watchRecipient(context.deviceId, recipient, stands, scope => showScope(scope, stands));
  }

  return { sync, close };
}
