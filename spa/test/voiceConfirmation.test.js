// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { confirmReviewVerdict } from "../src/core/taskReviewVerdictConfirm.js";
import { createBuildVoiceDispatch } from "../src/core/voiceAgent/buildDispatch.js";
import { createToolDispatch } from "../src/core/voiceAgent/toolDispatch.js";
import * as confirmation from "../src/core/voiceAgent/toolPreview.js";

const settings = vi.hoisted(() => ({ listener: null }));
vi.mock("../src/core/voiceAgent/settings.js", () => ({
  watchVoiceSettings: (_, listener) => { settings.listener = listener; return () => { settings.listener = null; }; },
}));

afterEach(() => vi.useRealTimers());

function toolRun(handler) {
  const tool = createToolDispatch({ handler, signal: new AbortController().signal,
    isLive: () => true, isHeld: () => false, isRegistered: () => true });
  const tellModel = vi.fn(() => true);
  const result = tool.dispatch({ id: "vote", remainingMs: 12_000 }, tellModel);
  return { tool, tellModel, result };
}

it("keeps the Ask preview open past 12 seconds and resumes the remaining work budget", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "performance"] });
  const preview = confirmation.createVoicePreview({});
  const nextStep = vi.fn();
  const { result, tellModel } = toolRun(async (_, lifetime) => {
    await new Promise((resolve) => setTimeout(resolve, 3_000));
    const choice = await preview({ title: "Send", target: "Fixture" }, { ...lifetime, current: lifetime.isCurrent, policyRevision: 1 });
    if (choice) nextStep();
    await new Promise((resolve) => setTimeout(resolve, 9_100));
  });
  await vi.advanceTimersByTimeAsync(33_000);
  expect(tellModel).toHaveBeenCalledOnce();
  expect(document.querySelector("[data-voice-choice]")).not.toBeNull();
  expect(nextStep).not.toHaveBeenCalled();
  document.querySelector("[data-voice-choice]").click();
  await vi.advanceTimersByTimeAsync(8_999);
  expect(nextStep).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(1);
  await expect(result).resolves.toEqual({ error: "expired" });
});

it.each(["permission", "target", "held", "stopped"])("closes a waiting verdict if %s changes", async (change) => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "performance"] });
  let current = true;
  const { tool, result } = toolRun(async (_, lifetime) => confirmation.waitForVoiceConfirmation({}, {
    ...lifetime, current: () => current && lifetime.isCurrent(), policyRevision: 5,
  }, (signal) => confirmReviewVerdict({ verdict: "reject", revision: 1, count: 0, signal })));
  await vi.advanceTimersByTimeAsync(30_000);
  const reason = document.querySelector("[data-review-reject-reason]");
  expect(reason).not.toBeNull();
  reason.value = "Keep the existing change";
  if (change === "permission") settings.listener({ enabled: true, revision: 6 });
  else if (change === "target") current = false;
  else tool.cancelAll(change);
  await vi.advanceTimersByTimeAsync(150);
  expect(document.querySelector("[data-review-reject-reason]")).toBeNull();
  const action = await result;
  expect(action.confirmed).not.toBe(true);
});

it("preserves the rejection reason while the user is typing", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "performance"] });
  const { result, tellModel } = toolRun(async (_, lifetime) => confirmation.waitForVoiceConfirmation({}, {
    ...lifetime, current: lifetime.isCurrent, policyRevision: 1,
  }, (signal) => confirmReviewVerdict({ verdict: "reject", revision: 1, count: 0, signal, target: "#12 Layout · Build" })));
  const reason = document.querySelector("[data-review-reject-reason]");
  reason.value = "Keep the existing change";
  reason.dispatchEvent(new Event("input"));
  await vi.advanceTimersByTimeAsync(30_000);
  expect(tellModel).toHaveBeenCalledOnce();
  const dialog = document.querySelector("#confirm-scrim");
  expect(dialog.textContent).toContain("#12 Layout · Build");
  dialog.querySelector("[data-confirm-ok]").click();
  await expect(result).resolves.toEqual({ confirmed: true, reason: "Keep the existing change" });
});

it("uses the verdict dialog alone for Ask and still refuses Never", async () => {
  let choice = "ask";
  const preview = vi.fn(() => true);
  const effect = vi.fn(() => ({ status: "verdict_queued" }));
  const confirm = vi.fn(async () => (commit) => commit(effect));
  const policy = () => ({
    check: async () => ({ choice, revision: 7 }),
    dispatch: async (_, effect, approval) => approval === 7
      ? { status: "ran", value: await effect({ revision: 7 }) } : { status: "denied" },
  });
  const run = createBuildVoiceDispatch({ policy, prepare: async () => ({ confirm }), preview, report: vi.fn(), revision: () => 1 });
  const call = { name: "submit_verdict", arguments: { handle: "task", revision: 1, verdict: "approve" } };
  const life = { signal: new AbortController().signal, isCurrent: () => true };
  await expect(run(call, life)).resolves.toEqual({ status: "verdict_queued" });
  expect(confirm).toHaveBeenCalledOnce();
  expect(effect).toHaveBeenCalledOnce();
  expect(preview).not.toHaveBeenCalled();
  choice = "never";
  await expect(run(call, life)).resolves.toEqual({ error: "denied" });
  expect(confirm).toHaveBeenCalledOnce();
});
