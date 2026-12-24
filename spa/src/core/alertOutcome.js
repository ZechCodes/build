// How an alert ended, under the message or comment that raised it (#425). An
// answer on a task is never a comment, so this line is where it stays in
// history. An open alert has none: the panel above the composer shows it.

import { currentAlert } from "./alertStore.js";
import { endingText, resolutionWords } from "./alertModel.js";
import { esc } from "./text.js";
import "../styles/alerts.css";

/** `alert` is the record's own field, or nothing. `nameOf(agentId)` names an
 *  agent as the surface does. */
export function alertOutcomeHtml(deviceId, alert, nameOf) {
  if (!alert) return "";
  const now = currentAlert(deviceId, alert);
  const ending = endingText(now, nameOf);
  if (!ending) return "";
  const words = resolutionWords(now);
  return `<p class="alert-outcome" data-alert-outcome="${esc(now.id)}"><span class="alert-outcome-by">${esc(ending)}${words ? ":" : ""}</span>${words ? ` ${esc(words)}` : ""}</p>`;
}
