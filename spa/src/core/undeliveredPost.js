// A message the reader sent that the bridge did not confirm (#211).
//
// Its head says what went wrong instead of who spoke and when: the send has
// not happened yet, so there is no time to give it. The issue is said there
// and nowhere else on the row.

import { esc } from "./text.js";
import { ICON_TRIANGLE_ALERT } from "./icons.js";
import { isVoiceMessage } from "./voiceRecorder.js";

const DELIVERY_ISSUES = {
  uncertain: { label: "Delivery uncertain", description: "Message delivery is uncertain" },
  failed: { label: "Delivery failed", description: "Message delivery failed" },
};

export const hasDeliveryIssue = (message) => Object.hasOwn(DELIVERY_ISSUES, message?.delivery_status ?? "");

/** The icon and issue that stand where the avatar, name and time would. */
export function deliveryIssueHeadHtml({ delivery_status: status }) {
  const { label, description } = DELIVERY_ISSUES[status];
  return `<span class="chat-issue-icon ${esc(status)}" aria-hidden="true">${ICON_TRIANGLE_ALERT}</span>
    <header class="chat-msg-head"><span class="chat-issue delivery-status ${esc(status)}" data-delivery-status="${esc(status)}" role="status" aria-label="${esc(description)}">${esc(label)}</span></header>`;
}

const actionButton = (action, label) =>
  `<button type="button" class="thread-post-action" data-thread-post-action="${action}">${label}</button>`;

const retryLabel = (message, canRetry) => {
  if (message.legacy_post === "check") return "Check delivery";
  return canRetry ? "Retry" : "";
};

/** Whether the bridge took a recording and cannot say if the agent got it. The
 *  row is history and stays, and the recording can still be copied to the
 *  draft (#295). */
export const isUnconfirmedRecording = (message) => message?.delivery_status === "uncertain"
  && Boolean(message.attachments?.some(isVoiceMessage));

const MAY_HAVE_ARRIVED = '<span class="thread-post-note">The agent may already have received this recording.</span>';

/** Copy to draft, for a recording the bridge numbered but cannot confirm.
 *  Nothing is sent until the reader presses Send. */
export const unconfirmedRecordingActionsHtml = (message) =>
  `<div class="thread-post-actions" role="group" aria-label="Unconfirmed recording actions" data-thread-local-post="${
    esc(message.operation_id || "")}" data-thread-failed-sequence="${esc(message.sequence)}">${
    MAY_HAVE_ARRIVED}${actionButton("edit-failed", "Copy to draft")}</div>`;

/** Retry, Edit and Dismiss. A row with a sequence is on the bridge, so it is
 *  named by that and never sent again from here. */
export function undeliveredPostActionsHtml(message, { canRetry }) {
  const accepted = message.sequence != null;
  const sequence = accepted ? ` data-thread-failed-sequence="${esc(message.sequence)}"` : "";
  const retry = accepted ? "" : retryLabel(message, canRetry);
  return `<div class="thread-post-actions" role="group" aria-label="Undelivered message actions" data-thread-local-post="${esc(message.operation_id || "")}"${sequence}>${
    isUnconfirmedRecording(message) ? MAY_HAVE_ARRIVED : ""}${
    message.retired_post_thread_id ? '<span class="thread-post-note">From an earlier conversation.</span>' : ""}${
    retry ? actionButton("retry", retry) : ""}${actionButton("edit-failed", "Edit")}${actionButton("dismiss-failed", "Dismiss")}</div>`;
}
