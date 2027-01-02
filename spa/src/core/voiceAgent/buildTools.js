import { subscribeSpaceView } from "../spaceView.js";
import { App } from "../../appState.js";
import { isDotenvPath } from "../secrets.js";
import { readAloud } from "./announcement.js";
import { bindVoiceSelectionSharing } from "./selectionShare.js";
import { readVoiceSettings } from "./settings.js";
import { onBridgeGreeted } from "../changeEvents.js";
import { createVoiceFilingRecovery, taskFilingPlan } from "./filing.js";
import { ACTION_TOOL_PLANS } from "./actionTools.js";
import { notifyError, notifySuccess, notifyUnsettled } from "../notify.js";
import { createBuildVoiceDispatch } from "./buildDispatch.js";
import { createVoiceContext, sharesDevices, voiceDeviceName } from "./context.js";
import { voiceController } from "./controller.js";
import { displayText } from "./displayText.js";
import { NAVIGATION_TOOL_PLANS } from "./navigationTools.js";
import { pendingRequests } from "./pendingRequests.js";
import { requestDirectory } from "./requestDirectory.js";
import { createRequestMemory } from "./requestMemory.js";
import { wholeRequest } from "./requestText.js";
import { createVoicePolicy } from "./policy.js";
import { stopSummary } from "./stopSummary.js";
import { READ_TOOL_PLANS } from "./readTools.js";
import { isIssued, pointedKinds, resolveVoiceTarget, sameVoiceTarget, voiceTargetRefusal } from "./resolve.js";
import { statusChangePlan } from "./statusChange.js";
import { taskAssignPlan } from "./taskAssign.js";
import { notifyStatusChange } from "./statusChangeResult.js";
import { startingMap } from "./startingMap.js";
import { voiceTargetIds } from "./targetIds.js";
import { createVoiceConfirmations } from "./toolPreview.js";
import { VOICE_TOOLS } from "./toolDefinitions.js";
import { publicRow } from "./voiceRows.js";
import { onlyProject, openWhileSpeaking, tasksOpenWhileSpeaking } from "./whileSpeaking.js";

const toolPlans = { ...READ_TOOL_PLANS, ...NAVIGATION_TOOL_PLANS, ...ACTION_TOOL_PLANS,
  create_task(args, directory, lifetime, account, filings) {
    const found = directory.resolve(args.project, ["projects"], { orOpen: true, live: true });
    return found.row ? taskFilingPlan(args, found.row, directory, lifetime, account, filings) : directory.refuse(found);
  },
  change_task_status: statusChangePlan,
  assign_task: taskAssignPlan,
};
const definitions = new Map(VOICE_TOOLS.map((tool) => [tool.name, tool]));
const withTasks = new Set(["get_context", "list_agents", "find_tasks", "status", "read_task",
  "read_review", "list_requests", "navigate", "open_request", "answer_request", "submit_verdict", "change_task_status", "assign_task"]);

const TARGET_KINDS = Object.freeze(["projects", "workspaces", "tasks", "agents"]);
/** Kinds whose whole list has a place in the refusal when no name matches. */
const PLACE_KINDS = Object.freeze(["projects", "environments", "devices"]);
const MOST_BUTTONS = 8;
/** Why "this one" is unsure, for each kind it can point at. */
const OPEN_CHANGED = Object.freeze({ agents: "open_chat_changed", projects: "open_project_changed" });

const cover = (kind, info) => info.unloaded[kind].length === 0 && (kind !== "tasks" || info.projectsWithoutTasks === 0);

/** Where a name is looked for unless the caller says otherwise. */
const ANYWHERE = Object.freeze({ within: () => true, orOpen: false, live: false });

const allowedDevice = (row, info) => info.devices.some(({ id }) => id === row.target.deviceId);

