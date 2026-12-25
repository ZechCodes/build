// What the composer's one primary button does. The order of the rules is the
// contract: nothing is sent, and no agent stopped, while a recording is under
// way, and the agent is only stopped when there is nothing of the user's to
// send. A recording has its own Stop (composerVoice.js), so there is never a
// second one here.
//
// Viewing context is deliberately not an input. It rides along with a message;
// it is never a message by itself.

const SEND = Object.freeze({ action: "send", label: "Send message", disabled: false });

const RULES = [
  [({ voice }) => voice === "requesting" || voice === "recording", { ...SEND, disabled: true }],
  // Its text is on its way to the field, or could not be made.
  [({ voice }) => voice === "transcribing" || voice === "failed", { ...SEND, disabled: true }],
  // Kept for playback, but its recipient cannot listen.
  [({ voice, voiceBlocked }) => voice === "ready" && voiceBlocked, { ...SEND, disabled: true }],
  [({ voice, hasText, hasAttachments }) => voice === "ready" || hasText || hasAttachments, SEND],
  [({ agentRunning }) => agentRunning, { action: "stop-agent", label: "Stop agent", disabled: false }],
  [() => true, { ...SEND, disabled: true }],
];

export const primaryAction = (state) => RULES.find(([applies]) => applies(state))[1];
