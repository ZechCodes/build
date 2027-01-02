// The side panel's chrome (#1661): the button that opens it where it floats
// and the list's grouping preference.
// Where the panel sits and which of its
// panes is on screen is the layout controller's business; the entries are the
// inbox view's, and the conversation is the conversation host's.

import { $ } from "../dom.js";
import { go } from "../app.js";
import { inboxListRouteChanged, mountInboxList, setInboxView as showView } from "./inboxView.js";
import { restoreInboxPanel } from "./inboxPanelState.js";
import { prepareStatusGroups } from "./inboxFolds.js";
import { uiAddress, watchUiState } from "./localUiState.js";
import { mountInboxOpener } from "./inboxOpener.js";
import { initConversationHost } from "./conversationHost.js";
import { initLayout, setPanelOpen } from "./layoutController.js";
import { panelEndHtml } from "./hostedChatHead.js";
import { mountLayoutMenu } from "./layoutMenu.js";
import { mountMismatchShade } from "./mismatchShade.js";
import { mountPushPrompt } from "./pushPrompt.js";
import { mountSpaceBar } from "./spaceControls.js";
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

/** Mount once. Re-entrant: a reconnect calls this again and it just repaints. */
export function initInboxRail() {
  if (mounted) {
    inboxRouteChanged();
    return railReady;
  }
  mounted = true;
  document.body.classList.add("panel-loading");
  const layoutReady = initLayout();
  mountLayoutMenu();
  initConversationHost({ showProjects });
  mountMismatchShade();
  mountInboxOpener($("#inbox-open"));
  watchGrouping();
  keepLayoutSlotsFilled();
  wireInboxClose();
  mountSpaceBar($("#inbox-rail"));
  // The optional prompt starts hidden. Leave it there if its settings fail.
  void mountPushPrompt($("#push-prompt")).ready.catch(() => {});
  // Saved choices are optional. Wait for each before painting, even when
  // another read fails, and always mount the list for the next choice.
  railReady = Promise.allSettled([layoutReady, viewRecord.ready, prepareStatusGroups()]).then(async () => {
    await restoreInboxPanel().catch(() => {}); // Even recovery can fail if the chat host throws.
    mountInboxList({ onGrouping: chooseView });
    inboxRouteChanged();
  }).finally(() => {
    void document.body.offsetWidth;
    document.body.classList.remove("panel-loading");
  });
  return railReady;
}

/** Keep the list's standing entry on the route. */
export function inboxRouteChanged() {
  inboxListRouteChanged();
}