function selectRows(info, kinds, remembered) {
  const rows = kinds.flatMap((kind) => info.sources[kind]);
  if (!kinds.includes("tasks")) return rows;
  const projects = new Set(info.sources.projects.map(({ target }) => JSON.stringify([target.deviceId, target.projectId])));
  const extra = [...remembered.values()].filter(({ target }) => projects.has(JSON.stringify([target.deviceId, target.projectId])));
  return [...rows, ...extra.filter((row) => !rows.some((listed) => sameVoiceTarget(listed, row)))];
}

const devicesOf = (rows) => [...new Set(rows.map(({ target }) => target.deviceId))];

function rememberRow(remembered, row) {
  if (remembered.size < 64) remembered.set(row.key, row);
}

/** What the user shared with voice, for as long as they stay where they did. */
const sharedStill = (selection, context) =>
  selection?.revision === context.revision() && selection.deviceId === App.route?.deviceId ? selection.text : null;

async function directoryFor(held, first) {
  const { context, settings, ids, remembered, memory, preview, confirm, lifetime, tasks } = held;
  const revision = context.revision();
  const info = await context.directory(settings, { tasks, first });
  const requestsIn = (found) => pendingRequests({ sources: { ...found.sources, tasks: selectRows(found, ["tasks"], remembered) },
    alerts: found.alerts, taskLists: found.taskLists, lifetime });
  const describe = (row) => publicRow(row, ids);
  const describeWhole = (row) => publicRow(row, ids, wholeRequest);
  const openSince = context.openSince(lifetime.spokenSince);
  const { open: onScreen, unsure, opened } = openWhileSpeaking(info.sources, openSince);
  const namesOf = (...kinds) => kinds.flatMap((kind) => info.sources[kind]).map(({ name }) => name);
  const named = { places: namesOf("projects", "devices"), rooms: namesOf("environments", "workspaces") };
  const scopeLabel = settings.shareAcrossDevices ? "Paired devices" : voiceDeviceName(settings.provider?.deviceId);

  const openAmong = (kinds, usable) => kinds.map((kind) => onScreen[kind]).find((row) => row && usable(row));

  /** `orOpen` lets a request that names nothing, or says "this project", mean
   * what is open on screen. `live` leaves archived projects out. `within` keeps
   * only rows in a place already named. `complete` says whether the app holds
   * every row it could be, where the caller knows better than the whole list. */
  function resolve(value, kinds, options) {
    const { within, orOpen, live, complete } = { ...ANYWHERE, complete: kinds.every((kind) => cover(kind, info)), ...options };
    const usable = (row) => within(row) && !(live && row.target.archived);
    const pointed = value ? pointedKinds(value, kinds) : kinds;
    const rows = selectRows(info, kinds, remembered).filter(usable);
    const possible = orOpen && pointed.length === 1 && unsure[pointed[0]];
    if (possible) return { code: OPEN_CHANGED[pointed[0]], kinds, rows, choices: possible.filter(usable) };
    const open = orOpen ? openAmong(pointed, usable) : undefined;
    const found = resolveVoiceTarget(value, { rows, ...named, kinds, complete, ids, open, pointing: pointed.length > 0 });
    return { ...found, kinds, rows };
  }

  /** "This agent" has to be said. Nothing else about the screen says who a
   * message is for. */
  const addressee = (value, options) => resolve(value, ["agents"], { ...options, orOpen: pointedKinds(value, ["agents"]).length > 0 });

  /** `whole` choices are requests the user has to hear in full. */
  function refuse({ kinds, rows, whole, ...found }) {
    const everyName = !found.choices.length && found.code !== "stale" && found.code !== "wrong_kind" && PLACE_KINDS.includes(kinds[0]);
    const offered = everyName ? rows : found.choices;
    const choices = offered.map(whole ? describeWhole : describe);
    const packed = (limit) => {
      const refusal = voiceTargetRefusal({ ...found, choices }, kinds, limit);
      return { ...refusal, from: devicesOf(offered), onShared: () => memory.give(offered, refusal.choices) };
    };
    return { ...packed(), packed };
  }
  /** A refusal of a tool's own, with these rows to choose from. */
  const offering = (refusal, rows) => ({ ...refusal, choices: rows.map(describe), from: devicesOf(rows) });

  const requests = requestDirectory({ pending: requestsIn(info), resolve, ids, memory, lifetime,
    isShared: (row) => allowedDevice(row, info),
    isAsking: info.sources.agents.some(({ waiting }) => waiting), scope: JSON.stringify([settings.revision, info.devices.map(({ id }) => id)]) });

  async function currentRow(expected) {
    const next = await context.directory(settings, { tasks: tasks || expected.kind === "task" });
    if (!lifetime.current() || !allowedDevice(expected, next)) return null;
    if (expected.kind === "request") {
      // Failing to read it is no sign of a change. The reply checks again.
      const { rows, unread } = await requestsIn(next).of(expected);
      return unread.length ? expected : rows.find((row) => sameVoiceTarget(expected, row));
    }
    return selectRows(next, TARGET_KINDS, remembered).find((row) => sameVoiceTarget(expected, row));
  }

  async function currentTasks({ deviceId, id }) {
    const { taskLists } = await context.directory(settings, { tasks: true, first: { deviceId, projectId: id } });
    return taskLists.find(({ project }) => project.deviceId === deviceId && project.id === id)?.tasks ?? [];
  }

  return { ...info, ...requests, onScreen, opened, openTasks: tasksOpenWhileSpeaking(info.sources, openSince), currentTasks,
    /** The same, from what the app holds once the tasks of this project were read. */
    again: (project) => directoryFor(held, project),
    /** Whether the user went elsewhere since. */
    outdated: () => context.revision() !== revision,
    sharedSelection: () => sharedStill(held.selection, context),
    onlyProject: onlyProject(info, openSince),
    isId: (value) => isIssued(value, ids),
    scopeLabel, ids, describe, resolve, addressee, refuse, offering, currentRow, confirm,
    remember: (row) => rememberRow(remembered, row),
    choose: (found) => found.choices.length && found.choices.length <= MOST_BUTTONS ? preview({ title: "Choose what to open",
      choices: found.choices }, { ...lifetime, policyRevision: settings.revision }) : null,
  };
}

