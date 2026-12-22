// The side panel's chrome (#1661): the button that opens it where it floats,
// the list's grouping preference, the account entry at its foot and
// the page's way to its own agents. Where the panel sits and which of its
// panes is on screen is the layout controller's business; the entries are the
// inbox view's, and the conversation is the conversation host's.

import { $ } from "../dom.js";
import { App, go } from "../app.js";
import { inboxListRouteChanged, mountInboxList, setInboxView as showView } from "./inboxView.js";
import { uiAddress, watchUiState } from "./localUiState.js";
import { subscribeInboxAttentionCount } from "./inboxAttention.js";
import { ICON_CHAT_OVERVIEW, ICON_SETTINGS } from "./icons.js";
import { anyBridgeUpdateNotifies, onBridgeUpdatesChanged } from "./bridgeUpdates.js";
import { initConversationHost } from "./conversationHost.js";
import { initLayout, layoutFloats, layoutState, setPanelOpen, subscribeLayout, togglePanel } from "./layoutController.js";
import { panelEndHtml } from "./hostedChatHead.js";
import { mountLayoutMenu } from "./layoutMenu.js";
import { mountPushPrompt } from "./pushPrompt.js";
import { openChatRoute, shellPartsForRoute } from "./shell.js";
import "../styles/shell.css";
import "../styles/layout.css";

const VIEW_ADDRESS = uiAddress({ view: "inbox", kind: "filter", sub: "face" });
let viewRecord = null;
let railReady = Promise.resolve();
let mounted = false;

/** Navigating from the panel while it floats over the page puts it away, so
 *  the destination is not hidden behind it. Docked, it stays put. */
export function goFromInbox(route) {
  const navigation = go(route);
  const closeAfterNavigation = (accepted) => {
    if (accepted) setPanelOpen(false);
    return accepted;
  };
  return navigation instanceof Promise ? navigation.then(closeAfterNavigation) : closeAfterNavigation(navigation);
}

function attentionWords(count) {
  if (!count) return "";
  return `, ${count} unread notification${count === "1" ? "" : "s"}`;
}

/** The opener says what a press does now, and how much is waiting behind it. */
function syncOpener() {
  const open = $("#inbox-open");
  if (!open) return;
  const label = `${layoutState().open ? "Close" : "Open"} the inbox${attentionWords(open.dataset.attentionCount)}`;
  open.hidden = !layoutFloats();
  open.setAttribute("aria-label", label);
  open.title = label;
}

function paintAttentionCount(count) {
  const open = $("#inbox-open");
  if (!open) return;
  const hasAttention = count > 0;
  open.dataset.attentionCount = hasAttention ? String(count) : "";
  open.classList.toggle("has-attention", hasAttention);
  open.querySelector(".inbox-open-count").textContent = count > 99 ? "99+" : String(count || "");
  syncOpener();
}

function chooseView(view) {
  if (viewRecord) void viewRecord.write({ view });
  else showView(view);
}

function showProjects() {
  if ($("#inbox-list")?.dataset.view === "projects") return;
  showView("projects");
  chooseView("projects");
}

function watchGrouping() {
  showView("inbox");
  viewRecord = watchUiState(VIEW_ADDRESS, (saved) => showView(saved?.view === "projects" ? "projects" : "inbox"));
}

export function paintBridgeUpdateMark() {
  if (typeof document === "undefined") return;
  const account = $("#nav-account");
  if (!account) return;
  const available = anyBridgeUpdateNotifies(App.devices);
  account.classList.toggle("has-bridge-update", available);
  account.setAttribute("aria-label", available ? "Settings; bridge update available" : "Settings");
  account.querySelector(".bridge-update-dot")?.remove();
  if (available) account.insertAdjacentHTML("beforeend", '<span class="bridge-update-dot" aria-hidden="true"></span>');
}

onBridgeUpdatesChanged(paintBridgeUpdateMark);

/** The shared header can be mounted again after tearing down the list. */
function keepLayoutSlotsFilled() {
  const head = $("#inbox-header");
  const fill = () => {
    const slot = head.querySelector("[data-inbox-layout-slot]");
    if (slot && !slot.firstElementChild) slot.innerHTML = panelEndHtml("Close Inbox");
  };
  fill();
  new MutationObserver(fill).observe(head, { childList: true, subtree: true });
}

/** On a phone the Inbox covers its opener, so its own header closes it. */
function wireInboxClose() {
  $("#inbox-header").addEventListener("click", (event) => {
    if (event.target.closest("[data-panel-close]")) setPanelOpen(false, { restoreFocus: true });
  });
}

/* The page's own agents: everyone working where the page stands, opened in the
   conversation pane. The page keeps the control because the old strip of
   bubbles beside it is gone, and a page with no conversation of its own (the
   inbox, settings) has no agents to show. */
const pageAgentsRoute = () => ({ ...App.route, agent: undefined, agentView: "overview", newAgent: undefined });

function wireAgentsButton() {
  const agents = $("#agents-open");
  if (!agents) return;
  agents.innerHTML = `${ICON_CHAT_OVERVIEW}<span>Agents</span>`;
  agents.title = "Agents working here";
  agents.onclick = () => openChatRoute(pageAgentsRoute());
}

function wireOpener() {
  subscribeInboxAttentionCount(paintAttentionCount);
  subscribeLayout(syncOpener);
  $("#inbox-open").onclick = () => togglePanel();
  syncOpener();
}

/** Mount once. Re-entrant: a reconnect calls this again and it just repaints. */
export function initInboxRail() {
  if (mounted) {
    inboxRouteChanged();
    return railReady;
  }
  mounted = true;
  const account = $("#nav-account");
  if (account) account.innerHTML = ICON_SETTINGS;
  paintBridgeUpdateMark();
  const layoutReady = initLayout();
  mountLayoutMenu();
  initConversationHost({ showProjects });
  wireOpener();
  wireAgentsButton();
  watchGrouping();
  mountInboxList({ onGrouping: chooseView });
  keepLayoutSlotsFilled();
  wireInboxClose();
  mountPushPrompt($("#push-prompt"));
  inboxRouteChanged();
  railReady = Promise.all([layoutReady, viewRecord.ready]);
  return railReady;
}

/** Keep the chrome tracking the route: the account entry at the panel's foot,
 *  the page's agents button, and the entry the route stands on in the list. */
export function inboxRouteChanged() {
  $("#nav-account")?.classList.toggle("active", App.route.name === "account");
  $("#agents-open")?.toggleAttribute("hidden", !shellPartsForRoute(App.route));
  inboxListRouteChanged();
}
