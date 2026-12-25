import { describe, expect, it } from "vitest";
import { primaryAction } from "../src/core/composerAction.js";

const idle = { voice: "idle", hasText: false, hasAttachments: false, hasContext: false, agentRunning: false };
const actionFor = (state) => primaryAction({ ...idle, ...state });

describe("the composer's primary action", () => {
  it("holds a disabled Send while recording, whose own button stops it", () => {
    for (const agentRunning of [false, true]) {
      expect(actionFor({ voice: "recording", hasText: true, hasAttachments: true, agentRunning }))
        .toEqual({ action: "send", label: "Send message", disabled: true });
    }
  });

  it.each([
    ["recorded audio", { voice: "ready" }],
    ["text", { hasText: true }],
    ["attachments", { hasAttachments: true }],
    ["text with attachments", { hasText: true, hasAttachments: true }],
    ["audio with attachments", { voice: "ready", hasAttachments: true }],
  ])("sends %s, whether or not the agent is running", (_name, state) => {
    const send = { action: "send", label: "Send message", disabled: false };
    expect(actionFor(state)).toEqual(send);
    expect(actionFor({ ...state, agentRunning: true })).toEqual(send);
  });

  it("stops a running agent when there is nothing to send", () => {
    expect(actionFor({ agentRunning: true })).toEqual({ action: "stop-agent", label: "Stop agent", disabled: false });
  });

  it("shows a disabled Send when idle and empty", () => {
    expect(actionFor({})).toEqual({ action: "send", label: "Send message", disabled: true });
  });

  it("never sends on viewing context alone", () => {
    expect(actionFor({ hasContext: true }).disabled).toBe(true);
    expect(actionFor({ hasContext: true, agentRunning: true }).action).toBe("stop-agent");
  });

  it("does not send a recording its recipient cannot hear, or anything in its place", () => {
    expect(actionFor({ voice: "ready", voiceBlocked: true, hasText: true, hasAttachments: true, agentRunning: true }))
      .toEqual({ action: "send", label: "Send message", disabled: true });
  });

  it.each(["transcribing", "failed"])("sends nothing while a recording's text is %s", (voice) => {
    expect(actionFor({ voice, hasText: true, hasAttachments: true, agentRunning: true }))
      .toEqual({ action: "send", label: "Send message", disabled: true });
  });

  it("holds the action while the microphone is being requested", () => {
    expect(actionFor({ voice: "requesting", hasText: true, agentRunning: true }).disabled).toBe(true);
  });
});
