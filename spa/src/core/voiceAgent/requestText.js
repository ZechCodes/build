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

/** Whether only an alert's own line is at hand. It is one line of a message, or
 * a line about it, and nothing in it says what the message goes on to ask. */
export const lacksOriginal = ({ alert, body }) => Boolean(alert) && typeof body !== "string";

/** The line that asks, then the message it was raised with, once. */
export function wholeText({ text, body }) {
  if (!body) return text;
  return body.includes(text) ? body : `${text}\n\n${body}`;
}

/** Whether there is room for all of it. */
export const fitsWhole = (row) => bytesAsRead([wholeText(row), optionsOf(row)]) <= WHOLE_BYTES;

/** Whether its text is no longer than what a list gives of any request. */
export const fitsBriefly = (row) => displayText(wholeText(row), LISTED_BYTES) === wholeText(row);

/** A request in a list, where many share the room. */
export function listedRequest(row) {
  const options = optionsOf(row);
  const fits = fitsBriefly(row) && bytesAsRead(options) <= LISTED_BYTES;
  return fits && !lacksOriginal(row) ? { request: wholeText(row), ...options } : cutTo(row.text, LISTED_BYTES);
}

/** A request the user is looking at, `whole` or its first words. Its options are
 * on screen by their labels, so they are always all there. */
export const shownRequest = (row, whole) => ({
  ...(whole && !lacksOriginal(row) && fitsWhole(row) ? { request: wholeText(row) } : cutTo(row.text, LISTED_BYTES)), ...optionsOf(row) });

/** A request the user asked to hear. */
export function wholeRequest(row) {
  const given = fitsWhole(row) && !lacksOriginal(row) ? { request: wholeText(row) } : cutTo(wholeText(row), START_BYTES);
  return { ...given, ...optionsOf(row) };
}

const UNREAD = "Build could not read the message that a request marked request_cut comes from. The user has to open it in Build to answer it.";
const TOO_LONG = "A request marked request_cut is too long for voice to read out whole. The user has to open it in Build to answer it.";

/** Why requests that were read out are still cut, and what to do about it. */
export const notesOnCut = (rows) => [
  rows.some(lacksOriginal) && UNREAD,
  rows.some((row) => !lacksOriginal(row) && !fitsWhole(row)) && TOO_LONG,
].filter(Boolean);
