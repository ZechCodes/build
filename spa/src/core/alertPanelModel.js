// What an alert panel holds and which alert it stands on (#425).
//
// No DOM, no app imports.

import { draftHasAnswer, heldByUser, inAlertOrder, isAsk, isOpen, showsInPanel } from "./alertModel.js";

/** An alert that ended while the reader still had something to see about it:
 *  words they had not sent, or an answer that arrived after another. While the
 *  reader's own write is unaccounted for, it may be what ended the alert. */
const endedUnderTheReader = (alert, draft, resolving) => !isOpen(alert)
  && Boolean(draft.settled || (draftHasAnswer(draft) && !resolving && !draft.retry));

/** Alerts that ended with something left to say to the reader.
 *  `resolving(id)` is whether the reader's own write is still on its way. */
export const endedUnseen = ({ drafts, held, resolving }) => Object.entries(drafts)
  .map(([id, draft]) => ({ alert: held(id), draft, resolving: resolving(id) }))
  .filter(({ alert, draft, resolving: own }) => alert && endedUnderTheReader(alert, draft, own)).map(({ alert }) => alert);

/** The alerts a place's panel holds, asks first, newest first within each.
 *  `held(id)` is an alert as last heard, open or not; the rest is `endedUnseen`'s. */
export function panelAlerts({ open, place, ...known }) {
  return inAlertOrder([...open, ...endedUnseen(known)].filter((alert) => showsInPanel(alert, place)));
}

/** Where the panel stands after its alerts changed. The reader stays on the
 *  alert they were on; when it ended, on the one that took its place. */
export function standOn(alerts, { id, index = 0 } = {}) {
  if (!alerts.length) return { id: null, index: 0 };
  const at = alerts.findIndex((alert) => alert.id === id);
  const next = at >= 0 ? at : Math.min(index, alerts.length - 1);
  return { id: alerts[next].id, index: next };
}

/** The neighbour a step leads to, round the ends. */
export function stepFrom(alerts, standing, step) {
  const index = (standing.index + step + alerts.length) % alerts.length;
  return standOn(alerts, { id: alerts[index]?.id, index });
}

const plural = (count, noun) => (count ? [`${count} ${noun}${count === 1 ? "" : "s"}`] : []);

/** What a folded panel says it holds. */
export function panelSummary(alerts) {
  const open = alerts.filter(isOpen);
  const asks = open.filter(isAsk).length;
  return [...plural(asks, "question"), ...plural(open.length - asks, "update")].join(", ") || "Answered elsewhere";
}

export const kindLabel = (alert) => (isAsk(alert) ? "Question" : "Update");

/** Whose it is to answer, when not the user's. */
export const holderLabel = (alert, nameOf) =>
  (isOpen(alert) && !heldByUser(alert) ? `With ${nameOf(alert.holder?.agent_id) || "its owner"}` : "");
