// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { confirmReviewVerdict } from "../src/core/taskReviewVerdictConfirm.js";
import { createBuildVoiceDispatch } from "../src/core/voiceAgent/buildDispatch.js";
import { createToolDispatch } from "../src/core/voiceAgent/toolDispatch.js";
import { dismissAllNotices } from "../src/core/notify.js";
import * as confirmation from "../src/core/voiceAgent/toolPreview.js";
import { requestPlan } from "../src/core/voiceAgent/requestAnswers.js";
import { steadyCall } from "./voiceRequest.js";

const settings = vi.hoisted(() => ({ value: null, listeners: new Set() }));
vi.mock("../src/core/voiceAgent/settings.js", () => ({
  readVoiceSettings: async () => settings.value,
  watchVoiceSettings: (_, listener) => { settings.listeners.add(listener); return () => settings.listeners.delete(listener); },
}));

beforeEach(() => { settings.value = { enabled: true, revision: 1 }; });
afterEach(() => {
  vi.useRealTimers();
  dismissAllNotices();
  document.body.replaceChildren();
  settings.listeners.clear();
});

function toolRun(handler) {
  const tool = createToolDispatch({ handler, signal: new AbortController().signal,
    isLive: () => true, isHeld: () => false, isRegistered: () => true });
  const result = tool.dispatch({ id: "vote", remainingMs: 12_000 });
  return { tool, result };
}

function askFixture(revalidate = () => true) {
  const { preview } = confirmation.createVoiceConfirmations({});
  const write = vi.fn((handle) => ({ status: "queued", handle }));
  const page = { revision: 1 };
  const run = createBuildVoiceDispatch({
    policy: () => ({ check: async () => ({ choice: "ask", revision: 1 }), dispatch: async (_, perform) =>
      ({ status: "ran", value: await perform({ revision: 1 }) }) }),
    prepare: async (_, args) => ({ title: "Message an agent", target: args.agent, revalidate: () => revalidate(args.agent),
      execute: (commit) => commit(() => write(args.agent)) }),
    preview, report: vi.fn(), revision: () => page.revision,
  });
  const onApproved = vi.fn();
  const tool = createToolDispatch({ handler: run, signal: new AbortController().signal, onApproved,
    isLive: () => true, isHeld: () => false, isRegistered: () => true });
  return { tool, write, onApproved, page, send: (agent) => tool.dispatch({ id: agent, name: "send_instruction",
    arguments: { agent, text: "Run the tests" }, remainingMs: 12_000 }) };
}

it("shows simultaneous Ask calls in order and returns each user's decision", async () => {
  vi.useFakeTimers();
  const { send, write, onApproved } = askFixture();
  const first = send("First agent");
  const second = send("Second agent");
  const answered = vi.fn();
  void second.then(answered);
  await vi.advanceTimersByTimeAsync(30_000);
  const preview = () => document.querySelector("#voice-action-scrim");
  expect(preview().textContent).toContain("First agent");
  expect(answered).not.toHaveBeenCalled();
  expect(onApproved).not.toHaveBeenCalled();
  preview().querySelector("[data-voice-choice]").click();
  await vi.advanceTimersByTimeAsync(250);
  expect(preview().textContent).toContain("Second agent");
  preview().querySelector("[data-voice-cancel]").click();
  await expect(first).resolves.toEqual({ status: "queued", handle: "First agent" });
  await expect(second).resolves.toEqual({ error: "declined" });
  expect(write).toHaveBeenCalledExactlyOnceWith("First agent");
  expect(onApproved).toHaveBeenCalledOnce();
});

