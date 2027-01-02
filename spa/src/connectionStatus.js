// The connection icon, at the foot of the conversation rail.
//
// One small ring says the whole of what used to be a stack of toasts in the
// corner: green with the number of machines connected, yellow while one of them
// is being reconnected to — radiating while an attempt is in flight, counting
// down while it waits for the next. It replaces those toasts outright, and says
// one thing they did not: it shows from the FIRST attempt, where they stayed
// quiet until an attempt had already failed. A reconnect is not an error to be
// apologised for after the fact; it is a state the machine is in, and a state
// belongs in a corner of the page rather than over the reader's work.
//
// The toasts that remain elsewhere are the ones a reader has to act on — a
// machine that cannot be reached at all, a refusal with a reason. Those say
// what to do about something; this says what is happening.
//
// Connection details come from core/connectionStatusModel.js; cache sync adds
// rotation to the dashed ring while post-connect work runs. The parts are
// built once and only their classes and text change, so every move
// between states is a CSS transition rather than a redraw (spa/src/styles.css).

import { anyBridgeUpdateNotifies, onBridgeUpdatesChanged } from "./core/bridgeUpdates.js";
import { App } from "./app.js";
import { chooseDeviceTransport, connectDevice } from "./connection.js";
import { subscribeConnectionSync } from "./core/cacheSync.js";
import { mountBuildChannel } from "./core/buildChannel.js";
import { connectionRowHtml } from "./core/connectionMenuRows.js";
import { nothingAnswersMark } from "./core/text.js";
import { keepAccountUsageFresh, watchAccountUsage } from "./core/accountUsage.js";
import { usageMenuHtml } from "./core/usageReadings.js";
import { appSettingsRoute } from "./core/appSettingsRoute.js";
import { deviceOverviewRoute } from "./core/deviceDashboardRoute.js";
import { onDeviceMethodSupportChanged, readDeviceMethodSupport } from "./core/deviceMethodSupport.js";
import { onDeviceMetricsChanged, readDeviceMetrics } from "./core/deviceMetrics.js";
import { keepDeviceMetricsFresh } from "./core/deviceMetricsRefresh.js";
import { retainMarkup } from "./core/retainedMarkup.js";
import { goFromInbox } from "./core/inboxShell.js";
import { onUsageLimitsChanged, readCachedUsageLimits, untilAnyTextChanges } from "./core/usageLimits.js";
import { onDevicesChanged, readCachedDevices } from "./devices.js";
import { connectionsNow, onConnectionsChanged } from "./core/deviceConnections.js";
import { openedContext } from "./core/deviceContexts.js";
import { CONNECTED } from "./core/connectionStatusModel.js";
import { cachedTerminalTransport } from "./core/httpConnections.js";
import { uiAddress, watchUiState } from "./core/localUiState.js";

/** How often the countdown is redrawn while a machine waits for its next try. */
const TICK_MS = 1000;

const STATE_CLASSES = ["is-connected", "is-attempting", "is-waiting"];

let stopWatching = [];
let limitTimer = null;
let nothingAnswers = false;
let paintRows = null;
/** Ends what runs only while the menu is open; null while it is shut. */
let stopReadings = null;
let countdownTimer = null;
let menuRecord = null;
let restoreMenuFocus = false;
/** What was last written, so a tick that says nothing writes nothing — a
 *  rewrite mid-transition would cut the transition short. */
let painted = "";
/** The state the ring is showing, which is where its next change animates
 *  FROM, and what a screen reader has already been told. */
let shownState = "";
let syncActive = false;

function terminalFallback(id) {
  const session = openedContext(id)?.session;
  if (session?.transport !== "http") return false;
  const mode = session.transportSelectionKey && cachedTerminalTransport(id, session.transportSelectionKey);
  return (mode ?? session.terminalTransport) === "webrtc";
}

export function markNothingAnswers(on) {
  nothingAnswers = Boolean(on);
  if (stopWatching.length) paint();
}

/** The ring's parts, made once and then kept: the button the ring is drawn on,
 *  the radiating circles that run while an attempt is in flight, the one place
 *  a number is written, and the menu behind the press. Everything inside the
 *  button is hidden from a screen reader — the button's own label says all of
 *  it in words, and the menu says it machine by machine. */
