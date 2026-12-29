import { REQUEST_LIMITS } from "./requestLimits.js";

const DOING = [
  { statuses: ["filed"], verb: "filing", one: "task", many: "tasks" },
  { statuses: ["draft_saved"], verb: "saving", one: "task draft", many: "task drafts" },
  { statuses: ["status_changed"], verb: "making", one: "status change", many: "status changes" },
  { statuses: ["assigned"], verb: "assigning", one: "task", many: "tasks" },
  { statuses: ["delivered", "queued"], verb: "sending", one: "message", many: "messages" },
  { statuses: ["answered"], verb: "answering", one: "request", many: "requests" },
  { statuses: ["verdict_queued", "verdict_sent"], verb: "submitting", one: "review", many: "reviews" },
  { statuses: ["opened"], verb: "opening", one: "page", many: "pages" },
];

const WHY = Object.freeze({
  refusals: "Build refused what it tried several times in a row. Voice is still on, so you can ask again.",
  changes: `It reached the limit of ${REQUEST_LIMITS.changes} changes for one request. Voice is still on, so ask again for anything left.`,
  calls: "It took too many steps for one request. Voice is still on, so you can ask again.",
});

const counted = (count, { one, many }) => `${count} ${count === 1 ? one : many}`;
const listed = (parts) => [parts.slice(0, -1).join(", "), parts.at(-1)].filter(Boolean).join(" and ");

/** The words for a request that reached a limit: what it had done, and why it stopped. */
export function stopSummary({ limit, done }) {
  const count = (statuses) => done.filter((status) => statuses.includes(status)).length;
  const parts = DOING.filter(({ statuses }) => count(statuses))
    .map((kind) => `${kind.verb} ${counted(count(kind.statuses), kind)}`);
  const unconfirmed = count(["unknown"]);
  if (unconfirmed) parts.push(`trying ${counted(unconfirmed, { one: "change", many: "changes" })} that Build could not confirm`);
  return { text: parts.length ? `Voice stopped after ${listed(parts)}` : "Voice stopped without changing anything", detail: WHY[limit] };
}
