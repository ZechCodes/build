import { projectVisible, subscribeSpaceView } from "../spaceView.js";
import { uiAddress, updateUiState } from "../localUiState.js";
import { readUiRecord } from "../localUiStore.js";
import { notifyError, notifyRecovery, notifySuccess } from "../notify.js";
import { composedTaskParams } from "../taskComposer.js";
import { voiceRpc } from "./dataReads.js";
import { sending } from "./lateChange.js";

const addressFor = (account) => uiAddress({ view: "account", entityId: account.id, kind: "voice-filing" });
const supportsFiling = (flags) => flags?.tasks?.file === true;
const NO_DESCRIPTION = "Filed with a title only. It has no description.";
const missing = { error: "task_filing_unavailable" };
const followUp = (params, expected) => ({
  project_id: params.project_id, operation_id: params.operation_id, receipt_only: true,
  ...(expected ? { receipt_incarnation: expected } : {}),
});
const accepted = (answer) => answer?.task?.id && Number.isSafeInteger(answer.task.number);
const fileResult = (answer) => ({ status: "filed", number: answer.task.number });
const incarnation = (answer) => typeof answer?.receipt_incarnation === "string" && answer.receipt_incarnation;
const operationId = ({ params }) => params.operation_id;
const displayedDraft = (entry) => [entry.params.title, entry.params.body, entry.destination].filter(Boolean).join("\n\n");

function filingLedger(account) {
  const address = addressFor(account);
  const update = (change) => updateUiState(address, change, account.current);
  const entries = async () => {
    const held = await readUiRecord(address, { strict: true });
    return account.current() ? held?.value ?? {} : {};
  };
  return {
    async hold(entry) {
      let inserted = false;
      const id = operationId(entry);
      const wrote = await update((held = {}) => {
        inserted = !Object.hasOwn(held, id);
        return inserted ? { ...held, [id]: entry } : held;
      });
      return wrote && inserted;
    },
    async bind(id, receiptIncarnation) {
      let bound = false;
      const wrote = await update((held = {}) => {
        const entry = held[id];
        bound = Boolean(entry && matchesStore(entry, receiptIncarnation));
        return bound ? { ...held, [id]: { ...entry, params: { ...entry.params, receipt_incarnation: receiptIncarnation } } } : held;
      });
      return wrote && bound;
    },
    clear(id) {
      return update((held = {}) => Object.fromEntries(Object.entries(held).filter(([key]) => key !== id)));
    },
    get: async (id) => (await entries())[id],
    read: async () => Object.values(await entries()),
  };
}

const matchesStore = ({ params }, value) => !params.receipt_incarnation || params.receipt_incarnation === value;
const recoveryRpc = (account, entry) => voiceRpc(entry, account, (effect) => effect(), supportsFiling);

