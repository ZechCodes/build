import { App } from "../../appState.js";
import { isDotenvPath } from "../secrets.js";
import { bindVoiceSelectionSharing } from "./selectionShare.js";
import { readVoiceSettings } from "./settings.js";
import { onBridgeGreeted } from "../changeEvents.js";
import { createVoiceFilingRecovery, taskFilingPlan } from "./filing.js";
import { ACTION_TOOL_PLANS } from "./actionTools.js";
import { notifyError, notifySuccess } from "../notify.js";
import { createBuildVoiceDispatch } from "./buildDispatch.js";
import { createVoiceContext, displayText, openVoiceRows, PAGE_SIZE, publicRow, voiceDeviceName } from "./context.js";
import { voiceController } from "./controller.js";
import { NAVIGATION_TOOL_PLANS } from "./navigationTools.js";
import { pendingRequests } from "./pendingRequests.js";
import { createVoicePolicy } from "./policy.js";
import { READ_TOOL_PLANS } from "./readTools.js";
import { pointedKinds, resolveVoiceTarget, sameVoiceTarget, voiceHandles, voiceTargetRefusal } from "./resolve.js";
import { createVoiceConfirmations } from "./toolPreview.js";
import { VOICE_TOOLS } from "./toolDefinitions.js";

const toolPlans = { ...READ_TOOL_PLANS, ...NAVIGATION_TOOL_PLANS, ...ACTION_TOOL_PLANS,
  create_task(args, directory, lifetime, account, filings) {
    const found = directory.resolve(args.project, ["projects"], { orOpen: true, live: true });
    return found.row ? taskFilingPlan(args, found.row, directory, lifetime, account, filings) : directory.refuse(found);
  },
};
const definitions = new Map(VOICE_TOOLS.map((tool) => [tool.name, tool]));
const withTasks = new Set(["get_context", "find_tasks", "find_conversations", "status", "read_task",
  "read_review", "list_requests", "navigate", "open_request", "answer_request", "submit_verdict"]);

const cover = {
  projects: (info) => info.projectsKnown,
  workspaces: (info) => info.projectsKnown && info.workspacesKnown,
  tasks: (info) => info.projectsKnown && info.tasksKnown,
  agents: (info) => info.agentsKnown,
};

const notRead = Object.freeze({ code: "request_not_read", kinds: ["requests"], choices: [] });

const allowedDevice = (row, info) => info.devices.some(({ id }) => id === row.target.deviceId);

function selectRows(info, kinds, remembered) {
  const rows = kinds.flatMap((kind) => info.sources[kind]);
  if (!kinds.includes("tasks")) return rows;
  const projects = new Set(info.sources.projects.map(({ target }) => JSON.stringify([target.deviceId, target.projectId])));
  const extra = [...remembered.values()].filter(({ target }) => projects.has(JSON.stringify([target.deviceId, target.projectId])));
  return [...rows, ...extra.filter((row) => !rows.some((listed) => sameVoiceTarget(listed, row)))];
}

function rememberRow(remembered, row) {
  if (remembered.size < 64) remembered.set(row.key, row);
}

async function directoryFor({ context, settings, handles, remembered, preview, confirm, lifetime, tasks }) {
  const info = await context.directory(settings, { tasks });
  const { revision } = lifetime;
  const requestsIn = (found) => pendingRequests({ taskRows: selectRows(found, ["tasks"], remembered), taskLists: found.taskLists, lifetime });
  const pending = requestsIn(info);
  const requests = () => pending.all().then(({ rows }) => rows);
  const unreadRequests = () => pending.all().then(({ unread }) => unread);
  const describe = (row) => publicRow(row, handles, revision);
  const scopeLabel = settings.shareAcrossDevices ? "Paired devices" : voiceDeviceName(settings.provider?.deviceId);

  /** `orOpen` lets a request that names nothing, or says "this project", mean
   * what is open on screen. `live` leaves archived projects out. */
  function resolve(value, kinds, { device, orOpen = false, live = false } = {}) {
    const usable = (row) => !live || !row.target.archived;
    const pointed = value ? pointedKinds(value, kinds) : kinds;
    const shown = orOpen ? openVoiceRows(info.sources) : {};
    const open = pointed.map((kind) => shown[kind]).find((row) => row && usable(row));
    const all = selectRows(info, kinds, remembered).filter(usable);
    const rows = device ? all.filter((row) => row.device.toLowerCase() === device.toLowerCase()) : all;
    const complete = kinds.every((kind) => cover[kind](info));
    const found = resolveVoiceTarget(value, { rows, complete, handles, revision, open, pointing: pointed.length > 0 });
    return { ...found, kinds, projects: info.sources.projects.filter(usable) };
  }

  function refuse({ kinds, projects, ...found }) {
    const offered = found.choices.length || kinds[0] !== "projects" ? found.choices : projects.slice(0, PAGE_SIZE);
    return voiceTargetRefusal({ ...found, choices: offered.map(describe) }, kinds);
  }

  async function currentRow(expected) {
    const next = await context.directory(settings, { tasks: tasks || expected.kind === "task" });
    if (!lifetime.current() || !allowedDevice(expected, next)) return null;
    if (expected.kind === "request") {
      // Failing to read it is no sign of a change. The reply checks again.
      const { rows, unread } = await requestsIn(next).of(expected);
      return unread.length ? expected : rows.find((row) => sameVoiceTarget(expected, row));
    }
    return selectRows(next, Object.keys(cover), remembered).find((row) => sameVoiceTarget(expected, row));
  }

  /** A request is named by its handle or its task. A task with several
   * pending requests never picks one. */
  async function request(value, options) {
    const issued = handles.issued(value) && handles.read(value, revision);
    if (issued?.kind === "request") {
      const { rows, unread } = await pending.of(issued);
      return unread.length ? notRead : { ...resolveVoiceTarget(value, { rows, handles, revision }), kinds: ["requests"] };
    }
    const task = resolve(value, ["tasks"], options);
    if (!task.row) return task;
    const { rows, unread } = await pending.of(task.row);
    if (unread.length) return notRead;
    if (rows.length === 1) return { row: rows[0] };
    return { code: rows.length ? "ambiguous" : "request_unavailable", kinds: ["requests"], choices: rows.slice(0, PAGE_SIZE) };
  }

  return { ...info, scopeLabel, describe, resolve, refuse, currentRow, requests, unreadRequests, request, confirm,
    remember: (row) => rememberRow(remembered, row),
    choose: (found) => found.choices.length ? preview({ title: "Choose what to open", target: "Select the destination for this voice request.",
      choices: found.choices }, { ...lifetime, policyRevision: settings.revision }) : null,
  };
}

