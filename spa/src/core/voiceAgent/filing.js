import { captureDeviceGreeting, knownDeviceContext, whenGreeted } from "../deviceContexts.js";
import { uiAddress, updateUiState } from "../localUiState.js";
import { readUiRecord } from "../localUiStore.js";
import { notifyError, notifySuccess } from "../notify.js";
import { composedTaskParams } from "../taskComposer.js";
import { voiceDeviceCurrent, voiceRpc } from "./dataReads.js";

const addressFor = (account) => uiAddress({ view: "account", entityId: account.id, kind: "voice-filing" });
const supportsFiling = (flags) => flags?.tasks?.file === true;
const missing = { error: "task_filing_unavailable" };
const followUp = (params, expected) => ({
  project_id: params.project_id, operation_id: params.operation_id, receipt_only: true,
  ...(expected ? { receipt_incarnation: expected } : {}),
});
const accepted = (answer) => answer?.task?.id && Number.isSafeInteger(answer.task.number);
const fileResult = (answer) => ({ status: "filed", number: answer.task.number });
const incarnation = (answer) => typeof answer?.receipt_incarnation === "string" && answer.receipt_incarnation;

function filingLedger(account) {
  const address = addressFor(account);
  return {
    async hold(entry) {
      let recorder = false;
      const wrote = await updateUiState(address, (held = {}) => {
        recorder = Object.keys(held).length < 16 && !Object.hasOwn(held, entry.params.operation_id);
        return recorder ? { ...held, [entry.params.operation_id]: entry } : held;
      }, account.current);
      return wrote && recorder;
    },
    async clear(id) {
      await updateUiState(address, (held = {}) => Object.fromEntries(Object.entries(held).filter(([key]) => key !== id)), account.current);
    },
    async read() {
      const held = await readUiRecord(address, { strict: true });
      return account.current() ? Object.values(held?.value ?? {}) : [];
    },
  };
}

/** Receipt reads reconcile work already admitted. They cannot file a task or
 * return task body text to the model. */
async function receiptLookup(account, { deviceId, params }) {
  if (!account.current() || !voiceDeviceCurrent(deviceId)) return null;
  const context = knownDeviceContext(deviceId);
  const greeting = captureDeviceGreeting(context);
  if (!greeting?.current() || !supportsFiling(greeting.capabilities)) return null;
  const request = await whenGreeted(context, (stands) => {
    if (!stands() || !account.current()) return null;
    return context.rpc("tasks.file", followUp(params, params.receipt_incarnation));
  });
  const result = await request?.sent;
  return request?.stands() && account.current() ? result : null;
}

export async function settleVoiceTaskFiling({ rpc, ledger, entry, checkReceipt }) {
  const { params } = entry;
  let reply = await rpc("tasks.file", params).catch(() => null);
  if (!accepted(reply)) {
    const answer = await checkReceipt(entry).catch(() => null);
    if (accepted(answer)) reply = answer;
    else if (incarnation(answer) === params.receipt_incarnation && answer.task === null) {
      // The same database proved this UUID was absent. The RPC wrapper
      // rechecks current permission and the frozen destination before retry.
      reply = await rpc("tasks.file", params).catch(() => null);
    }
  }
  if (!accepted(reply)) return { status: "unknown" };
  await ledger.clear(params.operation_id).catch(() => {});
  return fileResult(reply);
}

async function fileVoiceTask(args, row, directory, lifetime, account, commit) {
  if (!await directory.currentRow(row)) return missing;
  const target = row.target;
  const params = { ...composedTaskParams({ title: args.title, body: args.body }, { projectId: target.projectId }),
    operation_id: crypto.randomUUID() };
  const rpc = voiceRpc(target, lifetime, commit, supportsFiling);
  const probe = await rpc("tasks.file", followUp(params)).catch(() => null);
  const ledger = filingLedger(account);
  const entry = { deviceId: target.deviceId, at: Date.now(), params };
  if (!incarnation(probe) || probe.task !== null) return keepFilingDraft(ledger, entry, commit);
  entry.params.receipt_incarnation = probe.receipt_incarnation;
  const saved = await commit(() => ledger.hold(entry));
  if (saved !== true) return { error: "could_not_save_filing_intent" };
  return settleVoiceTaskFiling({ rpc, ledger, entry, checkReceipt: (held) => receiptLookup(account, held) });
}

async function keepFilingDraft(ledger, entry, commit) {
  const saved = await commit(() => ledger.hold(entry));
  return saved === true ? { status: "draft_saved" } : { error: "could_not_save_filing_intent" };
}

export function taskFilingPlan(args, row, directory, lifetime, account) {
  const detail = [args.title, args.body].filter(Boolean).join("\n\n");
  return {
    title: "Create a task", target: row.qualified, detail,
    execute: (commit) => fileVoiceTask(args, row, directory, lifetime, account, commit),
  };
}

async function reconcileFiling(account, ledger, entry) {
  if (!entry.params.receipt_incarnation) {
    notifyError("Voice task draft", [entry.params.title, entry.params.body].filter(Boolean).join("\n\n"));
    return;
  }
  const result = await receiptLookup(account, entry).catch(() => null);
  if (!account.current() || !result) return;
  if (accepted(result)) {
    await ledger.clear(entry.params.operation_id);
    notifySuccess(`Voice filed task #${result.task.number}`);
  } else if (Date.now() - entry.at > 20000 && incarnation(result) === entry.params.receipt_incarnation && result.task === null) {
    notifyError("Voice task filing was not confirmed", entry.params.title);
  }
}

export async function reconcileVoiceFilings(account, deviceId) {
  const ledger = filingLedger(account);
  const entries = (await ledger.read()).filter((entry) => !deviceId || deviceId === entry.deviceId);
  for (const entry of entries) {
    if (!account.current()) return;
    await reconcileFiling(account, ledger, entry);
  }
}
