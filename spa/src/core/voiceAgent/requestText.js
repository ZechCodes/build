// How much of a request the model is given. An answer goes only to a request the
// user heard whole, so a shortened one always says so.
import { displayText } from "./displayText.js";
import { bytesAsRead } from "./listAnswers.js";

const LISTED_BYTES = 160;
/** With the names around it, a request this long still fits in one answer. */
const WHOLE_BYTES = 3000;
/** Enough of a longer one to say what it is about. */
const START_BYTES = 480;

function upTo(text, limit) {
  const request = displayText(text, limit);
  return { request, ...(request !== text && { request_cut: true }) };
}

/** Whether voice can be given all of it. */
export const fitsWhole = (text) => bytesAsRead(text) <= WHOLE_BYTES;

/** A request in a list, where many share the room. */
export const listedRequest = (text) => upTo(text, LISTED_BYTES);

/** A request the user asked to hear. */
export const wholeRequest = (text) => fitsWhole(text) ? { request: text } : upTo(text, START_BYTES);