function partsOf(host) {
  let button = host.querySelector(".connection-status");
  if (!button) {
    host.innerHTML = `<button type="button" class="connection-status" id="connection-status-button" data-state="" data-from=""
        aria-controls="connection-device-menu" aria-expanded="false"
      ><span class="connection-radiate" aria-hidden="true"></span><span class="connection-centre" aria-hidden="true"></span></button>
      <div class="connection-menu" id="connection-device-menu" role="group" aria-label="Devices and settings" hidden>
        <div data-account-usage></div>
        <div data-connection-rows></div>
        <button type="button" class="connection-app-settings" data-app-settings>App settings <span aria-hidden="true">›</span></button>
      </div>`;
    button = host.querySelector(".connection-status");
    paintRows = retainMarkup(host.querySelector("[data-connection-rows]"));
    const usage = retainMarkup(host.querySelector("[data-account-usage]"));
    stopWatching.push(watchAccountUsage(record => {
      const focused = document.activeElement;
      if (!usage(usageMenuHtml(record))) return;
      positionOpenMenu();
      if (focused && !focused.isConnected) button.focus({ preventScroll: true });
    }));
    mountBuildChannel(button);
    wirePress(host, button);
  }
  return {
    button,
    centre: host.querySelector(".connection-centre"),
    menu: host.querySelector(".connection-menu"),
  };
}

function paintMenu(menu, status) {
  const notice = nothingAnswers && status.connectedCount === 0
    ? `<div class="connection-device-detail connection-account-offline">${nothingAnswersMark}</div>` : "";
  const rows = status.rows.map((row) =>
    connectionRowHtml(row, row.status === CONNECTED && terminalFallback(row.id))).join("");
  const html = notice + (rows || '<div class="connection-device-detail connection-no-devices">No paired devices</div>');
  const focused = menu.contains(document.activeElement) ? document.activeElement : null;
  const scrollTop = menu.scrollTop;
  if (!paintRows(html) || menu.hidden) return;
  positionOpenMenu();
  menu.scrollTop = scrollTop;
  // The device the reader was on has gone, and its row with it.
  if (focused && !focused.isConnected) menu.previousElementSibling.focus({ preventScroll: true });
}

/** While the menu is open its readings are asked for again, and their ages
 *  move. Nothing is asked for while it is shut. */
function keepReadings(open) {
  if (open === Boolean(stopReadings)) return;
  if (!open) {
    stopReadings();
    stopReadings = null;
    return;
  }
  const stopUsage = keepAccountUsageFresh();
  const stopAsking = keepDeviceMetricsFresh(() => App.devices.map((device) => device.id));
  const ages = setInterval(paint, TICK_MS);
  stopReadings = () => {
    stopUsage();
    stopAsking();
    clearInterval(ages);
  };
}

// ─── The press ───────────────────────────────────────────────────────────────

/** Keep the menu beside the ring and clear of the viewport edges. The menu
 *  scrolls when the device list is taller than the space on either side. */
function positionOpenMenu() {
  const host = document.getElementById("connection-status");
  const menu = host?.querySelector(".connection-menu:not([hidden])");
  if (!menu) return;
  const anchor = host.querySelector(".connection-status").getBoundingClientRect();
  const { clientWidth, clientHeight } = document.documentElement;
  const visual = host.closest("#phone-bottom-bar") ? window.visualViewport : null;
  const top = visual?.offsetTop ?? 0;
  const bottom = visual ? top + visual.height : clientHeight;
  const edge = 8;
  const above = anchor.top - top - 2 * edge;
  const below = bottom - anchor.bottom - 2 * edge;
  const opensBelow = menu.scrollHeight + 2 > above && below > above;
  menu.style.maxHeight = `${Math.max(0, opensBelow ? below : above)}px`;

  const { width, height } = menu.getBoundingClientRect();
  menu.style.left = `${Math.max(edge, Math.min(anchor.right - width, clientWidth - width - edge))}px`;
  menu.style.top = `${opensBelow ? anchor.bottom + edge : anchor.top - height - edge}px`;
}

/** Whether the menu is showing. Read off the button rather than held beside
 *  it: the button is what a screen reader is told, and two places to ask would
 *  be two answers to keep in step. */
const menuIsOpen = (button) => button.getAttribute("aria-expanded") === "true";

function setMenuOpen(host, open, { restoreFocus = false } = {}) {
  if (menuRecord) {
    restoreMenuFocus = restoreFocus;
    return menuRecord.write({ open });
  }
  paintMenuOpen(host, open, restoreFocus);
  return Promise.resolve();
}

function followMenuViewport(method) {
  window[method]("resize", positionOpenMenu);
  window.visualViewport?.[method]("resize", positionOpenMenu);
  window.visualViewport?.[method]("scroll", positionOpenMenu);
}

