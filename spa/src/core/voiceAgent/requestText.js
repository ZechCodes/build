// How much of a request the model is given. An answer goes only to a request the
// user heard whole, so a shortened one always says so.
import { displayText } from "./displayText.js";
import { bytesAsRead } from "./listAnswers.js";

const LISTED_BYTES = 160;
/** With the names around it, a request this long still fits in one answer. */
const WHOLE_BYTES = 3000;
/** Enough of a longer one to say what it is about. */
const START_BYTES = 480;

const optionsOf = ({ options, choose }) => options ? { options, choose } : {};
const cutTo = (text, limit) => ({ request: displayText(text, limit), request_cut: true });

/** The line that asks, then the message it was raised with, once. */
function wholeText({ text, body }) {
  if (!body) return text;
  return body.includes(text) ? body : `${text}\n\n${body}`;
}

/** Whether voice can be given all of it. */
export const fitsWhole = (row) => bytesAsRead([wholeText(row), optionsOf(row)]) <= WHOLE_BYTES;

/** A request in a list, where many share the room. */
export function listedRequest(row) {
  const options = optionsOf(row);
  const fits = displayText(row.text, LISTED_BYTES) === row.text && bytesAsRead(options) <= LISTED_BYTES;
  return fits && !row.mayBeCut ? { request: row.text, ...options } : cutTo(row.text, LISTED_BYTES);
}

/** A request the user asked to hear. When its message is too long, the line
 * that asks is still the whole question, unless that line may be cut too. */
export function wholeRequest(row) {
  const isWhole = row.body || !row.mayBeCut;
  if (fitsWhole(row)) return { request: wholeText(row), ...optionsOf(row), ...(!isWhole && { request_cut: true }) };
  if (row.body && !row.mayBeCut) return { request: row.text, ...optionsOf(row), message_start: displayText(row.body, START_BYTES) };
  return { ...cutTo(wholeText(row), START_BYTES), ...optionsOf(row) };
}
