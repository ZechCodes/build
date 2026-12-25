// What the reader is told when an answer or a clear did not go through (#509):
// it never arrived, or the alert had already ended. A draft holds it as
// `unsent: { verb, at }` until the reader edits the answer or presses Done.
//
// No DOM, no app imports.

const HERE = Object.freeze({
  answer: Object.freeze({
    open: "Your answer wasn't sent. Try again.",
    answered: "This was already answered, so yours wasn't sent.",
    cleared: "This was already dismissed, so your answer wasn't sent.",
    withdrawn: "This was withdrawn, so your answer wasn't sent.",
  }),
  clear: Object.freeze({
    open: "This wasn't cleared. Try again.",
    answered: "This was already answered, so it wasn't cleared.",
    cleared: "This was already cleared.",
    withdrawn: "This was already withdrawn.",
  }),
});

const EARLIER = Object.freeze({
  answer: Object.freeze({
    open: "An earlier answer wasn't sent.",
    answered: "An earlier question was already answered, so yours wasn't sent.",
    cleared: "An earlier question was already dismissed, so your answer wasn't sent.",
    withdrawn: "An earlier question was withdrawn, so your answer wasn't sent.",
  }),
  clear: Object.freeze({
    open: "An earlier alert wasn't cleared.",
    answered: "An earlier question was already answered, so it wasn't cleared.",
    cleared: "An earlier alert was already cleared.",
    withdrawn: "An earlier alert was already withdrawn.",
  }),
});

const textIn = (words, { state }, unsent) => (unsent && words[unsent.verb][state]) || "";

/** On the alert itself. "" with nothing unsent. */
export const unsentText = (alert, unsent) => textIn(HERE, alert, unsent);

/** Beside another alert, for the `alerts` still waiting to be shown. */
export function waitingText(alerts, drafts) {
  if (alerts.length > 1) return `${alerts.length} earlier alerts need another look.`;
  return alerts.map((alert) => textIn(EARLIER, alert, drafts[alert.id].unsent)).join("");
}
