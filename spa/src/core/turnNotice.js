// ICE and the account usage cache carry the same issuer decision. Only
// known decisions and formatted timestamps ever reach the notice stack.
import { authenticatedAccountId } from "./accountIdentity.js";
import { notifyUpdate } from "./notify.js";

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
const liveImpact = "Active TURN connections may drop within 10 minutes.";

function graceNotice(turn) {
  const warning = turn.near_limit ? nearLimit + " " : "";
  const pause = deadline("at", turn.pause_at);
  return `${warning}If usage updates stay delayed, new TURN logins will pause${pause || "."} ${liveImpact}`;
}

export function turnNoticeText(turn) {
  const decision = turn?.decision;
  if (decision === "grace") return graceNotice(turn);
  if (decision === "incomplete") return "TURN usage is incomplete. Estimates may be low.";
  const reset = deadline("Resets", turn?.reset_at);
  if (decision === "warning") return `${nearLimit} At the limit, new TURN logins stop. ${liveImpact}${reset}`;
  const reason = reasons.get(decision);
  if (!reason) return "";
  const when = decision === "limit" || decision === "global" ? reset : deadline("Retry after", turn.retry_at);
  return `${reason}${when} ${liveImpact} You can still use direct WebRTC and your own connections.`;
}

let last;
let sequence = 0;

function recentlyShown(account, text) {
  return last?.account === account && text === last.text && Date.now() - last.at < 300_000;
}

// Concurrent dials can all see the same decision. Keep one short notice
// across them and leave the full explanation available in Insights.
export function captureTurnNotice() {
  const account = authenticatedAccountId();
  const order = ++sequence;
  return (turn) => {
    if (!account || account !== authenticatedAccountId() || last?.order > order) return;
    const text = turnNoticeText(turn);
    if (recentlyShown(account, text)) {
      last.order = order;
      return;
    }
    last?.dismiss?.();
    last = { account, text, order, at: Date.now() };
    if (text) {
      last.dismiss = notifyUpdate(text);
      setTimeout(last.dismiss, 15_000);
    }
  };
}
