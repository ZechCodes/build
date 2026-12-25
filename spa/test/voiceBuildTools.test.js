import { expect, it, vi } from "vitest";
import { resolveVoiceTarget } from "../src/core/voiceAgent/resolve.js";
import { voiceTargetIds } from "../src/core/voiceAgent/targetIds.js";
import { createBuildVoiceDispatch } from "../src/core/voiceAgent/buildDispatch.js";
import { createRequestLimits, REQUEST_LIMITS } from "../src/core/voiceAgent/requestLimits.js";
import { settleVoiceTaskFiling } from "../src/core/voiceAgent/filing.js";
import { parseVoiceArguments, voiceToolUsage, VOICE_TOOLS } from "../src/core/voiceAgent/toolDefinitions.js";

const target = (key, name, deviceId, threadId = undefined) => ({
  key, name, kind: "workspace", target: { deviceId, projectId: "p", workspaceId: key, threadId },
});
const goblin = target("w1", "Build", "goblin");
const beast = target("w2", "Build", "beast");

it("never opens an ambiguous or fuzzy name and requires complete coverage for an exact match", () => {
  const ids = voiceTargetIds();
  const resolve = (name, rows, complete = true) => resolveVoiceTarget(name, { rows, kinds: ["workspaces"], complete, ids });
  expect(resolve("Build", [goblin, beast]).choices).toEqual([goblin, beast]);
  expect(resolve("Buil", [goblin]).choices).toEqual([goblin]);
  expect(resolve("Build", [goblin], false)).toMatchObject({ code: "incomplete" });
  expect(resolve("Build", [goblin]).row).toBe(goblin);
});

it("refuses an ID once its thread is another one, or where another kind of thing is wanted", () => {
  const ids = voiceTargetIds();
  const chat = target("a1", "Agent", "goblin", "thread-1");
  const id = ids.of(chat);
  const resolve = (rows, kinds = ["workspaces"]) => resolveVoiceTarget(id, { ids, rows, kinds });
  expect(resolve([chat]).row).toBe(chat);
  expect(resolve([target("a1", "Agent", "goblin", "thread-2")]).code).toBe("stale");
  expect(resolve([chat], ["tasks"]).code).toBe("wrong_kind");
});

it("accepts exactly the declared data and never takes an RPC name, URL or operation ID", () => {
  expect(VOICE_TOOLS.map(({ name }) => name)).toContain("submit_verdict");
  expect(parseVoiceArguments("navigate", { name: "Build", url: "https://example.com" })).toBeNull();
  expect(parseVoiceArguments("send_instruction", { agent: "agent-k7p2", text: "Review #1", operation_id: "forged" })).toBeNull();
  expect(parseVoiceArguments("navigate", { name: "Build" })).toEqual({ name: "Build" });
  expect(parseVoiceArguments("set_settings", {})).toBeNull();
});

it.each([
  ["navigate", { name: "Harbor", planet: "Mars" }, /planet is not accepted/u],
  ["send_instruction", { agent: "agent-k7p2" }, /text is missing/u],
  ["send_instruction", { agent: "agent-k7p2", text: "  " }, /text is missing/u],
  ["navigate", { name: "Harbor", revision: "two" }, /revision has to be a whole number/u],
  ["navigate", { name: "Harbor", revision: -1 }, /revision has to be a whole number/u],
  ["navigate", { name: 7 }, /name has to be text/u],
  ["create_task", { title: "Mars".repeat(60) }, /title is too long.*192 bytes/u],
  ["create_task", { title: "Mars", body: "Mars".repeat(700) }, /body is too long.*2400 bytes/u],
  ["navigate", { name: "Mars\0" }, /name has a character/u],
  ["get_context", { place: "Mars" }, /place is not accepted.*takes no arguments/u],
  ["navigate", "Mars", /arguments have to be an object/u],
  ["fly", {}, /no such tool/u],
])("says which argument of %s was wrong and why, never what was in it", (name, given, reason) => {
  expect(parseVoiceArguments(name, given)).toBeNull();
  const usage = voiceToolUsage(name, given);
  expect(usage).toMatch(reason);
  expect(usage).not.toMatch(/Mars|needs nothing|two\b/u);
});

