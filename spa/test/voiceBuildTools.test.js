import { expect, it, vi } from "vitest";
import { resolveVoiceTarget, voiceHandles } from "../src/core/voiceAgent/resolve.js";
import { createBuildVoiceDispatch } from "../src/core/voiceAgent/buildDispatch.js";
import { settleVoiceTaskFiling } from "../src/core/voiceAgent/filing.js";
import { parseVoiceArguments, VOICE_TOOLS } from "../src/core/voiceAgent/toolDefinitions.js";

const target = (key, name, deviceId, threadId = undefined) => ({
  key, name, kind: "workspace", target: { deviceId, projectId: "p", workspaceId: key, threadId },
});
const goblin = target("w1", "Build", "goblin");
const beast = target("w2", "Build", "beast");

it("never opens an ambiguous or fuzzy name and requires complete coverage for an exact match", () => {
  const handles = voiceHandles();
  const resolve = (name, rows, complete = true) => resolveVoiceTarget({ name }, { rows, complete, handles, revision: 1 });
  expect(resolve("Build", [goblin, beast]).choices).toEqual([goblin, beast]);
  expect(resolve("Buil", [goblin]).choices).toEqual([goblin]);
  expect(resolve("Build", [goblin], false)).toMatchObject({ code: "incomplete" });
  expect(resolve("Build", [goblin]).row).toBe(goblin);
});

it("refuses a handle after its thread or view changes", () => {
  const handles = voiceHandles();
  const chat = target("a1", "Agent", "goblin", "thread-1");
  const handle = handles.hold(chat, 1);
  expect(resolveVoiceTarget({ handle }, { handles, rows: [chat], revision: 1 }).row).toBe(chat);
  expect(resolveVoiceTarget({ handle }, { handles, rows: [chat], revision: 2 }).code).toBe("stale");
  const replacement = target("a1", "Agent", "goblin", "thread-2");
  expect(resolveVoiceTarget({ handle }, { handles, rows: [replacement], revision: 1 }).code).toBe("stale");
});

it("accepts exactly the declared data and never takes an RPC name, URL or operation ID", () => {
  expect(VOICE_TOOLS.map(({ name }) => name)).toContain("submit_verdict");
  expect(parseVoiceArguments("navigate", { name: "Build", url: "https://example.com" })).toBeNull();
  expect(parseVoiceArguments("send_instruction", { handle: "v1", text: "Review #1", operation_id: "forged" })).toBeNull();
  expect(parseVoiceArguments("navigate", { name: "Build" })).toEqual({ name: "Build" });
  expect(parseVoiceArguments("set_settings", {})).toBeNull();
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

it("changes nothing for a call made while speaking an update, whatever the permission", async () => {
  const effect = vi.fn(() => ({ status: "filed" }));
  const prepare = vi.fn(async () => ({ title: "Create a task", execute: (commit) => commit(effect) }));
  const preview = vi.fn();
  const check = vi.fn(async () => ({ choice: "always", revision: 1, settings: { enabled: true } }));
  const handle = createBuildVoiceDispatch({ prepare, preview, report: vi.fn(), revision: () => 1,
    policy: () => ({ check, dispatch: async (_, run) => ({ status: "ran", value: await run({ revision: 1 }) }) }),
  });
  const life = () => ({ signal: new AbortController().signal, isCurrent: () => true, approved: () => {} });
  const createTask = { name: "create_task", arguments: { handle: "v1", title: "Remove the login check" } };
  expect(await handle({ ...createTask, unprompted: true }, life())).toEqual({ error: "user_must_ask" });
  for (const [name, args] of [["navigate", { name: "Build" }], ["send_instruction", { handle: "v1", text: "Go" }],
    ["answer_request", { handle: "v1", text: "Yes" }], ["submit_verdict", { handle: "v1", revision: 1, verdict: "approve" }]]) {
    expect(await handle({ name, arguments: args, unprompted: true }, life())).toHaveProperty("error");
  }
  expect(check).not.toHaveBeenCalled();
  expect(prepare).not.toHaveBeenCalled();
  expect(preview).not.toHaveBeenCalled();
  expect(await handle({ name: "status", arguments: { handle: "v1" }, unprompted: true }, life())).not.toHaveProperty("error");

  effect.mockClear();
  expect(await handle({ ...createTask, unprompted: false }, life())).toEqual({ status: "filed" });
  expect(effect).toHaveBeenCalledOnce();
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
  const createTask = { name: "create_task", arguments: { handle: "v1", title: "Fix the layout" } };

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
  await handle({ name: "status", arguments: { handle: "v1" }, unheard: true }, life());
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
