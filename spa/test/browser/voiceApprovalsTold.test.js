// A message that needs approval (#2129), on the real page: the saved Ask
// permission, the dialog and the voice wire. Only the socket and the agent that
// gets the message are stand-ins.
import { expect, it } from "vitest";
import { loadBrowserModules, mountLayout, useLayoutSession } from "./layoutHarness.mjs";

const modules = {
  dialogs: "src/core/voiceAgent/toolPreview.js", preferences: "src/core/voiceAgent/settings.js",
  build: "src/core/voiceAgent/buildDispatch.js", policies: "src/core/voiceAgent/policy.js",
  dispatch: "src/core/voiceAgent/toolDispatch.js", limits: "src/core/voiceAgent/requestLimits.js",
  definitions: "src/core/voiceAgent/toolDefinitions.js", wire: "src/core/voiceAgent/wss.js",
};
const session = await useLayoutSession([], [Object.values(modules)]);

/** Runs in the page: voice is live and the model asks to message an agent. */
async function askToSend(permission) {
  const { build, definitions, dialogs, dispatch, limits, policies, preferences, wire } = window.__layoutModules;
  const account = { id: "voice-approvals", current: () => true };
  await preferences.saveVoiceSettings(account, { enabled: true, permissions: { message: permission } });
  const tools = definitions.VOICE_TOOLS;
  const evidence = window.__voice = { wire: [], delivered: 0 };
  const plan = { change: ["agent", "Check the build"], title: "Message an agent", target: "Builder", message: "Check the build",
    confirmLabel: "Send message", execute: (commit) => commit(() => { evidence.delivered += 1; return { status: "sent" }; }) };
  const signal = new AbortController().signal;
  const handler = build.createBuildVoiceDispatch({
    policy: (isCurrent) => policies.createVoicePolicy({ account, isCurrent }), prepare: async () => plan,
    preview: dialogs.createVoiceConfirmations(account).preview, report() {}, reportLate() {}, revision: () => 1,
    definitions: new Map(tools.map((tool) => [tool.name, tool])),
  });
  const calls = dispatch.createToolDispatch({ handler, signal, isLive: () => true, isHeld: () => false, isRegistered: () => true });
  const requests = limits.createRequestLimits({ onStop() {} });

  const socket = Object.assign(new EventTarget(), { protocol: "build.voice.v1", extensions: "", readyState: 1, bufferedAmount: 0, close() {},
    send: (bytes) => evidence.wire.push(JSON.parse(new TextDecoder().decode(bytes))) });
  const receive = (seq, body) => socket.dispatchEvent(new MessageEvent("message", {
    data: new TextEncoder().encode(JSON.stringify({ v: 1, stream: "c95a77b5-fe48-4e52-820e-0e11c58acb01", seq, ...body })).buffer }));
  const ready = wire.attachVoiceSocket(socket, { signal, isCurrent: () => true, onAudio: () => true, tools, approvals: true,
    onToolCall: (call) => requests.run(call, (request) => calls.dispatch({ ...call, request })), onToolRetired: calls.retire });
  receive(0, { kind: "session.created" });
  await ready;
  receive(1, { kind: "response.function_call_arguments.done", response_id: "response-a", call_id: "call-a", name: "send_instruction",
    arguments: { agent: "agent", text: "Check the build" }, remaining_ms: 12000 });
}

/** What voice heard about the call, in order. */
const told = (page) => page.evaluate(() => window.__voice.wire.flatMap(({ kind, waiting, item }) => {
  if (kind === "build.approvals") return [waiting];
  return item?.call_id ? [JSON.parse(item.output)] : [];
}));

async function onPage(permission, check) {
  await session.withPage(async ({ page, basePath }) => {
    await mountLayout(page, "", { basePath });
    await loadBrowserModules(page, modules, basePath);
    await page.evaluate(askToSend, permission);
    await check(page);
  });
}

it.each([
  ["Send message", "[data-voice-choice]", { status: "sent" }, 1],
  ["Cancel", "[data-voice-cancel]", { error: "declined" }, 0],
])("tells voice while the dialog is open and again after %s", async (_name, button, answer, delivered) => {
  await onPage("ask", async (page) => {
    await page.locator(button).waitFor();
    expect(await told(page)).toEqual([[], ["call-a"]]);
    await page.click(button);
    await expect.poll(() => told(page)).toEqual([[], ["call-a"], [], expect.objectContaining(answer)]);
    expect(await page.evaluate(() => window.__voice.delivered)).toBe(delivered);
  });
}, 30000);

it("names no call when the permission is Always", async () => {
  await onPage("always", async (page) => {
    await expect.poll(() => told(page)).toEqual([[], expect.objectContaining({ status: "sent" })]);
    expect(await page.locator("[data-voice-choice]").count()).toBe(0);
  });
}, 30000);