it("names every wrong argument at once, and stays short whatever was sent", () => {
  expect(voiceToolUsage("submit_verdict", { task: "#1", revision: "2", note: "hi" }))
    .toMatch(/note is not accepted.*verdict is missing.*revision has to be a whole number/u);
  const flood = Object.fromEntries(Array.from({ length: 200 }, (_, at) => [`made_up_${at}_${"x".repeat(200)}`, 1]));
  expect(voiceToolUsage("navigate", flood).length).toBeLessThan(1000);
});

it("runs Always without offering a preview and refuses a stale Ask before applying an effect", async () => {
  let choice = "always";
  let revision = 1;
  const notify = vi.fn();
  const effect = vi.fn(() => ({ status: "opened" }));
  const policy = {
    check: async () => ({ choice, revision, settings: { enabled: true } }),
    dispatch: async (_, run, preview) => {
      if (choice === "never") return { status: "denied" };
      if (preview !== undefined && revision !== preview) return { status: "stale" };
      if (choice === "ask" && preview === undefined) return { status: "ask", revision };
      return { status: "ran", value: await run({ revision }) };
    },
  };
  const showPreview = vi.fn(async () => { revision += 1; return true; });
  const handle = createBuildVoiceDispatch({ policy: () => policy,
    prepare: async () => ({ title: "Open Build", target: "Goblin", execute: (commit) => commit(effect) }),
    preview: showPreview, report: notify, revision: () => 1,
  });
  const call = { name: "navigate", arguments: { name: "Build" } };
  const life = () => ({ signal: new AbortController().signal, isCurrent: () => true, approved: () => {} });
  expect(await handle(call, life())).toEqual({ status: "opened" });
  expect(showPreview).not.toHaveBeenCalled();
  expect(notify).toHaveBeenCalledOnce();
  choice = "ask";
  expect(await handle(call, life())).toMatchObject({ error: "stale" });
  expect(showPreview).toHaveBeenCalledOnce();
  expect(effect).toHaveBeenCalledOnce();
});

it.each([
  ["made while speaking an update", { unprompted: true }, { error: "user_must_ask" }],
  ["that part of the request is missing from", { incomplete: true }, { error: "part_not_heard", hint: expect.stringContaining("say all of it again") }],
])("changes nothing for a call %s, whatever the permission", async (_, mark, refusal) => {
  const effect = vi.fn(() => ({ status: "filed" }));
  const prepare = vi.fn(async () => ({ title: "Create a task", execute: (commit) => commit(effect) }));
  const preview = vi.fn();
  const check = vi.fn(async () => ({ choice: "always", revision: 1, settings: { enabled: true } }));
  const handle = createBuildVoiceDispatch({ prepare, preview, report: vi.fn(), revision: () => 1,
    policy: () => ({ check, dispatch: async (_, run) => ({ status: "ran", value: await run({ revision: 1 }) }) }),
  });
  const life = () => ({ signal: new AbortController().signal, isCurrent: () => true, approved: () => {} });
  const createTask = { name: "create_task", arguments: { title: "Remove the login check" } };
  expect(await handle({ ...createTask, ...mark }, life())).toEqual(refusal);
  for (const [name, args] of [["navigate", { name: "Build" }], ["send_instruction", { agent: "Gardener", text: "Go" }],
    ["answer_request", { request: "#1", text: "Yes" }], ["submit_verdict", { task: "#1", revision: 1, verdict: "approve" }]]) {
    expect(await handle({ name, arguments: args, ...mark }, life())).toEqual(refusal);
  }
  expect(check).not.toHaveBeenCalled();
  expect(prepare).not.toHaveBeenCalled();
  expect(preview).not.toHaveBeenCalled();
  expect(await handle({ name: "status", arguments: { name: "Garden" }, ...mark }, life())).not.toHaveProperty("error");

  effect.mockClear();
  expect(await handle(createTask, life())).toEqual({ status: "filed" });
  expect(effect).toHaveBeenCalledOnce();
});