const resultText = Object.freeze({
  opened: "Opened", looked_up: "Looked up", answered: "Replied to", delivered: "Delivered to",
  queued: "Queued message to", verdict_queued: "Queued review verdict for",
});

const failureText = Object.freeze({
  message_not_sent: "The message was not sent. You can ask again.",
  stale: "The target or voice settings changed before Build could complete the action.",
});

function report(plan, result) {
  if (result.error) {
    notifyError(`Voice action could not finish · ${plan.target}`, result.hint ?? failureText[result.error]);
  } else if (result.status === "filed") {
    notifySuccess(`Voice filed task #${result.number} · ${plan.target}`);
  } else if (result.status === "unknown" && plan.reportUnknown !== false) {
    notifyError("Voice action outcome unknown", plan.target);
  } else if (resultText[result.status]) {
    notifySuccess(`${resultText[result.status]} ${plan.target}`);
  }
}

const selectionItem = () => App.viewingContext.snapshot()?.items.find((item) =>
  item.kind === "selection" && !item.unsaved && !isDotenvPath(item.path));

function canShareOn(deviceId, settings) {
  return deviceId === settings.provider?.deviceId || settings.shareAcrossDevices;
}

function bindSelection(account, context, liveSession) {
  const available = () => Boolean(liveSession() && voiceController.state().connection === "live" && selectionItem());
  const stillHere = (session, revision) => session === liveSession() && context.revision() === revision;
  return bindVoiceSelectionSharing({
    available,
    async share() {
      const session = liveSession();
      const selection = selectionItem();
      if (!session || !selection || !available()) return;
      const revision = context.revision();
      const deviceId = App.route?.deviceId;
      const settings = await readVoiceSettings(account).catch(() => null);
      if (!settings?.enabled || !stillHere(session, revision)) return;
      if (!canShareOn(deviceId, settings)) {
        notifyError("Voice can only share a selection from the inference device");
        return;
      }
      session.selection = { revision, deviceId, text: displayText(selection.text, 650) };
      notifySuccess(`Selection shared with voice on ${voiceDeviceName(settings.provider?.deviceId)}`);
    },
  });
}

export function mountBuildVoiceTools(account) {
  const context = createVoiceContext();
  const { preview, confirm } = createVoiceConfirmations(account);
  const filings = createVoiceFilingRecovery(account);
  const reconcile = (deviceId) => { void filings.reconcile(deviceId).catch(() => {}); };
  const stopReconciling = onBridgeGreeted(reconcile);
  reconcile();
  let session;
  const stopSelection = bindSelection(account, context, () => session);
  const prepare = async (name, args, settings, lifetime) => {
    const held = session;
    if (!held || !lifetime.current() || !Object.hasOwn(toolPlans, name)) return { error: "unavailable" };
    if (held.revision !== lifetime.revision) {
      held.revision = lifetime.revision;
      held.remembered.clear();
      held.selection = null;
    }
    const directory = await directoryFor({ context, settings, preview, confirm, lifetime, tasks: withTasks.has(name), ...held });
    if (held.selection?.revision === lifetime.revision && held.selection.deviceId === App.route?.deviceId) {
      directory.sharedSelection = held.selection.text;
    }
    return lifetime.current() ? toolPlans[name](args, directory, lifetime, account, filings) : { error: "stale" };
  };
  const handler = createBuildVoiceDispatch({ policy: (isCurrent) => createVoicePolicy({ account, isCurrent }),
    prepare, preview, report, revision: context.revision, definitions });
  const tools = async ({ signal }) => {
    const held = { handles: voiceHandles(), remembered: new Map(), revision: context.revision() };
    session = held;
    signal.addEventListener("abort", () => { if (session === held) session = null; }, { once: true });
    const policy = createVoicePolicy({ account, isCurrent: () => !signal.aborted });
    const offered = await policy.offered([...definitions.keys()]);
    return offered.map((name) => definitions.get(name));
  };
  voiceController.setToolCallHandler(handler, { tools });
  return () => {
    session = null;
    voiceController.setToolCallHandler(null);
    context.dispose();
    stopReconciling();
    filings.dispose();
    stopSelection();
  };
}
