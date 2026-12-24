// Answering and clearing an alert (#425).
//
// The alert goes at once: `pending` in the cached record hides it everywhere.
// A failure brings it back with the draft, and says it was not sent. A repeat of the same
// answer reuses its operation id, so an answer that did arrive is not refused
// as a second one. When someone else settled it first, their resolution stands
// and the panel says so.
//
// Only a reply says whose resolution stands: a push that ends the alert may be
// carrying this browser's own. So a write whose reply was lost is asked about
// again, under its operation id, once its alert has ended.

import { readAlertRecord, startResolving, stopResolving, writeAlerts } from "./alertCache.js";
import { alertDraft, alertDrafts, dropAlertDraft, loadAlertDrafts, noteOnAlertDraft } from "./alertDrafts.js";
import { isOpen } from "./alertModel.js";
import { deviceCall } from "./inboxDevices.js";
import { announce } from "./announcer.js";
import { unsentText } from "./alertUnsent.js";

const VERBS = Object.freeze({
  answer: { method: "alerts.answer", doing: "answer this" },
  clear: { method: "alerts.clear", doing: "clear this" },
});

const inFlight = new Set(); // operation ids this tab is sending

function operationFor(draft, sent) {
  return draft.retry?.sent === sent ? draft.retry.operationId : crypto.randomUUID();
}

async function send(deviceId, alertId, { verb, answer, operationId }) {
  const { method, doing } = VERBS[verb];
  inFlight.add(operationId);
  try {
    const reply = await deviceCall(deviceId, doing)(method, { alert_id: alertId, ...answer, operation_id: operationId });
    if (reply?.alert?.id !== alertId) throw new Error("This device answered for another alert.");
    return reply;
  } finally {
    inFlight.delete(operationId);
  }
}

/** The bridge said no for good, so this write did not resolve the alert. Any
 *  other failure leaves that open: the write may have arrived. */
const isRefused = (error) => error?.bridgeRefusal === true && error.retryable !== true;

const unsentNow = (verb) => ({ verb, at: Date.now() });

/** `edited`: the reader has written something else since this was sent. */
async function settle(deviceId, alertId, { alert, applied }, { verb, edited }) {
  await writeAlerts(deviceId, [alert]);
  if (applied && !edited) return dropAlertDraft(deviceId, alertId);
  const unsent = unsentNow(verb);
  await noteOnAlertDraft(deviceId, alertId, { settled: true, unsent, retry: undefined });
  announce(unsentText(alert, unsent));
}

async function deliver(deviceId, alertId, resolve) {
  try {
    await settle(deviceId, alertId, await send(deviceId, alertId, resolve), resolve);
    await stopResolving(deviceId, alertId, resolve.operationId);
    return true;
  } catch (error) {
    await fail(deviceId, alertId, resolve, error);
    return false;
  }
}

async function fail(deviceId, alertId, { verb, operationId, sent, edited }, error) {
  const refused = isRefused(error);
  const retry = refused ? undefined : { operationId, sent, ...(edited ? { edited } : {}) };
  const unsent = unsentNow(verb);
  await noteOnAlertDraft(deviceId, alertId, { unsent, retry });
  await stopResolving(deviceId, alertId, operationId, { onlyIfOpen: !refused });
  const { alerts, pending } = await readAlertRecord(deviceId);
  // Still pending: its alert ended meanwhile, perhaps by this very write.
  if (alerts[alertId] && !pending[alertId]) announce(unsentText(alerts[alertId], unsent));
}

async function resolve(deviceId, alertId, verb, answer) {
  const sent = JSON.stringify([verb, answer]);
  const operationId = operationFor(alertDraft(deviceId, alertId), sent);
  const pending = { verb, answer, operationId, sent };
  if (!await startResolving(deviceId, alertId, pending)) return false;
  return deliver(deviceId, alertId, pending);
}

/** `answer` is what `answerOf` allowed: `{ option_ids?, text? }`. */
export const answerAlert = (deviceId, alertId, answer) => resolve(deviceId, alertId, "answer", answer);
export const clearAlert = (deviceId, alertId) => resolve(deviceId, alertId, "clear", {});

/** Failed tries whose alert has ended since. While it is open, sending again
 *  is the reader's to choose. */
function unheardTries(deviceId, alerts) {
  return Object.fromEntries(Object.entries(alertDrafts(deviceId))
    .filter(([alertId, { retry }]) => retry && !isOpen(alerts[alertId]))
    .map(([alertId, { retry }]) => {
      const [verb, answer] = JSON.parse(retry.sent);
      return [alertId, { ...retry, verb, answer }];
    }));
}

/** Send again what was never heard back on: what a closed page left on its way,
 *  and tries that failed before their alert ended. The bridge answers a repeated
 *  operation id with what it did the first time. */
export async function resumeAlertWrites(deviceId) {
  await loadAlertDrafts([deviceId]);
  const { alerts, pending } = await readAlertRecord(deviceId);
  await Promise.all(Object.entries({ ...unheardTries(deviceId, alerts), ...pending })
    .filter(([, { operationId }]) => !inFlight.has(operationId))
    .map(([alertId, waiting]) => deliver(deviceId, alertId, waiting)));
}