it.each(["cancelled", "held"])("closes the visible Ask and clears its waiting calls when %s", async (reason) => {
  vi.useFakeTimers();
  const { tool, send, write, onApproved } = askFixture();
  const first = send("Visible agent");
  const second = send("Waiting agent");
  await vi.advanceTimersByTimeAsync(1);
  expect(document.querySelector("#voice-action-scrim").textContent).toContain("Visible agent");
  tool.cancelAll(reason);
  await vi.advanceTimersByTimeAsync(250);
  expect(document.querySelector("#voice-action-scrim")).toBeNull();
  await expect(Promise.all([first, second])).resolves.toEqual([{ error: reason }, { error: reason }]);
  expect(onApproved).not.toHaveBeenCalled();
  expect(write).not.toHaveBeenCalled();
  expect(document.querySelector("#notices")).toBeNull();
});

const SPOKE = "Cancelled because Build heard you speak. Nothing was done, so ask again if you still want it.";
const MOVED = "Cancelled because the page changed. Nothing was done, so ask again if you still want it.";
const cancellations = [
  ["the user speaks", SPOKE, ({ tool }) => tool.retire("First agent", "interrupted")],
  ["the page changes", MOVED, ({ page }) => { page.revision += 1; }],
];
const noticeTexts = () => [...document.querySelectorAll(".notice-summary")].map((summary) => summary.textContent);

it.each(cancellations)("says a visible Ask was cancelled when %s, and never runs it", async (_, text, cancel) => {
  vi.useFakeTimers();
  const fixture = askFixture();
  const cancelled = fixture.send("First agent");
  await vi.advanceTimersByTimeAsync(1);
  const lateChoice = document.querySelector("[data-voice-choice]");
  cancel(fixture);
  await vi.advanceTimersByTimeAsync(130);
  lateChoice.click();
  await vi.advanceTimersByTimeAsync(30_000);
  expect(document.querySelector("#voice-action-scrim")).toBeNull();
  expect(noticeTexts()).toEqual([text]);
  await expect(cancelled).resolves.toHaveProperty("error");
  expect(fixture.write).not.toHaveBeenCalled();
  expect(fixture.onApproved).not.toHaveBeenCalled();

  const again = fixture.send("Second agent");
  await vi.advanceTimersByTimeAsync(1);
  document.querySelector("[data-voice-choice]").click();
  await vi.advanceTimersByTimeAsync(250);
  await expect(again).resolves.toEqual({ status: "queued", handle: "Second agent" });
  expect(fixture.write).toHaveBeenCalledExactlyOnceWith("Second agent");
});

it("says so when the action is confirmed just after the page changed", async () => {
  vi.useFakeTimers();
  const { send, write, page } = askFixture();
  const cancelled = send("First agent");
  await vi.advanceTimersByTimeAsync(1);
  page.revision += 1;
  document.querySelector("[data-voice-choice]").click();
  await vi.advanceTimersByTimeAsync(250);
  await expect(cancelled).resolves.toHaveProperty("error");
  expect(write).not.toHaveBeenCalled();
  expect(noticeTexts()).toEqual([MOVED]);
});

it("keeps one cancellation notice, and none for a call that never reached the screen", async () => {
  vi.useFakeTimers();
  const { tool, send } = askFixture();
  const first = send("First agent");
  const waiting = send("Second agent");
  await vi.advanceTimersByTimeAsync(1);
  tool.retire("Second agent", "interrupted");
  await vi.advanceTimersByTimeAsync(250);
  expect(noticeTexts()).toEqual([]);
  tool.retire("First agent", "interrupted");
  await Promise.all([first, waiting]);
  const third = send("Third agent");
  await vi.advanceTimersByTimeAsync(250);
  expect(document.querySelector("#voice-action-scrim").textContent).toContain("Third agent");
  tool.retire("Third agent", "interrupted");
  await third;
  expect(noticeTexts()).toEqual([SPOKE]);
});

