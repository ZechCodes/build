// Verdict confirmations explain the handoff; rejection also captures its reason.
import { confirmAction, confirmModalHtml } from "./confirm.js";
import { openModal } from "./modal.js";
import { fieldTraits } from "./fieldTraits.js";

export const reviewVerdictLabel = (verdict) => ({ approve: "Approve", request_changes: "Request changes", reject: "Reject" })[verdict];

function nextAction(verdict, author, handoff) {
  if (verdict === "reject") return `Nothing is merged. ${author} is told to stop. You can reopen later.`;
  if (verdict === "approve" && handoff) return `${author} is told it's approved and takes it forward (merge, deploy, …)`;
  return `${author} is told and continues.`;
}

function verdictSteps({ pending, summary, verdict, links, author, handoff }) {
  const steps = ["Post the pending comments and your verdict.", ...pending.map((body) => `Pending comment: ${body}`)];
  if (summary && verdict !== "reject") steps.push(`Summary: ${summary}`);
  if (links) steps.push(`Links included with the reason: ${links}`);
  return [...steps, nextAction(verdict, author, handoff)];
}

export async function confirmReviewVerdict({ verdict, revision, count, author = "The author", summary = "", handoff = false,
  pending = [], target = "", links = "", signal, scrollable = Boolean(signal) }) {
  const label = reviewVerdictLabel(verdict);
  const description = `Submit revision ${revision} with ${count} pending ${count === 1 ? "comment" : "comments"}.`;
  const options = { title: label, scrollable, confirmLabel: label, danger: verdict === "reject",
    intro: [target, description].filter(Boolean).join(" · "),
    actions: verdictSteps({ pending, summary, verdict, links, author, handoff }) };
  if (verdict !== "reject") return { confirmed: await confirmAction(options, { signal }) };
  return confirmReject(options, summary, signal);
}

function confirmReject(options, summary, signal) {
  if (signal?.aborted) return Promise.resolve({ confirmed: false });
  return new Promise((resolve) => {
    let answer = { confirmed: false };
    const { body, close, setVisible } = openModal({ dialogHtml: confirmModalHtml(options), scrimId: "confirm-scrim",
      trap: options.scrollable, initialFocus: "[data-confirm-cancel]",
      onClose: () => { signal?.removeEventListener("abort", abort); resolve(answer); } });
    const abort = () => { answer = { confirmed: false }; setVisible(false); void close(); };
    signal?.addEventListener("abort", abort, { once: true });
    const label = document.createElement("label");
    label.className = "create-label";
    label.innerHTML = `Reason (required)<textarea rows="3" required data-review-reject-reason ${fieldTraits("prose")} placeholder="Explain why this review should stop"></textarea>`;
    body.setAttribute("aria-label", options.title);
    const preview = body.querySelector(".confirm-preview-body");
    if (preview) preview.append(label);
    else body.insertBefore(label, body.querySelector("[data-confirm-ok]").parentElement);
    const reason = label.querySelector("textarea");
    const confirm = body.querySelector("[data-confirm-ok]");
    reason.value = summary;
    reason.oninput = () => { confirm.disabled = !reason.value.trim(); };
    reason.oninput();
    confirm.onclick = () => {
      if (!reason.value.trim()) return;
      answer = { confirmed: true, reason: reason.value.trim() };
      close();
    };
    body.querySelector("[data-confirm-cancel]").onclick = close;
    if (!preview) reason.focus();
  });
}
