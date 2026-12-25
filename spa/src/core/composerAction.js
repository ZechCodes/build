// What the composer's one primary button does. The order of the rules is the
// contract: a recording is always stopped before anything is sent, and the
// agent is only stopped when there is nothing of the user's to send.
//
// Viewing context is deliberately not an input. It rides along with a message;
// it is never a message by itself.

const SEND = Object.freeze({ action: "send", label: "Send message", disabled: false });

const RULES = [
  [({ voice }) => voice === "requesting", { ...SEND, disabled: true }],
  [({ voice }) => voice === "recording", { action: "stop-recording", label: "Stop recording", disabled: false }],
  // Its text is on its way to the field, or could not be made.
  [({ voice }) => voice === "transcribing" || voice === "failed", { ...SEND, disabled: true }],
  // Kept for playback, but its recipient cannot listen.
  [({ voice, voiceBlocked }) => voice === "ready" && voiceBlocked, { ...SEND, disabled: true }],
  [({ voice, hasText, hasAttachments }) => voice === "ready" || hasText || hasAttachments, SEND],
  [({ agentRunning }) => agentRunning, { action: "stop-agent", label: "Stop agent", disabled: false }],
  [() => true, { ...SEND, disabled: true }],
];

export const primaryAction = (state) => RULES.find(([applies]) => applies(state))[1];
