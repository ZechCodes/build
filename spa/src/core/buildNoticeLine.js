// What Build's own notices say when they are one line.
//
// The maintainer: "Agents receive 3 kinds of messages: from the user, from
// other agents, and notifications … notifications are a single line left
// aligned."
//
// A notification is written for the AGENT: the restart notice tells it to
// carry on and what not to trust, the reminder lists every task it still
// holds. All of that has to reach the agent, and none of it has to be on
// screen. So the body is kept, in full, behind a press, and the line leads
// with what happened (#630).
//
// The lines are derived from the body rather than from a field, because there
// is no field: Build writes these as prose (bridge/templates/messages). Every
// wording below reads one template. Anything else falls back to the body's own
// first sentence, which is always a true summary.
//
// Pure: no DOM, no app imports.

import { firstLine } from "./activityDigest.js";
import { markdownHtml } from "./markdown.js";
import { clockTime } from "./text.js";
import { actorName, capitalised, shownName } from "./trackerLineWords.js";

/** The first sentence of a body, which is what every notice leads with and is
 *  the honest fallback for one whose shape is unrecognised. */
function firstSentence(line) {
  const stop = line.indexOf(". ");
  return (stop === -1 ? line : line.slice(0, stop + 1)).trim();
}

/** The stamp in the body is an ISO instant; a reader wants a clock. */
function restarted({ at }) {
  const instant = Date.parse(at);
  return Number.isFinite(instant) ? `Build restarted at ${clockTime(instant)}` : "Build restarted";
}

const numbersIn = (text, pattern) => [...text.matchAll(pattern)].map(([, number]) => `#${number}`);

