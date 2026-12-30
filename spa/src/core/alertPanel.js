// The alerts pinned above a composer (#425), in an agent's chat, a task's chat
// and a task's page.
//
// It shows one alert at a time and says how many there are, so a long list
// takes no more room than one. It draws from the cached alerts and drafts
// (core/alertStore.js, core/alertDrafts.js); its own state is only which alert
// is shown, whether it is folded, and which unsent answers wait to be seen,
// kept for the page's life.
//
// Its button leads to the message or comment the alert was raised with (#538).
// How to get there is the surface's: `goTo` is its own jump, which says itself
// what went wrong.
//
//   const alerts = createAlertPanelSlot({ deviceId, nameOf, goTo });
//   alerts.show(slot, place);
//   place: { kind: "agent", agentId } | { kind: "task", taskId }

import { mountAlertCard } from "./alertCard.js";
import { alertDraft, alertDrafts, loadAlertDrafts, onAlertDraftsChanged } from "./alertDrafts.js";
import { isAsk, isOpen } from "./alertModel.js";
import { hasSomethingToSay, kindLabel, panelAlerts, panelSummary, standOn, standOnUnsent, stepFrom } from "./alertPanelModel.js";
import { animateFold } from "./alertPanelMotion.js";
import { afterAlertList, alertSnoozes, alertTaskParents, heldAlert, isResolving, keepsAlerts, loadAlerts, onAlertsChanged, openAlertsOn, pendingAlertSources } from "./alertStore.js";
import { alertLandsOn, alertSourceHref } from "./alertSource.js";
import { alertTarget, isInPlace } from "./alertTarget.js";
import { waitingText } from "./alertUnsent.js";
import { landingDone, onAlertWanted, takeWantedAlert, wantedLanding } from "./alertWanted.js";
import { setAttribute, setProps } from "./domPatch.js";
import { ICON_ARROW_UP, ICON_CHEVRON_DOWN, ICON_CHEVRON_LEFT, ICON_CHEVRON_RIGHT } from "./icons.js";

/** How long after landing a panel may still be replaced by the one it was for. */
const REPLACED_WITHIN_MS = 1500;

let panelsMounted = 0;
const remembered = new Map(); // place → { id, index, folded, asked, noticed, waiting }
// The Inbox can replace its rail without leaving a chat, or keep it mounted
// while showing the list. A task page alongside it has its own route lifetime.
const inbox = {};
const visits = new WeakMap(); // surface → { key, seen } until the reader leaves

const placeKey = (deviceId, place) => JSON.stringify([deviceId, place.kind, place.agentId || place.taskId]);

const frameHtml = (cardId) => `<div class="alert-panel-content" data-alert-content>
  <button type="button" class="alert-panel-fold" data-alert-fold aria-controls="${cardId}">
    <span class="alert-panel-pill" data-alert-pill aria-hidden="true">
      <span data-alert-symbol></span><span class="alert-panel-count" data-alert-count></span>
    </span>
    <span class="alert-panel-chevron" aria-hidden="true">${ICON_CHEVRON_DOWN}</span>
  </button>
  <button type="button" class="alert-panel-notice" data-alert-back hidden>
    <span data-alert-notice></span><span class="alert-panel-notice-go">Show</span>
  </button>
  <div id="${cardId}" data-alert-card></div>
  <div class="alert-panel-nav" data-alert-nav>
    <span class="alert-mark" data-alert-mark aria-hidden="true"></span>
    <span class="sr-only" data-alert-title></span>
    <a class="alert-panel-source" data-alert-source hidden></a>
    <button type="button" class="btn mini ghost alert-panel-go" data-alert-go hidden>${ICON_ARROW_UP}</button>
  </div>
</div>
<div class="alert-panel-steps" data-alert-steps>
  <button type="button" data-alert-step="-1" aria-label="Previous alert" aria-describedby="${cardId}-position" title="Previous alert">${ICON_CHEVRON_LEFT}</button>
  <span class="sr-only" id="${cardId}-position" data-alert-position aria-live="polite"></span>
  <button type="button" data-alert-step="1" aria-label="Next alert" aria-describedby="${cardId}-position" title="Next alert">${ICON_CHEVRON_RIGHT}</button>
</div>`;

const GO_NAMES = { agent: "Go to message", task: "Go to comment" };

const raisedHere = ({ source }, place) => source?.kind !== "task" || source.task_id === place.taskId;

