import { panelCloseHtml } from "./hostedChatHead.js";
import { readCachedMany, subscribeCache } from "./localCache.js";
import { isProvisionalKey } from "./optimistic.js";
import { retainMarkup } from "./retainedMarkup.js";
import { inventoryCacheUnavailable, mountSecretInventory } from "./secretInventoryPanel.js";

const title = "Secrets this agent can use";
const menuOpenerSelector = ".rail-head .rail-surface-menu .caret";
const unavailable = '<p class="dim">Secrets are unavailable for this chat.</p>';
const FIRST_PAINT_WAIT_MS = 400;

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
    if (recipient === null) publish(null);
    return () => {};
  }
  const addresses = membershipAddresses(deviceId, recipient);
  let sequence = 0;
  const read = async () => {
    const request = ++sequence;
    const records = await readCachedMany(addresses);
    if (request !== sequence || !current()) return;
    const storageFailed = records.every(record => !record) && inventoryCacheUnavailable();
    publish(inventoryScope(recipient, records), storageFailed);
  };
  const refresh = () => void read().catch(() => {});
  const stops = addresses.map(address => subscribeCache(address, refresh));
  refresh();
  return () => {
    sequence += 1;
    stops.forEach(stop => stop());
  };
}

/** Back from the panel lands on the … that opened it (core/agentRail.js),
 *  or on the head itself where the menu has gone. */
function restoreHeaderFocus(panel) {
  const target = panel.querySelector(menuOpenerSelector) || panel.querySelector(".rail-who");
  if (!target) return;
  if (target.matches(".rail-who")) target.tabIndex = -1;
  target.focus({ preventScroll: true });
}

/** On the panel while it shows the grants, which hides the chat behind them. */
const SHOWN_CLASS = "shows-secret-grants";

function createPanel(panel, onClose) {
  const root = panel.ownerDocument.createElement("section");
  root.className = "chat-secret-grants";
  root.setAttribute("aria-labelledby", "chat-secret-grants-title");
  root.innerHTML = `<header class="chat-secret-grants-head">
      <button class="btn mini" type="button" data-chat-secret-grants-back>Back to chat</button>
      <h2 id="chat-secret-grants-title" tabindex="-1">${title}</h2>
      ${panelCloseHtml()}
    </header>
    <div class="chat-secret-grants-scroll"><div data-chat-secret-grants-list></div></div>
    <div data-chat-secret-grants-overlay></div>`;
  const heading = root.querySelector("h2");
  root.querySelector("[data-chat-secret-grants-back]").onclick = onClose;
  let shown = false;
  let fallback;
  function show() {
    if (shown) return;
    clearTimeout(fallback);
    shown = true;
    panel.append(root);
    panel.classList.add(SHOWN_CLASS);
    heading.focus({ preventScroll: true });
  }
  return {
    root, heading, show,
    get shown() { return shown; },
    standsIn: host => host === panel && (!shown || root.parentElement === panel),
    waitForPaint(current) {
      if (shown) return;
      // Keep the way back available even when IndexedDB never answers.
      fallback = setTimeout(() => { if (current()) show(); }, FIRST_PAINT_WAIT_MS);
    },
    dispose() {
      clearTimeout(fallback);
      root.remove();
      panel.classList.remove(SHOWN_CLASS);
    },
  };
}

export function createChatSecretGrants({ context, onClose, active, onEdit, agentName }) {
  let view, stopWatching, inventory, recipientKey, scopeKey;
  let showImmediately = context.showGrantsImmediately;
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
    view?.dispose();
    view = null;
    recipientKey = scopeKey = undefined;
  }

  function showScope(scope, current, storageFailed) {
    // A failed membership read has no new scope to replace this inventory.
    if (storageFailed && inventory) return;
    const next = JSON.stringify(scope);
    if (next === scopeKey) return;
    scopeKey = next;
    const restoreFocus = view.root.contains(view.root.ownerDocument.activeElement);
    clearInventory();
    if (restoreFocus) view.heading.focus({ preventScroll: true });
    const host = view.root.querySelector("[data-chat-secret-grants-list]");
    const { show } = view;
    if (!scope) {
      host.innerHTML = unavailable;
      show();
      return;
    }
    const scroller = host.parentElement;
    scroller.scrollTop = 0;
    const retain = retainWithScroll(host, scroller);
    inventory = mountSecretInventory(host, {
      context: inventoryContext, scope, current: () => current() && scopeKey === next,
      overlay: view.root.querySelector("[data-chat-secret-grants-overlay]"),
      retain(markup) {
        retain(markup);
        // The first local inventory paint and the overlay become visible together.
        show();
      },
      onCacheUnavailable() {
        retain(unavailable);
        show();
      },
      focusFallback: () => view.heading, onEdit, agentName,
    });
  }

  function standView(panel, current) {
    if (view?.standsIn(panel)) return;
    const keepShown = showImmediately || view?.shown;
    close();
    view = createPanel(panel, onClose);
    showImmediately = false;
    if (keepShown) view.show();
    view.waitForPaint(() => active() && panel.isConnected && current());
  }

  function sync(panel, { recipient, open, current }) {
    if (!open) {
      const restoreFocus = panel && view?.root.contains(panel.ownerDocument.activeElement);
      showImmediately = false;
      close();
      if (restoreFocus) restoreHeaderFocus(panel);
      return;
    }
    standView(panel, current);
    const key = JSON.stringify(recipient) ?? null;
    if (key === recipientKey) return;
    recipientKey = key;
    stopWatching?.();
    clearInventory();
    scopeKey = undefined;
    const opening = view;
    const stands = () => active() && view === opening && opening.standsIn(panel)
      && panel.isConnected && current() && recipientKey === key;
    stopWatching = watchRecipient(context.deviceId, recipient, stands,
      (scope, storageFailed) => showScope(scope, stands, storageFailed));
  }

  return { sync, close };
}
