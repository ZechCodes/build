// @vitest-environment jsdom
// Notes written in the Git pane of a workspace held for manual recovery. The
// bridge refuses every note sent from one, so the pane says so and keeps the
// draft, for both the aggregate's comments and the pane's own inline ones.

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
import { mountGitPane } from "../src/core/gitPane.js";
import { scopeFor } from "../src/core/cacheScope.js";
import { wipeCache, writeCached } from "../src/core/localCache.js";
import { workspaceTakesNoNotesText } from "../src/core/text.js";
import { worktreeOf } from "./gitWireFixture.js";
import { painted } from "./waits.js";

globalThis.indexedDB = new IDBFactory();
globalThis.IDBKeyRange = IDBKeyRange;

const PATCH = `diff --git a/src/a.js b/src/a.js
index 1111111..2222222 100644
--- a/src/a.js
+++ b/src/a.js
@@ -1,1 +1,1 @@
-old
+new line
`;
const tree = worktreeOf({ "src/a.js": "new line" });

const settle = async () => {
  for (let i = 0; i < 20; i++) await new Promise((done) => setTimeout(done, 0));
};
const click = async (element) => {
  element.dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
  await settle();
};

const holdWorkspace = (status) =>
  writeCached({ deviceId, entityId: "", kind: "workspaces" }, [
    { id: "w", status, root: "/work", directories: [{ source_id: "s", path: "/work/source" }] },
    { id: "other", status: "recovery_blocked", root: "/other", directories: [] },
  ]);
const workspaceBecomes = async (status) => {
  await holdWorkspace(status);
  await settle();
};

// Drafts outlive a pane, so each test is a machine of its own.
let deviceId = "";
let machines = 0;
let container;
let pane;
let calls;

beforeEach(async () => {
  await wipeCache();
  deviceId = `dev-${(machines += 1)}`;
  document.body.innerHTML = "<main></main>";
  container = document.querySelector("main");
  calls = [];
});
afterEach(() => {
  pane?.dispose();
  pane = null;
});

async function mount(status, { dirty = true } = {}) {
  await holdWorkspace(status);
  const callRpc = async (method, params) => {
    calls.push({ method, params });
    if (method === "git.status")
      return dirty ? tree.status() : tree.status({ files: [], stat: { files_changed: 0, insertions: 0, deletions: 0 } });
    if (method === "git.diff") return tree.diff(params);
    if (method === "git.log") return { branch: "main", commits: [], more: false };
    if (method === "git.unpushed") return { patch: PATCH, base: { kind: "empty" } };
    if (method === "workspace.ensure_conversation") return { entity_id: "workspace-thread" };
    return {};
  };
  pane = mountGitPane(container, { scope: { workspace_id: "w", source_id: "s" }, callRpc, cacheScope: scopeFor(deviceId) });
  await settle();
}

const openChangeset = (selection) => click(container.querySelector(`.rrow[data-sel="${selection}"]`));
const sendButton = () => container.querySelector(".csbox-actions .btn:not(.caret)");
const note = () => container.querySelector(".csinput");
const explanation = () => container.querySelector(".csunavailable").textContent;
const sendCalls = () => calls.map(({ method }) => method).filter((method) => /ensure_conversation|^thread\./.test(method));
const writeNote = (text) => {
  note().value = text;
  note().dispatchEvent(new window.Event("input", { bubbles: true }));
};
const anchorComment = async (text) => {
  await click(await painted(() => container.querySelector(".fcmt"), container));
  document.querySelector(".cp-input").value = text;
  await click(document.querySelector(".cp-save"));
};