it("skips expired and stale calls before showing the next Ask", async () => {
  vi.useFakeTimers();
  let valid = true;
  const { tool, send, write } = askFixture((handle) => handle !== "Moved agent" || valid);
  const first = send("First agent");
  const expired = send("Expired agent");
  const stale = send("Moved agent");
  const last = send("Last agent");
  await vi.advanceTimersByTimeAsync(1);
  tool.retire("Expired agent", "expired");
  valid = false;
  document.querySelector("[data-voice-choice]").click();
  await vi.advanceTimersByTimeAsync(250);
  expect(document.querySelector("#voice-action-scrim").textContent).toContain("Last agent");
  expect(document.querySelector("#notices")).toBeNull();
  document.querySelector("[data-voice-choice]").click();
  await expect(Promise.all([first, expired, stale, last])).resolves.toEqual([
    { status: "queued", handle: "First agent" }, { error: "expired" },
    { error: "stale" }, { status: "queued", handle: "Last agent" },
  ]);
  expect(write.mock.calls).toEqual([["First agent"], ["Last agent"]]);
});

it("queues Build’s verdict behind Ask and announces expiry of the open dialog", async () => {
  vi.useFakeTimers();
  const { confirm, preview } = confirmation.createVoiceConfirmations({});
  const handler = (call, lifetime) => {
    const scope = { ...lifetime, current: lifetime.isCurrent, policyRevision: 1 };
    return call.id === "ask" ? preview({ title: "Send", target: "First agent" }, scope)
      : confirm(scope, () => (signal) => confirmReviewVerdict({ verdict: "approve", revision: 2, count: 0, signal }));
  };
  const tool = createToolDispatch({ handler, signal: new AbortController().signal,
    isLive: () => true, isHeld: () => false, isRegistered: () => true });
  const ask = tool.dispatch({ id: "ask" });
  const verdict = tool.dispatch({ id: "verdict" });
  await vi.advanceTimersByTimeAsync(1);
  expect(document.querySelector("#voice-action-scrim")).not.toBeNull();
  expect(document.querySelector("#confirm-scrim")).toBeNull();
  tool.retire("ask", "expired");
  await vi.advanceTimersByTimeAsync(250);
  expect(document.querySelector("#voice-action-scrim")).toBeNull();
  expect(document.querySelector("#notices").textContent).toContain("Voice request expired");
  document.querySelector("#confirm-scrim [data-confirm-ok]").click();
  await expect(ask).resolves.toEqual({ error: "expired" });
  await expect(verdict).resolves.toEqual({ confirmed: true });
});

it("keeps the Ask preview open past 12 seconds and resumes the remaining work budget", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "performance"] });
  const { preview } = confirmation.createVoiceConfirmations({});
  const nextStep = vi.fn();
  const { result } = toolRun(async (_, lifetime) => {
    await new Promise((resolve) => setTimeout(resolve, 3_000));
    const choice = await preview({ title: "Send", target: "Fixture" }, { ...lifetime, current: lifetime.isCurrent, policyRevision: 1 });
    if (choice) nextStep();
    await new Promise((resolve) => setTimeout(resolve, 9_100));
  });
  await vi.advanceTimersByTimeAsync(33_000);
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
  const { confirm } = confirmation.createVoiceConfirmations({});
  let current = true;
  const { tool, result } = toolRun(async (_, lifetime) => confirm({
    ...lifetime, current: () => current && lifetime.isCurrent(), policyRevision: 1,
  }, () => (signal) => confirmReviewVerdict({ verdict: "reject", revision: 1, count: 0, signal })));
  await vi.advanceTimersByTimeAsync(30_000);
  const reason = document.querySelector("[data-review-reject-reason]");
  expect(reason).not.toBeNull();
  reason.value = "Keep the existing change";
  if (change === "permission") {
    settings.value = { enabled: true, revision: 2 };
    for (const listener of settings.listeners) listener(settings.value);
  }
  else if (change === "target") current = false;
  else tool.cancelAll(change);
  await vi.advanceTimersByTimeAsync(150);
  expect(document.querySelector("[data-review-reject-reason]")).toBeNull();
  const action = await result;
  expect(action?.confirmed).not.toBe(true);
});

