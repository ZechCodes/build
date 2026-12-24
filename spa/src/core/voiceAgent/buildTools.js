import { App } from "../../appState.js";
import { isDotenvPath } from "../secrets.js";
import { bindVoiceSelectionSharing } from "./selectionShare.js";
import { readVoiceSettings } from "./settings.js";
import { onBridgeGreeted } from "../changeEvents.js";
import { createVoiceFilingRecovery, taskFilingPlan } from "./filing.js";
import { ACTION_TOOL_PLANS } from "./actionTools.js";
import { notifyError, notifySuccess } from "../notify.js";
import { createBuildVoiceDispatch } from "./buildDispatch.js";
import { createVoiceContext, openWhileSpeaking, voiceDeviceName } from "./context.js";
import { voiceController } from "./controller.js";
import { displayText } from "./displayText.js";
import { NAVIGATION_TOOL_PLANS } from "./navigationTools.js";
import { pendingRequests } from "./pendingRequests.js";
import { createVoicePolicy } from "./policy.js";
import { READ_TOOL_PLANS } from "./readTools.js";
import { pointedKinds, resolveVoiceTarget, sameVoiceTarget, voiceTargetRefusal } from "./resolve.js";
import { startingMap } from "./startingMap.js";
import { voiceTargetIds } from "./targetIds.js";
import { createVoiceConfirmations } from "./toolPreview.js";
import { VOICE_TOOLS } from "./toolDefinitions.js";
import { publicRow } from "./voiceRows.js";

const toolPlans = { ...READ_TOOL_PLANS, ...NAVIGATION_TOOL_PLANS, ...ACTION_TOOL_PLANS,
  create_task(args, directory, lifetime, account, filings) {
    const found = directory.resolve(args.project, ["projects"], { orOpen: true, live: true });
    return found.row ? taskFilingPlan(args, found.row, directory, lifetime, account, filings) : directory.refuse(found);
  },
};
const definitions = new Map(VOICE_TOOLS.map((tool) => [tool.name, tool]));
const withTasks = new Set(["get_context", "list_agents", "find_tasks", "status", "read_task",
  "read_review", "list_requests", "navigate", "open_request", "answer_request", "submit_verdict"]);

const TARGET_KINDS = Object.freeze(["projects", "workspaces", "tasks", "agents"]);
/** Kinds whose whole list has a place in the refusal when no name matches. */
const PLACE_KINDS = Object.freeze(["projects", "environments", "devices"]);
const MOST_BUTTONS = 8;
/** Why "this one" is unsure, for each kind it can point at. */
const OPEN_CHANGED = Object.freeze({ agents: "open_chat_changed", projects: "open_project_changed" });

const cover = (kind, info) => info.unloaded[kind].length === 0 && (kind !== "tasks" || info.projectsWithoutTasks === 0);

const notRead = Object.freeze({ code: "request_not_read", kinds: ["requests"], choices: [] });

const allowedDevice = (row, info) => info.devices.some(({ id }) => id === row.target.deviceId);

function selectRows(info, kinds, remembered) {
  const rows = kinds.flatMap((kind) => info.sources[kind]);
  if (!kinds.includes("tasks")) return rows;
  const projects = new Set(info.sources.projects.map(({ target }) => JSON.stringify([target.deviceId, target.projectId])));
  const extra = [...remembered.values()].filter(({ target }) => projects.has(JSON.stringify([target.deviceId, target.projectId])));
  return [...rows, ...extra.filter((row) => !rows.some((listed) => sameVoiceTarget(listed, row)))];
}