describe.each([
  ["aggregate", "review"],
  ["inline", "uncommitted"],
])("%s comments in a workspace that needs recovery", (_name, changeset) => {
  it("disables sending, says why and leaves the diff and the draft usable", async () => {
    await mount("recovery_blocked");
    await openChangeset(changeset);
    await anchorComment("Split this up");

    expect(sendButton().dataset.action).toBe("comment");
    expect(sendButton().disabled).toBe(true);
    expect(explanation()).toBe(workspaceTakesNoNotesText);
    expect(container.textContent).toContain("new line");
    expect(container.textContent).toContain("Split this up");
    writeNote("And rename it");
    await click(sendButton());
    await click(container.querySelector('.csbox-actions .mi[data-action="comment"]'));
    expect(note().value).toBe("And rename it");
    expect(sendCalls()).toEqual([]);
  });

  it("keeps a pending draft through recovery and sends it once the workspace is ready", async () => {
    await mount("ready");
    await openChangeset(changeset);
    await anchorComment("Split this up");
    writeNote("And rename it");
    const field = note();
    expect(sendButton().disabled).toBe(false);
    expect(explanation()).toBe("");

    await workspaceBecomes("recovery_blocked");
    expect(sendButton().disabled).toBe(true);
    expect(explanation()).toBe(workspaceTakesNoNotesText);
    expect(note()).toBe(field);
    expect(note().value).toBe("And rename it");
    expect(container.textContent).toContain("Split this up");
    expect(container.textContent).toContain("new line");

    await workspaceBecomes("ready");
    expect(sendButton().disabled).toBe(false);
    expect(explanation()).toBe("");
    await click(sendButton());
    expect(sendCalls()).toEqual(["workspace.ensure_conversation", "thread.post"]);
    const { messages } = calls.find(({ method }) => method === "thread.post").params;
    expect(messages.map(({ body }) => body)).toEqual(expect.arrayContaining(["Split this up", "And rename it"]));
    expect(note().value).toBe("");
    expect(container.textContent).not.toContain("Split this up");
  });

  it("checks the cached status again as it sends, refusing before any RPC", async () => {
    await mount("ready");
    await openChangeset(changeset);
    await anchorComment("Split this up");
    writeNote("And rename it");

    await holdWorkspace("recovery_blocked");
    expect(sendButton().disabled).toBe(false); // the pane has not repainted yet
    await click(sendButton());

    expect(sendCalls()).toEqual([]);
    expect(note().value).toBe("And rename it");
    expect(container.textContent).toContain("Split this up");
    expect(document.body.textContent).toContain(workspaceTakesNoNotesText);
    expect(sendButton().disabled).toBe(true);

    await workspaceBecomes("ready");
    await click(sendButton());
    expect(sendCalls()).toEqual(["workspace.ensure_conversation", "thread.post"]);
  });
});

describe("the rest of the box in a workspace that needs recovery", () => {
  it("still commits from the menu", async () => {
    await mount("recovery_blocked");
    writeNote("Keep this work");
    await click(container.querySelector('.csbox-actions .mi[data-action="commit"]'));
    expect(calls.some(({ method }) => method === "git.commit")).toBe(true);
    expect(sendCalls()).toEqual([]);
  });

  it("stays disabled when a toolbar action settles", async () => {
    await mount("recovery_blocked");
    await click(container.querySelector(".gtfetch"));
    expect(calls.some(({ method }) => method === "git.fetch")).toBe(true);
    expect(sendButton().disabled).toBe(true);
  });

  it("catches up when a hidden pane is shown again", async () => {
    await mount("ready");
    pane.setVisible(false);
    await workspaceBecomes("recovery_blocked");
    pane.setVisible(true);
    await settle();
    expect(sendButton().disabled).toBe(true);
    expect(explanation()).toBe(workspaceTakesNoNotesText);
  });

  it("draws the diff for a held note on a machine that has not read it yet", async () => {
    await mount("recovery_blocked");
    writeNote("Sent later");
    pane.dispose();
    await wipeCache();
    container.innerHTML = "";

    await mount("recovery_blocked");
    expect(note().value).toBe("Sent later");
    expect(container.querySelector('.rrow[data-sel="review"]').classList.contains("sel")).toBe(true);
    expect(container.querySelector(".cdetail-host").textContent).toContain("new line");
  });
});
