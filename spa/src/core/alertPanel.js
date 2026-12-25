// The alerts pinned above a composer (#425), in an agent's chat, a task's chat
// and a task's page.
//
// It shows one alert at a time and says how many there are, so a long list
// takes no more room than one. It draws from the cached alerts and drafts
// (core/alertStore.js, core/alertDrafts.js); its own state is only which alert
// is shown, whether it is folded, and which unsent answers wait to be seen,
// kept for the page's life.
//
//   const alerts = createAlertPanelSlot({ deviceId, nameOf });
//   alerts.show(slot, place);
//   place: { kind: "agent", agentId } | { kind: "task", taskId }

import { mountAlertCard } from "./alertCard.js";
import { alertDraft, alertDrafts, loadAlertDrafts, onAlertDraftsChanged } from "./alertDrafts.js";
import { isAsk } from "./alertModel.js";
import { hasSomethingToSay, holderLabel, kindLabel, panelAlerts, panelSummary, standOn, standOnUnsent, stepFrom } from "./alertPanelModel.js";
import { heldAlert, isResolving, keepsAlerts, loadAlerts, onAlertsChanged, openAlertsOn } from "./alertStore.js";
import { alertSourceHref } from "./alertSource.js";
import { waitingText } from "./alertUnsent.js";
import { onAlertWanted, takeWantedAlert } from "./alertWanted.js";
import { setAttribute, setProps } from "./domPatch.js";
import { ICON_CHEVRON_DOWN, ICON_CHEVRON_LEFT, ICON_CHEVRON_RIGHT } from "./icons.js";

let panelsMounted = 0;
const remembered = new Map(); // place → { id, index, folded, asked, noticed, waiting }

const placeKey = (deviceId, place) => JSON.stringify([deviceId, place.kind, place.agentId || place.taskId]);

const frameHtml = (cardId) => `<div class="alert-panel-head">
    <button type="button" class="alert-panel-fold" data-alert-fold aria-controls="${cardId}">
      <span class="alert-mark" data-alert-mark aria-hidden="true"></span>
      <span class="alert-panel-title" data-alert-title></span>
      <span class="alert-panel-chevron" aria-hidden="true">${ICON_CHEVRON_DOWN}</span>
    </button>
    <a class="alert-panel-source" data-alert-source hidden></a>
    <div class="alert-panel-steps" data-alert-steps>
      <button type="button" class="btn mini ghost" data-alert-step="-1" aria-label="Previous alert" title="Previous alert">${ICON_CHEVRON_LEFT}</button>
      <span class="alert-panel-position" data-alert-position aria-live="polite"></span>
      <button type="button" class="btn mini ghost" data-alert-step="1" aria-label="Next alert" title="Next alert">${ICON_CHEVRON_RIGHT}</button>
    </div>
  </div>
  <button type="button" class="alert-panel-notice" data-alert-back hidden>
    <span data-alert-notice></span><span class="alert-panel-notice-go">Show</span>
  </button>
  <div id="${cardId}" data-alert-card></div>`;

const raisedHere = ({ source }, place) => (place.kind === "task" || source?.kind !== "task");

