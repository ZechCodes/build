// Answering and clearing an alert (#425).
//
// The alert goes at once: `pending` in the cached record hides it everywhere.
// A failure brings it back with the draft and the reason. A repeat of the same
// answer reuses its operation id, so an answer that did arrive is not refused
// as a second one. When someone else settled it first, their resolution stands
// and the panel says so.
//
// Only a reply says whose resolution stands: a push that ends the alert may be
// carrying this browser's own. So a write whose reply was lost is asked about
// again, under its operation id, once its alert has ended.

import { readAlertRecord, startResolving, stopResolving, writeAlerts } from "./alertCache.js";
import { alertDraft, alertDrafts, dropAlertDraft, loadAlertDrafts, noteOnAlertDraft } from "./alertDrafts.js";
import { answerOf, draftHasAnswer, isOpen } from "./alertModel.js";
import { refusedByBridge } from "./bridgeApi/index.js";
import { deviceCall } from "./inboxDevices.js";
import { messageOf } from "./text.js";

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
const isRefused = (error) => refusedByBridge(error) && error.retryable !== true;

/** `edited`: the reader has written something else since this was sent. */
async function settle(deviceId, alertId, { alert, applied }, edited) {
  await writeAlerts(deviceId, [alert]);
  if (applied && !edited) await dropAlertDraft(deviceId, alertId);
  else await noteOnAlertDraft(deviceId, alertId, { settled: true, error: undefined, retry: undefined });
}

/** How one try went: `applied`, `standing` when someone else's resolution
 *  stands, `refused`, or `unheard` when nothing says whether it arrived. */
async function deliver(deviceId, alertId, resolve) {
  try {
    const reply = await send(deviceId, alertId, resolve);
    await settle(deviceId, alertId, reply, resolve.edited);
    await stopResolving(deviceId, alertId, resolve.operationId);
    return { state: reply.applied ? "applied" : "standing", alert: reply.alert };
  } catch (error) {
    await fail(deviceId, alertId, resolve, error);
    return { state: isRefused(error) ? "refused" : "unheard", error };
  }
}

async function fail(deviceId, alertId, { operationId, sent, edited }, error) {
  const refused = isRefused(error);
  const retry = refused ? undefined : { operationId, sent, ...(edited ? { edited } : {}) };
  await noteOnAlertDraft(deviceId, alertId, { error: messageOf(error), retry });
  await stopResolving(deviceId, alertId, operationId, { onlyIfOpen: !refused });
}

async function resolve(deviceId, alertId, verb, answer, { edited } = {}) {
  const sent = JSON.stringify([verb, answer]);
  const operationId = operationFor(alertDraft(deviceId, alertId), sent);
  const pending = { verb, answer, operationId, sent, ...(edited ? { edited } : {}) };
  if (!await startResolving(deviceId, alertId, pending)) return { state: "not_open" };
  return deliver(deviceId, alertId, pending);
}

const wasHeard = ({ alert }) => Boolean(alert);

/** `answer` is what `answerOf` allowed: `{ option_ids?, text? }`. True once the
 *  bridge has said how the alert ended. */
export const answerAlert = async (deviceId, alertId, answer) => wasHeard(await resolve(deviceId, alertId, "answer", answer));
export const clearAlert = async (deviceId, alertId) => wasHeard(await resolve(deviceId, alertId, "clear", {}));

/**
 * Answer with words that were not written in the panel, such as spoken ones:
 * `{ optionIds, text }`. Says how it went, as `{ state, alert?, error? }`. What
 * the reader has half-written in the panel is kept. When there is nothing, the
 * panel gets the words of a failed try, to send again as the same operation.
 */
export async function answerAlertFor(deviceId, alert, said) {
  await loadAlertDrafts([deviceId]);
  const { answer } = answerOf(alert, said);
  const written = alertDraft(deviceId, alert.id);
  const edited = draftHasAnswer(written) && JSON.stringify(answerOf(alert, written).answer) !== JSON.stringify(answer);
  const outcome = await resolve(deviceId, alert.id, "answer", answer, { edited });
  if (outcome.error && !edited) await noteOnAlertDraft(deviceId, alert.id, said);
  return outcome;
}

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
