import { chatTaskNoticeOf } from "./trackerNotice.js";
import { threadTaskEvents } from "./threadTaskEvents.js";

// The two switches only affect how we read the cached thread. The same items
// and digests are available when the reader changes either switch.
const everything = { activity: true, otherAgents: true };
const dialogue = { activity: false, otherAgents: false };

export const defaultDetail = (kind) => kind === "project" ? dialogue : everything;

// Keep the old values at the storage boundary. A browser that only understands
// levels can still reach every row in a conversation using compact messages.
const legacy = { all: everything, messages: { activity: false, otherAgents: true }, agent: dialogue };

export function detailFromRecord(record) {
  const { activity, otherAgents, level } = record || {};
  if (typeof activity === "boolean" && typeof otherAgents === "boolean") return { activity, otherAgents };
  return Object.hasOwn(legacy, level) ? legacy[level] : null;
}

export function detailToRecord({ activity, otherAgents }) {
  const level = activity ? "all" : otherAgents ? "messages" : "agent";
  return { activity, otherAgents, level };
}

// The fresh conversation chooser has one select for the pair of switches.
export const freshDetailOptions = [
  { value: "all", label: "All", detail: everything },
  { value: "compact", label: "Activity with compact messages", detail: { activity: true, otherAgents: false } },
  { value: "messages", label: "Messages", detail: legacy.messages },
  { value: "agent", label: "Agent replies", detail: dialogue },
];

const switches = [
  { key: "activity", label: "Activity" },
  { key: "otherAgents", label: "Messages with other agents" },
];

export function detailMenuGroup(detail) {
  const options = switches.map(({ key, label }) => ({
    id: `detail:${key}`, label, switch: true, selected: detail[key],
  }));
  return { id: "detail", label: "Detail", options };
}

export function toggledDetail(detail, optionId) {
  const setting = switches.find(({ key }) => optionId === `detail:${key}`);
  return setting ? { ...detail, [setting.key]: !detail[setting.key] } : null;
}

// An action or notice can name another agent too. Its existing task or Build
// line takes precedence over the sender, even when both switches are off.
function correspondence(message) {
  return Boolean((message?.from_agent || message?.sent_to) && !message.task_action
    && !message.from_build && !chatTaskNoticeOf(message));
}

export function compactAgentMessage(item, detail) {
  if (!detail?.activity || detail.otherAgents || item?.type !== "message") return false;
  const message = item.data;
  return correspondence(message) && !message.alert && !message.options?.length;
}

export function itemIsShownAt(item, detail) {
  return detail.activity || (item?.type === "message" && (detail.otherAgents || !correspondence(item.data)));
}

export function itemsAtDetailLevel(items, detail) {
  const held = items || [];
  return detail.activity ? held : held.filter((item) => itemIsShownAt(item, detail));
}

// Bridge digests only count activity. Compact messages count once from their
// held rows, alongside task actions and notices outside those spans.
export const digestsAtDetailLevel = (digests, detail) => detail.activity ? digests : [];

/// How far the reader has read, with the items the switches hide folded back in.
///
/// `readThroughSequence` (core/thread.js) can only ask the rows that were
/// DRAWN, so an item the view hides leaves nothing to scroll past and the
/// daemon's cursor would stall under it for good: a conversation whose tail is
/// activity would keep its unread badge however far the reader scrolled.
///
/// A hidden item is read once the reader has read past where it WOULD have
/// been, which is the last drawn row above it. So from the row the viewport
/// reached, every hidden item that follows counts as read too — up to the first
/// drawn row that has NOT been reached, which is where reading honestly stops.
///
/// A duplicate task delivery follows the same rule as a hidden item. Its
/// earlier row has been reached by the time this walk can read its sequence.
///
/// 0 is the daemon's word for "never read", so it absorbs nothing.
export function readThroughHiddenItems(read, items, detail) {
  if (!read) return read;
  const { duplicateOf } = threadTaskEvents(itemsAtDetailLevel(items, detail));
  let reached = read;
  for (const item of items || []) {
    const sequence = Number(item?.data?.sequence);
    if (!Number.isFinite(sequence) || sequence <= reached) continue;
    if (itemIsShownAt(item, detail) && !duplicateOf.has(sequence)) return reached;
    reached = sequence;
  }
  return reached;
}