function mountAlertPanel(host, { deviceId, place, nameOf }) {
  const key = placeKey(deviceId, place);
  const cardId = `alert-panel-${++panelsMounted}`;
  let state = remembered.get(key) || { id: null, index: 0, folded: false };
  let alerts = [];
  let disposed = false;

  host.classList.add("alert-panel");
  host.setAttribute("role", "region");
  host.setAttribute("aria-label", "Alerts");
  host.hidden = true;
  let frame = null; // { parts, card }, only while there is an alert to show

  function standFrame() {
    host.innerHTML = frameHtml(cardId);
    const part = (name) => host.querySelector(`[data-alert-${name}]`);
    const parts = Object.fromEntries(["fold", "mark", "title", "source", "steps", "position", "back", "notice", "card"].map((name) => [name, part(name)]));
    return { parts, card: mountAlertCard(parts.card, { deviceId, nameOf }) };
  }

  /** With nothing to show, no field of the panel's is left beside the composer's. */
  function clearFrame() {
    if (frame) host.replaceChildren();
    frame = null;
  }

  const keep = (next) => {
    state = { ...state, ...next };
    remembered.set(key, state);
  };

  function paintHead(parts, alert) {
    const holder = holderLabel(alert, nameOf);
    setProps(parts.mark, { textContent: isAsk(alert) ? "?" : "!" });
    parts.mark.classList.toggle("alert-ask", isAsk(alert));
    parts.mark.classList.toggle("alert-update", !isAsk(alert));
    setProps(parts.title, { textContent: state.folded ? panelSummary(alerts) : [kindLabel(alert), holder].filter(Boolean).join(" · ") });
    setAttribute(parts.fold, "aria-expanded", String(!state.folded));
    const elsewhere = !state.folded && !raisedHere(alert, place);
    setProps(parts.source, { hidden: !elsewhere });
    if (elsewhere) {
      setProps(parts.source, { textContent: `On #${alert.source.number}`, title: alert.title || "" });
      setAttribute(parts.source, "href", alertSourceHref(deviceId, alert));
    }
    setProps(parts.steps, { hidden: state.folded || alerts.length < 2 });
    setProps(parts.position, { textContent: `${state.index + 1} of ${alerts.length}` });
    host.classList.toggle("is-ask", isAsk(alert));
    host.classList.toggle("is-update", !isAsk(alert));
    host.classList.toggle("is-with-owner", Boolean(holder));
  }

  function takeWanted() {
    const wanted = takeWantedAlert(deviceId, (id) => alerts.some((alert) => alert.id === id));
    if (wanted) keep({ ...standOn(alerts, { id: wanted }), folded: false, asked: wanted });
  }

  /** On an alert they asked for, or have begun to answer. */
  const isBusy = () => state.asked === state.id
    || hasSomethingToSay(alertDraft(deviceId, state.id)) || Boolean(frame?.card.isInUse());

  function paintNotice(parts) {
    const waiting = alerts.filter(({ id }) => state.waiting.includes(id));
    setProps(parts.back, { hidden: !waiting.length });
    setProps(parts.notice, { textContent: waitingText(waiting, alertDrafts(deviceId)) });
  }

  /** The notice may go with the press, so a keyboard's place moves to the head. */
  function showWaiting() {
    const [id] = state.waiting;
    keep({ ...standOn(alerts, { id }), folded: false, asked: null, waiting: state.waiting.slice(1) });
    if (document.activeElement === frame.parts.back) frame.parts.fold.focus();
  }

  function paint() {
    if (disposed) return;
    alerts = keepsAlerts(deviceId) ? panelAlerts({
      open: openAlertsOn(deviceId), drafts: alertDrafts(deviceId), place,
      held: (id) => heldAlert(deviceId, id), resolving: (id) => isResolving(deviceId, id),
    }) : [];
    takeWanted();
    if (alerts.length) keep(standOnUnsent(alerts, state, { drafts: alertDrafts(deviceId), busy: isBusy() }));
    setProps(host, { hidden: !alerts.length });
    const alert = alerts[state.index];
    if (!alert) return clearFrame();
    frame ??= standFrame();
    paintHead(frame.parts, alert);
    paintNotice(frame.parts);
    setProps(frame.parts.card, { hidden: state.folded });
    if (!state.folded) frame.card.show(alert);
  }

  host.addEventListener("click", (event) => {
    const step = event.target.closest("[data-alert-step]");
    if (step) keep({ ...stepFrom(alerts, state, Number(step.dataset.alertStep)), asked: null });
    else if (event.target.closest("[data-alert-back]")) showWaiting();
    else if (event.target.closest("[data-alert-fold]")) keep({ folded: !state.folded });
    else return;
    paint();
  });
  host.addEventListener("mousedown", (event) => {
    if (event.target.closest(".alert-panel-head button, .alert-panel-notice")) event.preventDefault();
  });

  const mine = (changed) => { if (changed === deviceId) paint(); };
  const stops = [onAlertsChanged(mine), onAlertDraftsChanged(mine), onAlertWanted(mine)];
  paint();
  void Promise.all([loadAlerts([deviceId]), loadAlertDrafts([deviceId])]).then(paint);

  return {
    /** The names agents go by may have changed. */
    refresh: paint,
    dispose() {
      disposed = true;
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
 */
export function createAlertPanelSlot({ deviceId, nameOf = () => null }) {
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
      shown = { slot, key, panel: mountAlertPanel(slot, { deviceId, place, nameOf }) };
    },
    dispose,
  };
}
