// ICE and the account usage cache carry the same issuer decision. Only
// known decisions and formatted timestamps ever reach the notice stack.
import { authenticatedAccountId } from "./accountIdentity.js";
import { notifyUpdate } from "./notify.js";
import { requestTurnReminder } from "./turnReminder.js";

const stamp = new Intl.DateTimeFormat("en-US", {
  timeZone: "UTC", dateStyle: "medium", timeStyle: "short", hourCycle: "h23",
});

function deadline(label, value) {
  const time = Date.parse(value);
  return Number.isFinite(time) ? ` ${label} ${stamp.format(time)} UTC.` : "";
}

const reasons = new Map([
  ["limit", "You’ve reached your monthly TURN limit."],
  ["global", "Build’s monthly TURN budget is exhausted."],
  ["stopped", "Build TURN is paused."],
  ["unavailable", "TURN usage unavailable."],
  ["retry", "Build couldn’t issue a TURN login."],
  ["rate", "Too many TURN requests."],
]);

const nearLimit = "You’ve used at least 80% of your monthly TURN allowance.";
const loginWarning = "At the limit, new TURN logins stop.";
const liveImpact = "Active TURN connections may drop within 10 minutes.";

function graceNotice(turn) {
  const pause = deadline("at", turn.pause_at);
  return `If usage updates stay delayed, new TURN logins will pause${pause || "."}`;
}

function turnReason(turn) {
  const reason = reasons.get(turn?.decision);
  if (!reason) return "";
  const when = ["limit", "global"].includes(turn.decision)
    ? deadline("Resets", turn.reset_at) : deadline("Retry after", turn.retry_at);
  return reason + when;
}

export function turnNoticeText(turn) {
  const decision = turn?.decision;
  if (decision === "grace") return `${turn.near_limit ? nearLimit + " " : ""}${graceNotice(turn)} ${liveImpact}`;
  if (decision === "incomplete") return "TURN usage is incomplete. Estimates may be low.";
  if (decision === "warning") return `${nearLimit} ${loginWarning} ${liveImpact}${deadline("Resets", turn.reset_at)}`;
  const reason = turnReason(turn);
  return reason ? `${reason} ${liveImpact} You can still use direct WebRTC and your own connections.` : "";
}

const detailViews = new Set();
let detail;
let expiry;

export function watchTurnDetails(paint) {
  detailViews.add(paint);
  return () => detailViews.delete(paint);
}

export function turnSummaryText(turn) {
  if (turn?.decision === "warning") return loginWarning;
  if (turn?.decision === "grace") return graceNotice(turn);
  return turn?.decision === "retry" ? "" : turnReason(turn);
}

export function turnDetailsText(turn) {
  if (detail && detail.account === authenticatedAccountId()) return detail.text;
  return turnNoticeText(turn);
}

// Provider retries only arrive on ICE. Cache their safe text for the two
// detail views, and clear it on recovery or at the scheduled retry.
function cacheDetail(account, turn) {
  clearTimeout(expiry);
  if (["retry", "incomplete"].includes(turn?.decision)) {
    const delay = turn.decision === "retry" ? Date.parse(turn.retry_at) - Date.now() : 300_000;
    detail = { account, text: turnNoticeText(turn) };
    expiry = setTimeout(() => cacheDetail(account), Number.isFinite(delay) ? delay : 30_000);
  } else if (detail) detail = null;
  else return;
  for (const paint of detailViews) paint();
}

function replaceNotice(account, decision) {
  if (last?.account === account && last.decision === decision) return;
  last?.dismiss?.();
  last = { account, decision };
}

let last;
let sequence = 0;

export function captureTurnNotice() {
  const account = authenticatedAccountId();
  const order = ++sequence;
  return (turn) => {
    if (!account || account !== authenticatedAccountId() || last?.order > order) return;
    cacheDetail(account, turn);
    replaceNotice(account, turn?.decision);
    last.order = order;
    const current = () => last.order === order && account === authenticatedAccountId();
    requestTurnReminder(account, turn, current, () => {
      last.dismiss?.();
      last.dismiss = notifyUpdate(turnNoticeText(turn));
      setTimeout(last.dismiss, 15_000);
    });
  };
}