function mountAlertPanel(host, { deviceId, place, nameOf, goTo, surface, visible }) {
  const key = placeKey(deviceId, place);
  const view = surface === inbox ? "chat" : "page";
  const memoryKey = surface === inbox ? key : `page:${key}`;
  const cardId = `alert-panel-${++panelsMounted}`;
  let state = remembered.get(memoryKey) || { id: null, index: 0, folded: false };
  let alerts = [];
  let snoozes = new Map();
  const sourcesOf = (alert) => {
    if (!snoozes.has(alert.id)) snoozes.set(alert.id, alertSnoozes(deviceId, alert));
    return snoozes.get(alert.id);
  };
  const isSnoozed = (alert) => sourcesOf(alert).length > 0;
  const isActive = (alert) => isOpen(alert) && !isSnoozed(alert);
  let disposed = false;
  let going = null; // { alertId }, while the surface is on its way there
  let landing = null; // the wish this panel last took up (core/alertWanted.js)
  let landedTimer = null;

  host.classList.add("alert-panel");
  host.setAttribute("role", "region");
  host.setAttribute("aria-label", "Alerts");
  host.hidden = true;
  let motion = null;
  let frame = null; // { parts, card }, only while there is an alert to show

  function standFrame() {
    host.innerHTML = frameHtml(cardId);
    const part = (name) => host.querySelector(`[data-alert-${name}]`);
    const names = ["content", "fold", "pill", "symbol", "count", "nav", "mark", "title", "source", "go", "steps", "position", "back", "notice", "card"];
    const parts = Object.fromEntries(names.map((name) => [name, part(name)]));
    const returnFocus = () => parts.fold.focus({ preventScroll: true });
    const card = mountAlertCard(parts.card, { deviceId, nameOf, returnFocus });
    parts.card.querySelector(".alert-card-actions").prepend(parts.nav);
    return { parts, card };
  }

  /** With nothing to show, no field of the panel's is left beside the composer's. */
  function clearFrame() {
    motion?.cancel();
    motion = null;
    frame?.card.dispose();
    if (frame) host.replaceChildren();
    frame = null;
  }

  const keep = (next) => {
    state = { ...state, ...next };
    remembered.set(memoryKey, state);
  };

  function paintFold(parts, alert) {
    const { ask, count, label, snoozed } = panelSummary(alerts, isSnoozed);
    setProps(parts.symbol, { textContent: ask ? "?" : "!" });
    setProps(parts.count, { textContent: String(count) });
    parts.count.classList.toggle("alert-ask", ask);
    parts.count.classList.toggle("alert-update", !ask);
    parts.pill.classList.toggle("is-snoozed", Boolean(snoozed));
    setAttribute(parts.fold, "aria-expanded", String(!state.folded));
    setAttribute(parts.fold, "aria-label", state.folded ? `Show alerts: ${label}` : `Collapse ${kindLabel(alert).toLowerCase()}`);

    const question = state.folded ? ask : isAsk(alert);
    host.classList.toggle("is-ask", question);
    host.classList.toggle("is-update", !question);
    host.classList.toggle("is-snoozed", state.folded ? Boolean(snoozed) : isSnoozed(alert));
  }

  function paintControls(parts, alert) {
    host.classList.toggle("is-folded", state.folded);
    paintFold(parts, alert);
    setProps(parts.mark, { textContent: isAsk(alert) ? "?" : "!" });
    parts.mark.classList.toggle("alert-ask", isAsk(alert));
    parts.mark.classList.toggle("alert-update", !isAsk(alert));
    setProps(parts.title, { textContent: kindLabel(alert) });
    const elsewhere = !state.folded && !raisedHere(alert, place);
    setProps(parts.source, { hidden: !elsewhere });
    if (elsewhere) {
      setProps(parts.source, { textContent: `On #${alert.source.number}`, title: alert.title || "" });
      if (place.kind === "task") setAttribute(parts.source, "data-alert-destination", view);
      setAttribute(parts.source, "href", alertSourceHref(deviceId, alert));
      setAttribute(parts.source, "data-wants-alert", alert.id);
      setAttribute(parts.source, "data-alert-device", deviceId);
      setAttribute(parts.source, "data-lands-on", alertLandsOn(deviceId, alert));
    }
    paintGo(parts.go, alert);
    setProps(parts.steps, { hidden: state.folded || alerts.length < 2 });
    setProps(parts.position, { textContent: `${state.index + 1} of ${alerts.length}` });
  }

  const targetHere = (alert) => {
    const target = alertTarget(alert);
    return isInPlace(target, place) ? target : null;
  };

  function paintGo(button, alert) {
    const target = state.folded ? null : targetHere(alert);
    setProps(button, { hidden: !target });
    if (!target) return;
    setProps(button, { title: GO_NAMES[target.kind] });
    setAttribute(button, "aria-label", GO_NAMES[target.kind]);
    if (going?.alertId === alert.id) setAttribute(button, "aria-busy", "true");
    else button.removeAttribute("aria-busy");
  }

  /** Only the conversation moves: the card, its place and any answer stay. */
  async function goToSource(alert) {
    if (going?.alertId === alert.id) return;
    const mine = { alertId: alert.id };
    going = mine;
    paint();
    try { await goTo(targetHere(alert)); } finally {
      if (going === mine) going = null;
      paint();
    }
  }

  /** A link that opened this place asked for one of its messages. Not within
   *  the paint that found it, since going there paints the surface too. */
  async function takeLanding() {
    const wanted = wantedLanding(deviceId, place, view);
    if (!wanted || wanted === landing) return;
    landing = wanted;
    await Promise.resolve();
    if (disposed) return;
    await goTo(wanted.target);
    if (!disposed) landedTimer = setTimeout(() => landingDone(deviceId, wanted), REPLACED_WITHIN_MS);
  }

  function takeWanted() {
    // Only the requested surface at the source can take the link.
    const wanted = takeWantedAlert(deviceId, (id, commentId, destination) => {
      if (destination && destination !== view) return false;
      if (destination !== "chat" && commentId && surface.commentId !== commentId) return false;
      return alerts.some((alert) => alert.id === id && raisedHere(alert, place));
    });
    if (wanted) keep({ ...standOn(alerts, { id: wanted }), folded: false, asked: wanted });
  }

  const isWriting = () => hasSomethingToSay(alertDraft(deviceId, state.id)) || Boolean(frame?.card.isInUse());
  /** On an alert they asked for, or have begun to answer. */
  const isBusy = () => state.asked === state.id || isWriting();

  function paintNotice(parts) {
    const waiting = alerts.filter(({ id }) => state.waiting.includes(id));
    setProps(parts.back, { hidden: !waiting.length });
    setProps(parts.notice, { textContent: waitingText(waiting, alertDrafts(deviceId)) });
  }

  /** The notice may go with the press, so keyboard focus moves to the fold button. */
  function showWaiting() {
    const [id] = state.waiting;
    keep({ ...standOn(alerts, { id }), folded: false, asked: null, waiting: state.waiting.slice(1) });
    if (document.activeElement === frame.parts.back) frame.parts.fold.focus();
  }

  function focusFoldIfInside() {
    if (host.contains(document.activeElement)) frame.parts.fold.focus({ preventScroll: true });
  }

  // A press and a new active alert use the same motion.
  function toggleFold() {
    keep({ folded: !state.folded, foldedOnOpen: false });
    const { parts } = frame;
    frame.card.closeMenu();
    if (state.folded) focusFoldIfInside();
    if (motion) {
      paintFold(parts, alerts[state.index]);
      motion.reverse();
      return;
    }
    const show = () => state.folded ? paintFold(parts, alerts[state.index]) : paint();
    motion = animateFold(host, parts, state.folded, show, () => {
      motion = null;
      paint();
    });
    if (!motion) paint();
  }

  function foldAfterSnooze() {
    keep({ folded: true, asked: null });
    frame.card.closeMenu();
    focusFoldIfInside();
  }

  let waitingForSources = null;
  const currentVisit = () => {
    const visit = visits.get(surface);
    return visit?.key === key ? visit : null;
  };

  function sourcesReady() {
    const visit = currentVisit();
    if (visit?.seen.size && !state.folded) return true;
    // Even a conversation with no alerts ends the previous visit.
    if (!visit) visits.delete(surface);
    // A cached alert and the row it inherits its snooze from are separate
    // reads. Don't show an active card between them, even for a new source.
    const reading = pendingAlertSources(deviceId);
    if (!reading) return true;
    if (waitingForSources !== reading) reading.then(paint, paint);
    waitingForSources = reading;
    if (!visit) host.hidden = true;
    return false;
  }

  function openOnce() {
    if (!alerts.some(isOpen) || frame?.card.isInUse()) return;
    if (!alerts.some(isActive)) keep({ folded: true, foldedOnOpen: true, asked: null });
    else if (state.foldedOnOpen) keep({ folded: false, foldedOnOpen: false });
  }

  // Remember even the quiet arrivals and those the reader saw while expanded.
  // A gap in the cache, an edit or a snooze ending cannot make them new again.
  function newArrival() {
    // The cold mirror has no support record yet. Once read, even an empty
    // list is a baseline: the first later push arrived during this visit.
    if (!keepsAlerts(deviceId)) return;
    const visit = currentVisit();
    const seen = visit?.seen ?? new Set();
    if (!visit) visits.set(surface, { key, seen });
    if (!seen.size) openOnce();
    const fresh = alerts.filter((alert) => isOpen(alert) && !seen.has(alert.id));
    for (const { id } of fresh) seen.add(id);
    if (visit && state.folded) return fresh.find((alert) => isActive(alert) && afterAlertList(deviceId, alert));
  }

  function leave() {
    if (currentVisit()) visits.delete(surface);
    motion?.cancel();
    motion = null;
  }

  function readAlerts() {
    const wasActive = isActive(alerts[state.index]);
    const hadActive = alerts.some(isActive);
    snoozes = new Map();
    alerts = keepsAlerts(deviceId) ? panelAlerts({
      open: openAlertsOn(deviceId), parents: alertTaskParents(deviceId), drafts: alertDrafts(deviceId), place, snoozed: isSnoozed,
      held: (id) => heldAlert(deviceId, id), resolving: (id) => isResolving(deviceId, id),
    }) : [];
    // React once to a snooze, so confirmation respects a manual reopen.
    // A focused answer stays put. A saved draft can travel with its alert.
    if (wasActive ? frame.card.isInUse() : hadActive || isWriting()) return;
    const current = alerts.find(({ id }) => id === state.id);
    if (!current || !isSnoozed(current)) return;
    const active = alerts.find(isActive);
    if (active) keep({ ...standOn(alerts, active), asked: null });
    else if (wasActive) foldAfterSnooze();
  }

  function paint() {
    if (disposed) return;
    if (!visible()) return leave();
    if (!sourcesReady()) return;
    const folded = state.folded;
    readAlerts();
    const arrival = newArrival();
    takeWanted();
    void takeLanding();
    if (arrival && state.folded) {
      keep({ ...standOn(alerts, arrival), asked: null });
      if (frame) return toggleFold();
      keep({ folded: false, foldedOnOpen: false });
    }
    paintFrame(folded);
  }

  function paintFrame(folded) {
    const previous = state.id;
    if (alerts.length) keep(standOnUnsent(alerts, state, { drafts: alertDrafts(deviceId), busy: isBusy() }));
    setProps(host, { hidden: !alerts.length });
    const alert = alerts[state.index];
    if (!alert) return clearFrame();
    frame ??= standFrame();
    // Sending can remove the focused field or disable Send on the next card.
    if (previous !== state.id) focusFoldIfInside();
    if (motion) {
      if (state.folded !== folded) motion.reverse();
      paintFold(frame.parts, alert);
      return;
    }
    paintControls(frame.parts, alert);
    paintNotice(frame.parts);
    setProps(frame.parts.card, { hidden: state.folded });
    if (!state.folded) frame.card.show(alert, sourcesOf(alert));
  }

  function onClick(event) {
    if (event.target.closest("[data-alert-go]")) return void goToSource(alerts[state.index]);
    const step = event.target.closest("[data-alert-step]");
    if (step) keep({ ...stepFrom(alerts, state, Number(step.dataset.alertStep)), asked: null });
    else if (event.target.closest("[data-alert-back]")) showWaiting();
    else if (event.target.closest("[data-alert-fold]")) return toggleFold();
    else return;
    paint();
  }

  function onMouseDown(event) {
    if (event.target.closest("[data-alert-fold], [data-alert-step], .alert-panel-notice")) event.preventDefault();
  }

  host.addEventListener("click", onClick);
  host.addEventListener("mousedown", onMouseDown);
  const mine = (changed) => { if (changed === deviceId) paint(); };
  const stops = [onAlertsChanged(mine), onAlertDraftsChanged(mine), onAlertWanted(mine)];
  paint();
  void Promise.all([loadAlerts([deviceId]), loadAlertDrafts([deviceId])]).then(paint);

  return {
    /** The names agents go by may have changed. */
    refresh: paint,
    dispose() {
      disposed = true;
      host.removeEventListener("click", onClick);
      host.removeEventListener("mousedown", onMouseDown);
      clearTimeout(landedTimer);
      stops.forEach((stop) => stop());
      clearFrame();
      host.hidden = true;
    },
  };
}

/**
 * The panel of one surface. `show(slot, place)` stands it in `slot` for that
 * place, and only refreshes it while neither has changed, so a surface can say
 * it on every paint. `nameOf(agentId)` names an agent as the surface does.
 * `goTo(target)` goes to a message or comment of this place
 * (core/alertTarget.js), and settles once it is there or cannot be.
 */
export function createAlertPanelSlot({ deviceId, nameOf = () => null, goTo = async () => {}, surface = inbox, visible = () => true }) {
  let shown = null; // { slot, key, panel }

  function dispose() {
    shown?.panel.dispose();
    shown = null;
  }

  return {
    show(slot, place) {
      if (!slot || !place) return dispose();
      const key = placeKey(deviceId, place);
      if (shown?.slot === slot && shown.key === key) return shown.panel.refresh();
      dispose();
      shown = { slot, key, panel: mountAlertPanel(slot, { deviceId, place, nameOf, goTo, surface, visible }) };
    },
    visibilityChanged: () => shown?.panel.refresh(),
    dispose,
  };
}
