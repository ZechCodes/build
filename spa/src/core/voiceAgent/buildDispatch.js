import { noticeInThisSpace } from "../spaceNotices.js";
import { sharesDevices } from "./context.js";
import { delivered, isNamed, namedAnswer } from "./delivery.js";
import { watchLateChange } from "./lateChange.js";
import { SHORT_BYTES, onItsOwn } from "./listAnswers.js";
import { voiceToolOnlyReads } from "./permissionRows.js";
import { refused } from "./refusals.js";
import { parseVoiceArguments, voiceToolUsage } from "./toolDefinitions.js";

const refusal = (error) => ({ error });
/** Names go to the model only where it may look things up without asking. A
 * plan's `packed` refuses with as many of them as there is room for, and `from`
 * are the devices they came from, for when the answer is delivered. */
async function refusalFrom(plan, gate, fit = onItsOwn) {
  const { choices = [], onShared, from = [], ...answer } = plan.packed ? await fit(plan.packed) : plan;
  const withoutChoices = namedAnswer(answer, () => answer, from);
  if (!choices.length) return withoutChoices;
  const shared = await gate.dispatch("get_context", () => { onShared?.(); return choices; });
  return shared.status === "ran" ? namedAnswer({ ...answer, choices: shared.value }, () => answer, from) : withoutChoices;
}

/** A plan that can't be carried out, as an answer. */
const refusalOf = (plan, ...rest) => isNamed(plan) ? plan : refusalFrom(plan ?? refusal("unavailable"), ...rest);

/** What the user approves of a lookup: the words they read, and the exact thing. */
const APPROVED = ["title", "target", "identity"];

const allowed = (check) => check.choice === "ask" || check.choice === "always";

function disallowed(permission, requestRevision) {
  if (!allowed(permission)) return refusal("denied");
  if (requestRevision !== undefined && requestRevision !== permission.revision) return refusal("stale");
  return null;
}

/** A lookup planned again once the user approved it, because what it finds can
 * change while they decide. It has to be the lookup they approved. */
async function lookupNow(plan, planNow) {
  const latest = await planNow();
  const same = latest?.execute && APPROVED.every((part) => latest[part] === plan[part]);
  return same ? latest.execute : refusal("stale");
}

/** A plan's `executeApproved` is for one that has to look again first, because
 * the user may have taken a while. */
async function chooseExecution({ call, plan, planNow, permission, asks, preview, owned, commit }) {
  if (asks && plan.confirm) return plan.confirm(commit, permission.revision);
  if (!asks) return plan.execute;
  const approved = await preview(plan, { ...owned, policyRevision: permission.revision });
  if (approved !== true) return refusal(approved === false ? "declined" : "stale");
  return voiceToolOnlyReads(call.name) ? lookupNow(plan, planNow) : plan.executeApproved ?? plan.execute;
}

async function selectExecution({ call, gate, permission, asks, owned, ...rest }) {
  const execute = await chooseExecution({ call, permission, asks, owned, ...rest });
  // A question leaves something to run only when the user pressed to approve it.
  // Approving a lookup says nothing about changes.
  if (asks && !voiceToolOnlyReads(call.name) && typeof execute === "function") owned.approved();
  if (execute?.error !== "declined") return execute;

  // A confirmation closes when its target or permission changes too. Only a
  // dismissal with the original authority still available is a decline.
  const latest = await gate.check(call.name);
  return owned.current() && latest.revision === permission.revision ? execute : refusal("stale");
}

async function runExecution(execute, commit, fit) {
  try { return await execute(commit, fit) ?? refusal("failed"); }
  catch { return refusal("failed"); }
}

/** No saved permission covers a change that nobody asked for, made while the
 * model speaks an update, or one asked for in words that were partly lost. */
function unfounded(call) {
  if (call.requestEvidence && call.incomplete) return refused("part_not_heard");
  if (voiceToolOnlyReads(call.name)) return null;
  if (call.unprompted) return refusal("user_must_ask");
  return call.incomplete ? refused("part_not_heard") : null;
}

/** Legacy voice asks again after an update until the app hears the user. V1
 * binds calls to their own request before applying the saved permission. */
const needsScreen = (call, permission) =>
  permission.choice === "ask" || (call.unheard && !call.requestEvidence && !voiceToolOnlyReads(call.name));

/** Changes of several things, each of which may have been sent for a call that
 * asked for the same. */