function receiptLookup(account, entry) {
  const { params } = entry;
  return recoveryRpc(account, entry)("tasks.file", followUp(params, params.receipt_incarnation));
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

async function fileVoiceTask(args, row, directory, lifetime, account, recovery, commit) {
  if (!await directory.currentRow(row)) return missing;
  const target = row.target;
  const params = { ...composedTaskParams({ title: args.title, body: args.body }, { projectId: target.projectId }),
    operation_id: crypto.randomUUID() };
  const probe = await voiceRpc(target, lifetime, commit, supportsFiling)("tasks.file", followUp(params)).catch(() => null);
  const ledger = filingLedger(account);
  const canFile = incarnation(probe) && probe.task === null;
  if (canFile) params.receipt_incarnation = probe.receipt_incarnation;
  const entry = { deviceId: target.deviceId, destination: row.qualified, params };
  const saved = await commit(() => ledger.hold(entry));
  if (saved !== true) return { error: "could_not_save_filing_intent" };
  const result = canFile
    ? await settleVoiceTaskFiling({ rpc: voiceRpc(target, lifetime, sending(lifetime, commit), supportsFiling), ledger, entry, checkReceipt: (held) => receiptLookup(account, held) })
    : { status: "draft_saved" };
  if (result.status !== "filed") recovery?.show(entry);
  return placedResult(result, args, row, directory);
}

/** Which project and device a result is about, so the model can say it even when
 * nothing was shown. Only a filed task was `filed_in` it. */
function placedResult(result, { body }, row, directory) {
  const { name: project, device } = directory.describe(row);
  const place = { project, device };
  if (result.status !== "filed") return { ...result, ...place };
  return { ...result, filed_in: place, ...(!body?.trim() && { note: NO_DESCRIPTION }) };
}

export function taskFilingPlan(args, row, directory, lifetime, account, recovery) {
  const draft = composedTaskParams(args, { projectId: row.target.projectId });
  return {
    title: "Create a task", target: row.qualified, confirmLabel: "Create task", reportUnknown: false,
    taskTitle: draft.title, message: draft.body,
    change: [row.key, args.title, args.body],
    revalidate: () => directory.currentRow(row),
    execute: (commit) => fileVoiceTask(args, row, directory, lifetime, account, recovery, commit),
  };
}

/** Only an explicit Retry can write a stored draft. Reconnects read receipts. */
async function retryFiling(account, ledger, id) {
  const entry = await ledger.get(id);
  if (!entry) return null;
  const receipt = await receiptLookup(account, entry);
  const store = incarnation(receipt);
  if (!store || !matchesStore(entry, store)) return null;
  if (accepted(receipt)) return receipt;
  if (receipt.task !== null || !await ledger.bind(id, store)) return null;
  return recoveryRpc(account, entry)("tasks.file", { ...entry.params, receipt_incarnation: store });
}

export function createVoiceFilingRecovery(owner) {
  let disposed = false;
  const account = { id: owner.id, current: () => !disposed && owner.current() };
  const ledger = filingLedger(account);
  const notices = new Map();
  const checking = new Set();

  function dismiss(id) {
    notices.get(id)?.();
    notices.delete(id);
  }

  const visible = entry => projectVisible(entry.deviceId, entry.params.project_id);

  async function finish(id, receipt, entry) {
    if (!await ledger.clear(id).catch(() => false) || !account.current()) return false;
    dismiss(id);
    if (receipt && visible(entry)) notifySuccess(`Voice filed task #${receipt.task.number}`);
    return true;
  }

  async function retry(entry) {
    const id = operationId(entry);
    const receipt = await retryFiling(account, ledger, id).catch(() => null);
    if (accepted(receipt) && await finish(id, receipt, entry)) return;
    if (account.current() && visible(entry)) notifyError("Could not confirm the task filing", "Retry when the original device and receipt store are available.");
  }

  async function discard(id) {
    if (!await finish(id) && account.current()) notifyError("Could not discard the saved filing");
  }

  function show(entry) {
    const id = operationId(entry);
    if (!account.current() || notices.has(id) || !visible(entry)) return;
    const summary = entry.params.receipt_incarnation ? "Voice task filing was not confirmed" : "Voice task draft";
    notices.set(id, notifyRecovery(`${summary} · ${entry.params.title}`, displayedDraft(entry), [
      { label: "Retry", run: () => retry(entry) },
      { label: "Discard", run: () => discard(id) },
    ]));
  }

  async function reconcileEntry(entry, id) {
    if (!entry.params.receipt_incarnation) return show(entry);
    if (checking.has(id)) return;
    checking.add(id);
    try {
      const result = await receiptLookup(account, entry).catch(() => null);
      if (accepted(result) && matchesStore(entry, incarnation(result))) await finish(id, result, entry);
      else if (await ledger.get(id)) show(entry);
    } finally {
      checking.delete(id);
    }
  }

  // Receipt checks still run at greeting. Changing the view only rereads
  // cached drafts, and never causes an extra request to the bridge.
  const stopWatching = subscribeSpaceView(({ switched, removed }) => {
    if (switched || removed) for (const id of notices.keys()) dismiss(id);
    void ledger.read().then(entries => entries.forEach(show)).catch(() => {});
  });

  return {
    show,
    async reconcile(deviceId) {
      const entries = (await ledger.read()).filter((entry) => !deviceId || deviceId === entry.deviceId);
      for (const entry of entries) {
        if (!account.current()) return;
        await reconcileEntry(entry, operationId(entry));
      }
    },
    dispose() {
      disposed = true;
      stopWatching();
      for (const id of notices.keys()) dismiss(id);
    },
  };
}