function paintMenuOpen(host, open, restoreFocus = false) {
  // Asked of the DOM as it stands rather than built: shutting a menu is also
  // what teardown does, and teardown must not stand an icon back up to do it.
  const button = host.querySelector(".connection-status");
  const menu = host.querySelector(".connection-menu");
  if (button) button.setAttribute("aria-expanded", open ? "true" : "false");
  if (menu) menu.hidden = !open;
  host.classList.toggle("is-open", open);
  keepReadings(open);
  if (open) {
    positionOpenMenu();
    followMenuViewport("addEventListener");
    host.ownerDocument.addEventListener("keydown", onMenuKey, true);
    host.ownerDocument.addEventListener("pointerdown", onOutsidePress, true);
    host.ownerDocument.addEventListener("focusin", onOutsidePress, true);
    return;
  }
  followMenuViewport("removeEventListener");
  host.ownerDocument.removeEventListener("keydown", onMenuKey, true);
  host.ownerDocument.removeEventListener("pointerdown", onOutsidePress, true);
  host.ownerDocument.removeEventListener("focusin", onOutsidePress, true);
  // Only where the reader shut it themselves: an outside press has already put
  // the focus where they meant it to go.
  if (restoreFocus) button?.focus();
}

function onMenuKey(event) {
  if (event.key !== "Escape") return;
  const host = document.getElementById("connection-status");
  if (!host) return;
  event.preventDefault();
  event.stopPropagation();
  setMenuOpen(host, false, { restoreFocus: true });
}

function onOutsidePress(event) {
  const host = document.getElementById("connection-status");
  if (!host || host.contains(event.target)) return;
  setMenuOpen(host, false);
}

const MENU_ITEMS = "[data-device-overview], [data-settings-device], [data-pin-action], [data-app-settings]";

function routeOfItem({ dataset }) {
  if (dataset.deviceOverview) return deviceOverviewRoute(dataset.deviceOverview);
  return dataset.settingsDevice ? { name: "device", id: dataset.settingsDevice } : appSettingsRoute(dataset.appSettings);
}

/** A press that asks for the link itself, in a tab or window of its own. */
const opensElsewhere = (event) => event.ctrlKey || event.metaKey || event.shiftKey || event.altKey;

const navigationKeys = new Set(["ArrowDown", "ArrowUp", "Home", "End"]);

function nextItemIndex(key, index, length) {
  if (key === "Home") return 0;
  if (key === "End" || (key === "ArrowUp" && index < 0)) return length - 1;
  return (index + (key === "ArrowUp" ? -1 : 1) + length) % length;
}

async function moveMenuFocus(event, host, button) {
  if (!navigationKeys.has(event.key)) return;
  event.preventDefault();
  if (!menuIsOpen(button)) await setMenuOpen(host, true);
  if (!menuIsOpen(button)) return;
  const items = [...host.querySelectorAll(MENU_ITEMS)];
  const index = items.indexOf(document.activeElement);
  items[nextItemIndex(event.key, index, items.length)]?.focus();
}

async function recoverPin(button) {
  const deviceId = button.closest("[data-device]").dataset.device;
  const automatic = button.dataset.pinAction === "automatic";
  const status = button.closest(".connection-pin-problem").querySelector("[role=status]");
  button.disabled = true;
  status.textContent = "";
  try {
    if (automatic) await chooseDeviceTransport(deviceId, { option: { id: "automatic" } });
    else await connectDevice(deviceId, { reason: "connection-menu-retry" });
  } catch {
    // A failed dial already reports through the connection owner. If the
    // choice itself failed to save, the old pin and its controls remain.
    if (automatic && status.isConnected) status.textContent = "Couldn’t save Automatic. Try again.";
  } finally {
    button.disabled = false;
  }
}

function wirePress(host, button) {
  button.onclick = () => setMenuOpen(host, !menuIsOpen(button), { restoreFocus: true });
  host.onkeydown = (event) => { void moveMenuFocus(event, host, button); };
  host.querySelector(".connection-menu").onclick = (event) => {
    const pressed = event.target.closest(MENU_ITEMS)
      ?? event.target.closest(".connection-reading-values")?.closest(".mi").querySelector("[data-device-overview]");
    if (!pressed || opensElsewhere(event)) return;
    event.preventDefault();
    if (pressed.dataset.pinAction) {
      void recoverPin(pressed);
      return;
    }
    button.focus({ preventScroll: true });
    void setMenuOpen(host, false);
    goFromInbox(routeOfItem(pressed));
  };
}