const resultText = Object.freeze({
  opened: "Opened", looked_up: "Looked up", answered: "Replied to", delivered: "Delivered to",
  queued: "Queued message to", verdict_queued: "Queued review verdict for", verdict_sent: "Sent review verdict for",
});

const failureText = Object.freeze({
  message_not_sent: "The message was not sent. You can ask again.",
  review_not_sent: "The review is saved but hasn't been sent. Open it to retry.",
  review_part_sent: "Some of the review's comments were sent, but the verdict wasn't. Open the review to retry.",
  stale: "The target or voice settings changed before Build could complete the action.",
});

const OUTCOME_UNKNOWN = "Voice action outcome unknown. Check before asking again.";

function report(plan, result) {
  if (result.error) {
    notifyError(`Voice action could not finish · ${plan.target}`, result.hint ?? failureText[result.error]);
  } else if (result.status === "filed") {
    notifySuccess(`Voice filed task #${result.number} · ${plan.target}`);
  } else if (result.status === "assigned") {
    notifySuccess(`Assigned ${plan.assigns} to ${plan.target}`);
  } else if (result.status === "status_changed") {
    notifyStatusChange(plan.target, result, plan.outcomes);
  } else if (result.status === "unknown" && plan.reportUnknown !== false) {
    notifyError(OUTCOME_UNKNOWN, plan.target);
  } else if (resultText[result.status] && plan.reportDone !== false) {
    notifySuccess(`${resultText[result.status]} ${plan.target}`);
  }
}

const reportLate = (plan) => notifyUnsettled(OUTCOME_UNKNOWN, plan.target);

/** Shown because the words may not be spoken: the user can be talking by now. */
function tell(text, detail) {
  notifyError(text, detail);
  voiceController.announce(readAloud(`${text}.`));
}
const reportStopped = (stopped) => {
  const { text, detail } = stopSummary(stopped);
  tell(text, detail);
};
const reportTooLong = () => tell("That needed more information than voice can hold at once",
  "Voice is still on. Ask for less at a time. Anything already changed or sent stays done.");