it("preserves the rejection reason while the user is typing", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "performance"] });
  const { confirm } = confirmation.createVoiceConfirmations({});
  const { result } = toolRun(async (_, lifetime) => confirm({
    ...lifetime, current: lifetime.isCurrent, policyRevision: 1,
  }, () => (signal) => confirmReviewVerdict({ verdict: "reject", revision: 1, count: 0, signal, target: "#12 Layout · Build" })));
  await vi.advanceTimersByTimeAsync(1);
  const reason = document.querySelector("[data-review-reject-reason]");
  reason.value = "Keep the existing change";
  reason.dispatchEvent(new Event("input"));
  await vi.advanceTimersByTimeAsync(30_000);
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
  const call = { name: "submit_verdict", arguments: { task: "task", revision: 1, verdict: "approve" } };
  const life = steadyCall();
  await expect(run(call, life)).resolves.toEqual({ status: "verdict_queued" });
  expect(confirm).toHaveBeenCalledOnce();
  expect(effect).toHaveBeenCalledOnce();
  expect(preview).not.toHaveBeenCalled();
  choice = "never";
  await expect(run(call, life)).resolves.toEqual({ error: "denied" });
  expect(confirm).toHaveBeenCalledOnce();
});

it("shows the full verdict and pending comments, keeps Cancel focused and traps Tab on rejection", async () => {
  const signal = new AbortController().signal;
  const answer = confirmReviewVerdict({ verdict: "reject", revision: 3, target: "#12 Layout · Build · Studio",
    count: 1, pending: ["Keep <these> columns."], summary: "Too wide", signal });
  const dialog = document.querySelector("#confirm-scrim");
  const cancel = dialog.querySelector("[data-confirm-cancel]");
  await vi.waitFor(() => expect(document.activeElement).toBe(cancel));
  expect(dialog.textContent).toContain("Keep <these> columns.");
  expect(dialog.querySelector("[data-review-reject-reason]").value).toBe("Too wide");
  dialog.querySelector("[data-confirm-ok]").focus();
  document.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab" }));
  expect(dialog.contains(document.activeElement)).toBe(true);
  expect(document.activeElement).not.toBe(dialog.querySelector("[data-confirm-ok]"));
  document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
  await expect(answer).resolves.toEqual({ confirmed: false });
});


it("previews option messages in delivery order and the words of legacy replies separately", async () => {
  const options = [{ id: "green", label: "Green", message: "Use green for <headers>." }, { id: "blue", label: "Blue" }];
  const row = { key: "1", author: "agent", qualified: "#1 Colors · Build · Studio", text: "Pick colors." };
  const { preview } = confirmation.createVoiceConfirmations({});
  const lifetime = steadyCall({ policyRevision: 1, current: () => true });
  const directory = { currentRow: () => true };
  for (const [request, text, expected] of [
    [{ answeredBy: "alert", alert: { selection: "multi", options } }, "Blue, green", "Use green for <headers>.\n\nBlue"],
    [{ answeredBy: "alert", alert: { selection: "single", options } }, "  Yellow  ", "Yellow"],
    [{ answeredBy: "comment", pendingSet: ["first", "second"] }, "  Yellow  ", "  Yellow  "],
  ]) {
    const plan = requestPlan({ ...row, ...request }, { text }, directory, lifetime);
    const pending = preview(plan, lifetime);
    const dialog = await vi.waitFor(() => {
      const node = document.querySelector("#voice-action-scrim");
      expect(node).not.toBeNull();
      return node;
    });
    expect(dialog.textContent).toContain(row.qualified);
    expect(dialog.textContent).toContain(row.text);
    expect(dialog.querySelector(".voice-action-text").textContent).toBe(expected);
    if (request.pendingSet) expect(dialog.textContent).toContain("1 earlier");
    dialog.querySelector("[data-voice-cancel]").click();
    await expect(pending).resolves.toBe(false);
  }
});