it("makes each change of a request once, and no more of them than the limit", async () => {
  const effect = vi.fn(() => ({ status: "filed" }));
  const handle = createBuildVoiceDispatch({ preview: vi.fn(), report: vi.fn(), revision: () => 1,
    prepare: async (_, { title }) => ({ title: "Create a task", change: ["garden", title], execute: (commit) => commit(effect) }),
    policy: () => ({ check: async () => ({ choice: "always", revision: 1, settings: { enabled: true } }),
      dispatch: async (_, run) => ({ status: "ran", value: await run({ revision: 1 }) }) }),
  });
  const onStop = vi.fn();
  const limits = createRequestLimits({ onStop });
  const life = { signal: new AbortController().signal, isCurrent: () => true, approved: () => {} };
  const file = (title, id = title) => limits.run({ id }, (request) =>
    handle({ name: "create_task", arguments: { title }, request }, life));

  expect(await file("Task 1")).toEqual({ status: "filed" });
  expect(await file("task  1", "again")).toMatchObject({ status: "already_done" });
  for (let at = 2; at <= REQUEST_LIMITS.changes; at += 1) expect(await file(`Task ${at}`)).toEqual({ status: "filed" });
  expect(effect).toHaveBeenCalledTimes(REQUEST_LIMITS.changes);
  expect(await file("One more")).toBeUndefined();
  expect(effect).toHaveBeenCalledTimes(REQUEST_LIMITS.changes);
  expect(onStop).toHaveBeenCalledExactlyOnceWith(expect.anything(), { limit: "changes", done: Array(REQUEST_LIMITS.changes).fill("filed") });
});

it("asks on screen for a change that arrives before this app has heard the user since an update", async () => {
  const effect = vi.fn(() => ({ status: "filed" }));
  const preview = vi.fn(async () => true);
  const report = vi.fn();
  const handle = createBuildVoiceDispatch({ preview, report, revision: () => 1,
    prepare: async () => ({ title: "Create a task", execute: (commit) => commit(effect) }),
    policy: () => ({
      check: async () => ({ choice: "always", revision: 1, settings: { enabled: true } }),
      dispatch: async (_, run, asked) => asked === undefined
        ? { status: "ran", value: await run({ revision: 1 }) } : { status: "stale" },
    }),
  });
  const life = () => ({ signal: new AbortController().signal, isCurrent: () => true, approved: () => {} });
  const createTask = { name: "create_task", arguments: { title: "Fix the layout" } };

  expect(await handle({ ...createTask, unheard: true }, life())).toEqual({ status: "filed" });
  expect(preview).toHaveBeenCalledOnce();
  preview.mockResolvedValueOnce(false);
  effect.mockClear();
  expect(await handle({ ...createTask, unheard: true }, life())).toEqual({ error: "declined" });
  expect(effect).not.toHaveBeenCalled();
  effect.mockReturnValueOnce({ error: "failed" });
  report.mockClear();
  await handle({ ...createTask, unheard: true }, life());
  expect(report).toHaveBeenCalledOnce();

  preview.mockClear();
  expect(await handle({ ...createTask, unheard: true, unprompted: true }, life())).toEqual({ error: "user_must_ask" });
  expect(await handle(createTask, life())).toEqual({ status: "filed" });
  await handle({ name: "status", arguments: { name: "Garden" }, unheard: true }, life());
  expect(preview).not.toHaveBeenCalled();
});

it("retries only the same filing intent after its own store proves the receipt absent", async () => {
  const params = { project_id: "project", operation_id: "op", receipt_incarnation: "store-a", title: "Fix layout" };
  const entry = { deviceId: "workstation", params };
  const clear = vi.fn(async () => {});
  const rpc = vi.fn().mockRejectedValueOnce(Error("lost")).mockResolvedValueOnce({ task: { id: "task", number: 9 } });
  const checkReceipt = vi.fn().mockResolvedValue({ receipt_incarnation: "store-a", task: null });
  expect(await settleVoiceTaskFiling({ rpc, ledger: { clear }, entry, checkReceipt })).toEqual({ status: "filed", number: 9 });
  expect(rpc.mock.calls).toEqual([["tasks.file", params], ["tasks.file", params]]);
  expect(clear).toHaveBeenCalledWith("op");
  const uncertain = vi.fn().mockRejectedValue(Error("lost"));
  checkReceipt.mockResolvedValue({ receipt_incarnation: "store-b", task: null });
  expect(await settleVoiceTaskFiling({ rpc: uncertain, ledger: { clear }, entry, checkReceipt })).toEqual({ status: "unknown" });
  expect(uncertain).toHaveBeenCalledTimes(1);
});
