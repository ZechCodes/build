// The status line on the message that raised the alert. Only an answer
// has a second, navigable row in the conversation.

import { alertSnoozes, currentAlert, isResolving } from "./alertStore.js";
import { endingText, heldByUser, isAsk, isOpen, resolutionWords } from "./alertModel.js";
import { esc } from "./text.js";
import "../styles/alerts.css";

/** `alert` is the record's own field, or nothing. `nameOf(agentId)` names an
 *  agent as the surface does. */
export function alertOutcomeHtml(deviceId, alert, nameOf) {
  if (!alert) return "";
  const now = currentAlert(deviceId, alert);
  if (isOpen(now)) return heldByUser(now) ? openMarkHtml(now, alertSnoozes(deviceId, now).length > 0) : "";
  const ending = endingText(now, nameOf);
  if (!ending) return "";
  const words = resolutionWords(now);
  if (isAsk(now) && now.state === "answered" && now.resolution) return answerLink(deviceId, now, words);
  return `<p class="alert-outcome" data-alert-outcome="${esc(now.id)}"><span class="alert-outcome-by">${esc(ending)}${words ? ":" : ""}</span>${words ? ` ${esc(words)}` : ""}</p>`;
}

function openMarkHtml(alert, snoozed) {
  const ask = isAsk(alert);
  const kind = ask ? "Question" : "Update";
  const tone = snoozed ? "" : (ask ? " alert-ask" : " alert-update");
  return `<p class="alert-message-mark${snoozed ? " is-snoozed" : ""}" data-alert-message-mark>
    <span class="alert-mark${tone}" aria-hidden="true">${ask ? "?" : "!"}</span>
    <span>${kind}${snoozed ? " · Snoozed" : ""}</span>
  </p>`;
}

function answerLink(deviceId, alert, words) {
  const label = isResolving(deviceId, alert.id) && !alert.resolution.at ? "Sending…" : "Answered";
  const id = esc(alert.id);
  return `<button type="button" class="alert-outcome" data-alert-outcome="${id}" data-answer-jump="${id}">${label}${words ? ` · ${esc(words)}` : ""}</button>`;
}