async function directoryFor({ context, settings, ids, remembered, preview, confirm, lifetime, tasks }) {
  const info = await context.directory(settings, { tasks });
  const requestsIn = (found) => pendingRequests({ taskRows: selectRows(found, ["tasks"], remembered), taskLists: found.taskLists, lifetime });
  const pending = requestsIn(info);
  const requests = () => pending.all().then(({ rows }) => rows);
  const unreadRequests = () => pending.all().then(({ unread }) => unread);
  const describe = (row) => publicRow(row, ids);
  const { open: onScreen, unsure } = openWhileSpeaking(info.sources, context.openSince(lifetime.spokenSince));
  const scopeLabel = settings.shareAcrossDevices ? "Paired devices" : voiceDeviceName(settings.provider?.deviceId);

  /** `orOpen` lets a request that names nothing, or says "this project", mean
   * what is open on screen. `live` leaves archived projects out. `within` keeps
   * only rows in a place already named. */
  function resolve(value, kinds, { within = () => true, orOpen = false, live = false } = {}) {
    const usable = (row) => within(row) && !(live && row.target.archived);
    const pointed = value ? pointedKinds(value, kinds) : kinds;
    const rows = selectRows(info, kinds, remembered).filter(usable);
    const possible = orOpen && pointed.length === 1 && unsure[pointed[0]];
    if (possible) return { code: OPEN_CHANGED[pointed[0]], kinds, rows, choices: possible.filter(usable) };
    const shown = orOpen ? onScreen : {};
    const open = pointed.map((kind) => shown[kind]).find((row) => row && usable(row));
    const complete = kinds.every((kind) => cover(kind, info));
    const found = resolveVoiceTarget(value, { rows, kinds, complete, ids, open, pointing: pointed.length > 0 });
    return { ...found, kinds, rows };
  }

  /** "This agent" has to be said. Nothing else about the screen says who a
   * message is for. */
  const addressee = (value) => resolve(value, ["agents"], { orOpen: pointedKinds(value, ["agents"]).length > 0 });

  function refuse({ kinds, rows, ...found }) {
    const everyName = !found.choices.length && found.code !== "stale" && found.code !== "wrong_kind" && PLACE_KINDS.includes(kinds[0]);
    return voiceTargetRefusal({ ...found, choices: (everyName ? rows : found.choices).map(describe) }, kinds);
  }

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

  /** A request is named by its ID or its task. A task with several pending
   * requests never picks one. */
  async function request(value, options) {
    if (ids.issued(value) && ids.kindOf(value) === "request") {
      const { rows, unread } = await pending.of(ids.rowOf(value));
      return unread.length ? notRead : { ...resolveVoiceTarget(value, { rows, kinds: ["requests"], ids }), kinds: ["requests"] };
    }
    const task = resolve(value, ["tasks"], options);
    if (!task.row) return task;
    const { rows, unread } = await pending.of(task.row);
    if (unread.length) return notRead;
    if (rows.length === 1) return { row: rows[0] };
    return { code: rows.length ? "ambiguous" : "request_unavailable", kinds: ["requests"], choices: rows };
  }

  return { ...info, onScreen, unsure, scopeLabel, describe, resolve, addressee, refuse, currentRow, requests, unreadRequests, request, confirm,
    remember: (row) => remembered.set(row.key, row),
    choose: (found) => found.choices.length && found.choices.length <= MOST_BUTTONS ? preview({ title: "Choose what to open", target: "Select the destination for this voice request.",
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
    const held = { ids: voiceTargetIds(), remembered: new Map(), revision: context.revision() };
    session = held;
    signal.addEventListener("abort", () => { if (session === held) session = null; }, { once: true });
    const policy = createVoicePolicy({ account, isCurrent: () => !signal.aborted });
    const offered = await policy.offered([...definitions.keys()]);
    return offered.map((name) => definitions.get(name));
  };
  /** Names the user lets voice look up without asking, and otherwise none. */
  const mapForModel = async ({ signal }) => {
    const policy = createVoicePolicy({ account, isCurrent: () => !signal.aborted });
    const { value } = await policy.dispatch("get_context", async (settings) => startingMap(await context.directory(settings)));
    return value;
  };
  voiceController.setToolCallHandler(handler, { tools, startingMap: mapForModel });
  return () => {
    session = null;
    voiceController.setToolCallHandler(null);
    context.dispose();
    stopReconciling();
    filings.dispose();
    stopSelection();
  };
}