const IN_PIECES = new Set(["change_task_status"]);

/** Joins the calls for the same, before anything is read for this one, as its
 * time can run out meanwhile. */
function joinAlike({ name, request }, args, owned) {
  if (IN_PIECES.has(name)) request.alike([name, ...Object.entries(args).toSorted().flat()], owned);
}

/** Tells a repeat how the change ended before this call's answer waits for its
 * room, because that room waits for the repeat. */
const tellingFit = (tell, fit = onItsOwn) => (packed) => {
  const ended = packed(SHORT_BYTES);
  if (!ended.error) tell(ended);
  return fit(packed);
};

/** What an answer may name now, decided from one read of the settings. Only they
 * count: an answer can wait on after its own call is over. */
const tellingRules = (gate) => async (from) => {
  const { settings, choice } = await gate.check("get_context");
  const places = Boolean(settings) && sharesDevices(from, settings);
  return { places, names: places && choice === "always" };
};

/** Reading the screen answers with what is open by then, so going to another page
 * cuts short only the other calls. */
const READS_SCREEN = "get_context";

/** A plan's `change` identifies the effect within a spoken request. A repeat is
 * answered before anything is shown or sent again. */
export function createBuildVoiceDispatch({ policy, prepare, preview, report, reportLate, revision, definitions }) {
  return async (call, lifetime) => {
    const unasked = unfounded(call);
    if (unasked) return unasked;
    const args = parseVoiceArguments(call.name, call.arguments, definitions);
    if (!args) return { ...refusal("invalid_arguments"), hint: voiceToolUsage(call.name, call.arguments, definitions) };
    const showResult = noticeInThisSpace(report);
    const showLate = noticeInThisSpace(reportLate);
    const held = revision();
    const current = () => lifetime.isCurrent() && (call.name === READS_SCREEN || revision() === held);
    const owned = { ...lifetime, current, request: call.request, spokenSince: call.spokenSince, heardAt: call.heardAt,
      onPermission: call.onPermission };
    const gate = policy(current);
    const mayTell = tellingRules(policy());
    joinAlike(call, args, owned);
    const initial = await gate.check(call.name);
    const denied = disallowed(initial, call.requestPolicyRevision);
    if (denied) return denied;
    const planNow = () => prepare(call.name, args, initial.settings, owned);
    const plan = await planNow();
    if (!current()) return refusal("stale");
    if (!plan?.execute && !plan?.confirm) return delivered(await refusalOf(plan, gate, owned.fit), mayTell);
    const execute = (tell) => executePlan({ call, gate, plan, planNow, initial, preview,
      report: showResult, reportLate: showLate, owned, fit: tell ? tellingFit(tell, owned.fit) : owned.fit });
    return delivered(await (plan.change ? call.request.change([call.name, ...plan.change], execute, lifetime, plan) : execute()), mayTell);
  };
}

/** The page says how a change ended, in place of anything it said while nobody
 * knew. A refusal the model hears needs saying only to a user who was asked, but
 * no model hears how a change ended once its call was cut short. */
function tellPage({ plan, outcome, asked, takeBack, report, owned }) {
  if (takeBack && outcome.status === "unknown" && plan.reportUnknown !== false) return;
  takeBack?.();
  const unheard = owned.wasSent() && owned.signal.aborted;
  if (outcome.status || (outcome.error && (asked || unheard))) report(plan, outcome);
}

async function executePlan({ call, gate, plan, planNow, initial, preview, report, reportLate, owned, fit }) {
  const permission = await gate.check(call.name);
  if (!allowed(permission) || permission.revision !== initial.revision) return refusal("stale");
  const approval = permission.choice === "ask" ? permission.revision : undefined;
  const commit = async (effect) => {
    const decision = await gate.dispatch(call.name, (settings) =>
      settings.revision === permission.revision && owned.current() ? effect(settings) : refusal("stale"), approval);
    return decision.status === "ran" ? decision.value : refusal(decision.status);
  };
  const asks = needsScreen(call, permission);
  const execute = await selectExecution({ call, gate, plan, planNow, permission, asks, preview, owned, commit });
  if (typeof execute !== "function") return execute || refusal("cancelled");
  const stopWatching = watchLateChange(owned, () => reportLate(plan));
  const outcome = await runExecution(execute, commit, fit);
  tellPage({ plan, outcome, asked: asks, takeBack: stopWatching(), report, owned });
  return outcome;
}