/** The list is the news; the instructions under it are for the agent. */
function stillOpen({ count, noun }, { body }) {
  const numbers = numbersIn(body, /^-\s*#(\d+)/gm).slice(0, 3);
  // Out of the count, not the list: the bridge lists only the first few.
  const rest = Number(count) - numbers.length;
  const listed = `${numbers.join(", ")}${numbers.length && rest > 0 ? ` and ${rest} more` : ""}`;
  return `${count} ${noun} still open${listed ? `: ${listed}` : ""}`;
}

/** Who a notice names, to the person reading: "the user" is them. */
const who = (name) => (name === "the user" ? "You" : capitalised(name));

/** The task a notice's place names, and nothing for a thread. */
const onTask = (source) => {
  const [number] = /^#\d+/.exec(source) || [];
  return number ? ` on ${number}` : "";
};

const agentCalled = (id, { agentLabels }) => shownName(actorName({ kind: "agent", agent_id: id }, { agentLabels }));

const VERDICTS = { approve: (task) => `${task} approved`, reject: (task) => `${task} rejected`, request_changes: (task) => `Changes requested on ${task}` };
const verdictGiven = ({ task, verdict }) => (VERDICTS[verdict] || (() => `Review verdict on ${task}`))(task);

const listed = (words, pattern) => (_, { body }) => `${words}: ${numbersIn(body, pattern).join(", ")}`;

/** Each notice Build writes: how its body reads, the kind its icon shows, and
 *  the line for it. The first that matches is the notice. */
const WORDINGS = [
  [/^Build restarted at (?<at>\S+)/, "restart", restarted],
  [/^(?<sender>.+?) posted in its thread, where .+? as its owner:\n+(?<said>[\s\S]*?)(?:\n+Tell the user only if they need it\.[^\n]*)?$/, "message",
    ({ sender, said }) => `${sender}: ${said}`],
  [/^(?<sender>.+?) is blocked, and this comes to you as its owner:\n+(?<said>[\s\S]*?)(?:\n+Unblock it with message_agent[^\n]*)?$/, "blocked",
    ({ sender, said }) => `${sender} is blocked: ${said}`],
  [/^(?<raiser>.+?) asks on (?<source>.+?), which is muted: (?<said>[\s\S]*?)\. You hold this ask \(/, "alert",
    ({ raiser, source, said }) => `${raiser} asks${onTask(source)}: ${said}`],
  [/^(?<raiser>.+?) reports on (?<source>.+?), which is muted: (?<said>[\s\S]*?)\. You hold this update \(/, "alert",
    ({ raiser, source, said }) => `${raiser}${onTask(source)}: ${said}`],
  [/^Your ask on (?<source>.+?) was answered by (?<resolver>.+?)\.\n[\s\S]*?\nAnswer: (?<answer>[\s\S]*)$/, "alert",
    ({ source, resolver, answer }) => `${who(resolver)} answered${onTask(source)}: ${answer}`],
  [/^(?<raiser>.+?)'s ask on (?<source>.+?) was answered by (?<resolver>.+?)\.\n[\s\S]*?\nAnswer: (?<answer>[\s\S]*)$/, "alert",
    ({ raiser, source, resolver, answer }) => `${who(resolver)} answered ${raiser}${onTask(source)}: ${answer}`],
  [/^Your ask on (?<source>.+?) was dismissed by (?<resolver>.+?)(?: without an answer)?: (?<said>[\s\S]*)$/, "alert",
    ({ source, resolver, said }) => `${who(resolver)} dismissed an ask${onTask(source)}: ${said}`],
  [/^(?<raiser>.+?)'s ask on (?<source>.+?) was dismissed by (?<resolver>.+?)(?: without an answer)?: (?<said>[\s\S]*)$/, "alert",
    ({ raiser, source, resolver, said }) => `${who(resolver)} dismissed ${raiser}'s ask${onTask(source)}: ${said}`],
  [/^No longer with you: (?<alerts>[\s\S]*?)\. Do not answer/, "alert", ({ alerts }) => `No longer held: ${alerts}`],
  [/^Over, after you passed them up: (?<alerts>[\s\S]*?)\. You have nothing/, "alert", ({ alerts }) => `Over: ${alerts}`],
  [/^You still hold: (?<alerts>[\s\S]*?)\. Answer the ones/, "alert", ({ alerts }) => `Still held: ${alerts}`],
  [/^(?<raiser>.+?) is no longer here, so this comes to you/, "message", ({ raiser }) => `${raiser} is no longer here`],
  [/^Agent assigned to (?<task>#\d+) unexpectedly went idle/, "idle", ({ task }) => `${task}'s agent went idle`],
  [/^Author of review (?<task>#\d+) unexpectedly went idle/, "idle", ({ task }) => `Review ${task}'s author went idle`],
  [/^Agent assigned to (?<task>#\d+) is unavailable/, "idle", ({ task }) => `${task}'s agent is unavailable`],
  [/^Author of review (?<task>#\d+) is unavailable/, "idle", ({ task }) => `Review ${task}'s author is unavailable`],
  [/^Task (?<task>#\d+) is blocking other work and has no assigned agent/, "idle", ({ task }) => `${task} blocks other work and has no agent`],
  [/^[^\n]*?task (?<task>#\d+) has no assigned agent/, "idle", ({ task }) => `${task} has no agent`],
  [/^Approved review (?<task>#\d+) is waiting to be merged/, "review", ({ task }) => `Review ${task} is ready to merge`],
  [/^Agent @agent:(?<id>\S+) failed while handling (?<task>#\d+): (?<why>[\s\S]*)$/, "failed",
    ({ id, task, why }, reading) => `${agentCalled(id, reading)} failed on ${task}: ${why}`],
  [/^Agent @agent:(?<id>\S+) failed: (?<why>[\s\S]*)$/, "failed", ({ id, why }, reading) => `${agentCalled(id, reading)} failed: ${why}`],
  [/^Your last turn failed with this provider error: (?<why>[\s\S]*?)\. Please continue/, "retry", ({ why }) => `Retrying after a provider error: ${why}`],
  [/^Retrying (?<harness>.+?) after its reported usage limit/, "retry", ({ harness }) => `Retrying ${harness} after its usage limit`],
  [/^[^\n]*?(?<count>\d+) Build (?<noun>tasks?) assigned to you (?:are|is) still open/, "held", stillOpen],
  [/^(?<count>\d+ stalled tasks?) — (?<task>#\d+[^\n]*)/, "idle", ({ count, task }) => `${count}: ${task}`],
  [/^(?<count>\d+ workspaces?) ha(?:s|ve) had no activity for (?<hours>\d+) hours/, "workspace", ({ count, hours }) => `${count} quiet for ${hours}+ hours`],
  [/^This workspace needs a name\./, "workspace", () => "This workspace needs a name"],
  [/^(?<revision>Revision \d+) is ready[.;][\s\S]*? on task (?<task>#\d+)\./, "review", ({ revision, task }) => `${revision} of ${task} is ready`],
  [/^(?<revision>Revision \d+) is ready[.;]/, "review", ({ revision }) => `${revision} is ready`],
  [/^(?<said>Revision \d+ couldn’t be sent to [\s\S]*)$/, "failed", ({ said }) => said],
  [/^Review (?<task>#\d+), revision \d+: (?<verdict>\w+)\./, "review", verdictGiven],
  [/^SUPERSEDED\. CURRENT STATUS: .+?; CURRENT REVISION: (?<revision>\d+)\./, "review", ({ revision }) => `Older verdict replaced by revision ${revision}`],
  [/^(?<said>Nobody received the verdict on revision \d+)/, "failed", ({ said }) => said],
  [/^All required sub-tasks of (?<task>#\d+) are done/, "task", ({ task }) => `${task}'s sub-tasks are done`],
  [/^(?<assigner>[^\n]+?) assigned you Build task (?<task>#\d+) — (?<title>[^\n]*)/, "task",
    ({ assigner, task, title }) => `${who(assigner)} assigned ${task}: ${title}`],
  [/^New comment \S+ on (?<task>#\d+) from (?<name>.+?) — /, "comment", ({ task, name }) => `${who(name)} commented on ${task}`],
  [/^The user commented \S+ on (?<task>#\d+);/, "comment", ({ task }) => `You commented on ${task}`],
  [/^Prerequisites closed without Done:/, "task", listed("Closed without Done", /^- #(\d+) — /gm)],
  [/^Prerequisite edges were removed:/, "task", listed("Prerequisites removed", /(?::|,) #(\d+) — /g)],
  [/^Task (?<task>#\d+) — [^\n]*(?:is unblocked|has no unresolved prerequisites|has none unresolved now)\./, "task", ({ task }) => `${task} unblocked`],
  [/^Task (?<task>#\d+) — [^\n]*is blocked again by prerequisites /, "blocked", ({ task }) => `${task} blocked`],
  [/^Task (?<task>#\d+) — [^\n]*could not be delivered:/, "failed", ({ task }) => `${task} couldn’t be delivered`],
  [/^A webhook for this agent arrived/, "webhook", () => "A webhook arrived"],
];

function wordingOf(body, reading) {
  for (const [pattern, kind, say] of WORDINGS) {
    const match = pattern.exec(body);
    if (match) return { text: say(match.groups || {}, { ...reading, body }), kind };
  }
  return { text: firstSentence(firstLine(body).trim()) || "Build sent a notice", kind: "notice" };
}

/** A notice about a task says which, even when its own words do not. */
const withTask = (text, task) =>
  (task?.number == null || numbersIn(text, /#(\d+)/g).includes(`#${task.number}`) ? text : `#${task.number}: ${text}`);

/**
 * One line for one of Build's notices, and the kind of notice it is.
 *
 * Recognised by what the body says, because that is all there is to go on.
 * Never blank, and never the whole of a page of instructions.
 */
export function buildNoticeLine(message, { agentLabels = {} } = {}) {
  const { text, kind } = wordingOf(String(message?.body || "").trim(), { agentLabels });
  return { text: withTask(markdownHtml(text, { mode: "plain" }), message?.from_task), kind };
}
