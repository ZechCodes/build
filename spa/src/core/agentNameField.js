// The limits on an agent's name, shown beside every input that takes one.
//
// The note is one line that never changes height: the limits on the left, which
// turn into what is wrong, and the count on the right. Nothing here cuts what
// was typed. A name over the limit stays in the field to be edited, and the
// form around it asks `agentNameRefusal` (core/agentName.js) before it sends.

import "../styles/agentNameField.css";
import { esc } from "./text.js";
import { AGENT_NAME_LIMITS, agentNameLength, agentNameRefusal } from "./agentName.js";

const LIMITS_TEXT = `${AGENT_NAME_LIMITS.min}–${AGENT_NAME_LIMITS.max} characters`;

const verdictText = (value) => agentNameRefusal(value) || LIMITS_TEXT;
const countText = (value) => `${agentNameLength(value)} of ${AGENT_NAME_LIMITS.max}`;
const isRefused = (value) => String(Boolean(agentNameRefusal(value)));

const verdictId = (id) => `${id}-limits`;
const countId = (id) => `${id}-count`;

/** The attributes of a name input that its note depends on. */
export const agentNameInputAttributes = (id, value) =>
  `id="${esc(id)}" value="${esc(value)}" aria-describedby="${esc(verdictId(id))} ${esc(countId(id))}" aria-invalid="${isRefused(value)}"`;

/** The note under the input `id`. Only the verdict is a live region, so a
 *  screen reader hears it change and not every count. */
export const agentNameNoteHtml = (id, value) => `<p class="agent-name-note" data-refused="${isRefused(value)}">
    <span id="${esc(verdictId(id))}" role="status">${esc(verdictText(value))}</span>
    <span id="${esc(countId(id))}" class="agent-name-count">${esc(countText(value))}</span>
  </p>`;

const setText = (node, text) => {
  if (node && node.textContent !== text) node.textContent = text;
};

/** A save refusal uses the same live region until the next edit. */
export function showAgentNameError(input, message) {
  const verdict = input.getRootNode().querySelector(`#${verdictId(input.id)}`);
  input.setAttribute("aria-invalid", "true");
  verdict.parentElement.dataset.refused = "true";
  setText(verdict, message);
}

function paintNote({ currentTarget: input }) {
  const within = input.getRootNode();
  input.setAttribute("aria-invalid", isRefused(input.value));
  const verdict = within.querySelector(`#${verdictId(input.id)}`);
  verdict.parentElement.dataset.refused = isRefused(input.value);
  setText(verdict, verdictText(input.value));
  setText(within.querySelector(`#${countId(input.id)}`), countText(input.value));
}

/** Keep the note on what the input says. Wiring the same input again is safe. */
export function wireAgentNameField(input) {
  input.addEventListener("input", paintNote);
}
