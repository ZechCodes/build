/** The kinds of update the voice agent can speak, most urgent first. */
export const SPOKEN_UPDATE_ROWS = Object.freeze([
  Object.freeze({ key: "decision", label: "Approval requests" }),
  Object.freeze({ key: "blocker", label: "Blocked and failed work" }),
  Object.freeze({ key: "review", label: "Ready for review" }),
  Object.freeze({ key: "finished", label: "Finished work" }),
]);

export const SPOKEN_UPDATE_CHOICES = Object.freeze({ spoken: "Spoken", off: "Off" });

/** Voice only speaks while the user has it running, so updates start on. A
 *  value this version cannot read stays quiet. */
export const spokenUpdateChoices = (saved) => Object.fromEntries(SPOKEN_UPDATE_ROWS.map(({ key }) =>
  [key, (saved?.[key] ?? "spoken") === "spoken" ? "spoken" : "off"]));

/** Only the readable choices in an edit. */
export const validSpokenUpdates = (values) => Object.fromEntries(SPOKEN_UPDATE_ROWS
  .filter(({ key }) => typeof values?.[key] === "string" && Object.hasOwn(SPOKEN_UPDATE_CHOICES, values[key]))
  .map(({ key }) => [key, values[key]]));