/** Only shown. The model would speak over what the user is saying, and it asks
 * them itself when it wants to change something. */
const reportMissed = () => notifyError("Build may have missed something you said", "If so, please say it again.");

const selectionItem = () => App.viewingContext.snapshot()?.items.find((item) =>
  item.kind === "selection" && !item.unsaved && !isDotenvPath(item.path));

const canReadSettings = (settings, selected) => settings?.enabled && !settings.policyPending && selected(settings);

function canShareOn(deviceId, settings) {
  return deviceId === settings.provider?.deviceId || settings.shareAcrossDevices;
}

function bindSelection(account, context, liveSession, selected) {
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
      if (!canReadSettings(settings, selected) || !stillHere(session, revision)) return;
      if (!canShareOn(deviceId, settings)) {
        notifyError("Voice can only share a selection from the inference device");
        return;
      }
      session.selection = { revision, deviceId, text: displayText(selection.text, 650) };
      notifySuccess(`Selection shared with voice on ${voiceDeviceName(settings.provider?.deviceId)}`);
    },
  });
}

export function mountBuildVoiceTools(account, selected = () => true) {
  // The live model may remember a previous answer even after every panel
  // has cleared. Retire that session together with its pending previews.
  const stopWatchingSpace = subscribeSpaceView(({ switched, removed }) => {
    if (switched || removed) voiceController.stop();
  });
  const context = createVoiceContext();
  const { preview, confirm } = createVoiceConfirmations(account);
  const filings = createVoiceFilingRecovery(account);
  const reconcile = (deviceId) => { void filings.reconcile(deviceId).catch(() => {}); };
  const stopReconciling = onBridgeGreeted(reconcile);
  reconcile();
  let session;
  const stopSelection = bindSelection(account, context, () => session, selected);
  const prepare = async (name, args, settings, lifetime) => {
    const held = session;
    if (!held || !lifetime.current() || !Object.hasOwn(toolPlans, name)) return { error: "unavailable" };
    const directory = await directoryFor({ context, settings, preview, confirm, lifetime, tasks: withTasks.has(name), ...held });
    return lifetime.current() ? toolPlans[name](args, directory, lifetime, account, filings) : { error: "stale" };
  };
  const handler = createBuildVoiceDispatch({ policy: (isCurrent) => createVoicePolicy({ account, isCurrent, selected }),
    prepare, preview, report, reportLate, revision: context.revision, definitions });
  const tools = async ({ signal }) => {
    const held = { ids: voiceTargetIds(), remembered: new Map(), memory: createRequestMemory() };
    session = held;
    signal.addEventListener("abort", () => { if (session === held) session = null; }, { once: true });
    const policy = createVoicePolicy({ account, isCurrent: () => !signal.aborted, selected });
    const offered = await policy.offered([...definitions.keys()]);
    return offered.map((name) => definitions.get(name));
  };
  /** Names the user lets voice look up without asking, and otherwise none. */
  const mapForModel = async ({ signal }) => {
    const policy = createVoicePolicy({ account, isCurrent: () => !signal.aborted, selected });
    const initial = await policy.check("get_context");
    if (initial.choice !== "always") return;
    const directory = await context.directory(initial.settings);
    const current = await policy.check("get_context");
    if (current.choice === "always" && current.revision === initial.revision
      && sharesDevices(directory.devices.map(({ id }) => id), current.settings)) return startingMap(directory);
  };
  voiceController.setToolCallHandler(handler, { tools, startingMap: mapForModel, onStopped: reportStopped, onResultsTooLong: reportTooLong, onSpeechMissed: reportMissed });
  return () => {
    session = null;
    voiceController.setToolCallHandler(null);
    stopWatchingSpace();
    context.dispose();
    stopReconciling();
    filings.dispose();
    stopSelection();
  };
}