/** Tell a screen reader what the ring now says — once per state, never once
 *  per second of a countdown. */
function announce(status) {
  const live = document.getElementById("connection-announcement");
  if (!live) return;
  live.textContent = status.visible ? status.label : "";
}

function paint() {
  const host = document.getElementById("connection-status");
  if (!host) return;
  const status = connectionsNow();
  const { button, centre, menu } = partsOf(host);
  paintMenu(menu, status);
  paintRing(host, button, centre, status);
  keepTime(status.ticking);
}

/** A bridge update waiting on any device, marked on the button that leads to
 *  it. A mark beside the ring, never a state of it: the ring keeps its colour,
 *  its number and what it announces. */
function paintUpdateMark(button, waiting) {
  const mark = button.querySelector(":scope > .bridge-update-dot");
  if (Boolean(mark) === waiting) return;
  if (mark) mark.remove();
  else button.insertAdjacentHTML("beforeend", '<span class="bridge-update-dot" aria-hidden="true"></span>');
}

function paintRing(host, button, centre, status) {
  const updateWaits = anyBridgeUpdateNotifies(App.devices);
  const label = `${status.label}${updateWaits ? "; bridge update available" : ""}`;
  const signature = `${status.visible}|${status.state}|${status.centre}|${label}`;
  if (signature === painted) return;
  painted = signature;
  if (status.state !== shownState) {
    // Where the change is coming from, for the stylesheet to animate out of.
    button.dataset.from = shownState;
    shownState = status.state;
    announce(status);
  }
  button.dataset.state = status.state;
  button.classList.remove(...STATE_CLASSES);
  button.classList.add(`is-${status.state}`);
  paintSync(button);
  host.hidden = false; // App settings is in its menu, whatever the account holds
  paintUpdateMark(button, updateWaits);
  button.setAttribute("aria-label", label);
  button.setAttribute("title", label);
  centre.textContent = status.centre;
}

/** The countdown's own clock. Only a wait has one: a ring that is not counting
 *  anything has nothing to redraw, and the supervisor speaks for every other
 *  move the ring makes. */
function keepTime(ticking) {
  if (ticking && countdownTimer == null) countdownTimer = setInterval(paint, TICK_MS);
  if (!ticking && countdownTimer != null) {
    clearInterval(countdownTimer);
    countdownTimer = null;
  }
}

function paintSync(button) {
  button?.classList.toggle("connection-status--syncing", syncActive && shownState === "connected");
}

function paintUsageLimits() {
  clearTimeout(limitTimer);
  const wait = untilAnyTextChanges(App.devices.map((device) => device.id));
  limitTimer = wait === null ? null : setTimeout(paintUsageLimits, wait);
  paint();
}

function takeUpDevices() {
  for (const { id } of App.devices) {
    void readCachedUsageLimits(id);
    void readDeviceMetrics(id);
    void readDeviceMethodSupport(id);
  }
  paintUsageLimits();
}

export function mountConnectionStatus() {
  unmountConnectionStatus();
  stopWatching = [
    onConnectionsChanged(paint),
    onBridgeUpdatesChanged(paint),
    onDevicesChanged(takeUpDevices),
    onUsageLimitsChanged(paintUsageLimits),
    onDeviceMetricsChanged(paint),
    onDeviceMethodSupportChanged(paint),
    subscribeConnectionSync((active) => {
      syncActive = active;
      paintSync(document.querySelector("#connection-status .connection-status"));
    }),
  ];
  void readCachedDevices();
  takeUpDevices();
  menuRecord = watchUiState(uiAddress({ view: "connection", kind: "menu" }), (saved) => {
    const host = document.getElementById("connection-status");
    if (host) paintMenuOpen(host, Boolean(saved?.open), restoreMenuFocus);
    restoreMenuFocus = false;
  });
  return unmountConnectionStatus;
}

export function unmountConnectionStatus() {
  menuRecord?.dispose();
  menuRecord = null;
  for (const stop of stopWatching) stop();
  stopWatching = [];
  clearTimeout(limitTimer);
  limitTimer = null;
  nothingAnswers = false;
  restoreMenuFocus = false;
  keepTime(false);
  painted = "";
  shownState = "";
  syncActive = false;
  const host = document.getElementById("connection-status");
  if (host) {
    paintMenuOpen(host, false);
    host.hidden = true;
    host.innerHTML = "";
    host.onkeydown = null;
    host.classList.remove("is-open");
  }
  const live = document.getElementById("connection-announcement");
  if (live) live.textContent = "";
}
