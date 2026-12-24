// What an alert panel holds and which alert it stands on (#425).
//
// No DOM, no app imports.

import { draftHasAnswer, heldByUser, inAlertOrder, isAsk, isOpen, showsInPanel } from "./alertModel.js";

/** The reader has begun an answer here, or has yet to deal with one that did not go. */
export const hasSomethingToSay = (draft = {}) => draftHasAnswer(draft) || Boolean(draft.unsent);

/** An alert that ended while the reader still had something to see about it:
 *  words they had not sent, or an answer that arrived after another. While the
 *  reader's own write is unaccounted for, it may be what ended the alert. */
const endedUnderTheReader = (alert, draft, resolving) => !isOpen(alert)
  && Boolean(draft.settled || (hasSomethingToSay(draft) && !resolving && !draft.retry));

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

/** Where the panel stands once answers that did not go through are counted in
 *  (#509). A new one brings the reader back to its alert. A `busy` reader is
 *  left where they are, and it joins `waiting` until they go to it, or until
 *  the alert they were on has gone.
 *  `noticed` is each failure already dealt with here, by when it happened. */
export function standOnUnsent(alerts, standing, { drafts, busy }) {
  const unsent = alerts.filter(({ id }) => drafts[id]?.unsent).map(({ id }) => [id, drafts[id].unsent.at]);
  const fresh = unsent.filter(([id, at]) => standing.noticed?.[id] !== at).map(([id]) => id);
  const waiting = unsent.map(([id]) => id).filter((id) => fresh.includes(id) || standing.waiting?.includes(id));
  const here = alerts.some(({ id }) => id === standing.id);
  const returns = fresh.includes(standing.id) || (waiting.length > 0 && (!here || (fresh.length > 0 && !busy)));
  const id = returns && !fresh.includes(standing.id) ? waiting[0] : standing.id;
  const stood = standOn(alerts, { ...standing, id });
  return {
    ...stood, folded: Boolean(standing.folded) && !returns,
    noticed: Object.fromEntries(unsent), waiting: waiting.filter((other) => other !== stood.id),
  };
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
