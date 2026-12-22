// @vitest-environment jsdom
// The Changes surface over the split wire: git.status carries shape, each
// file's body comes from git.diff, and a shape that has not moved is answered
// with a key rather than a diff.

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
import { mountGitPane } from "../src/core/gitPane.js";
import { refetchEverything } from "../src/core/changeEvents.js";
import { COLLAPSED_PREVIEW_ROWS } from "../src/core/fileEntries.js";
import { scopeFor } from "../src/core/cacheScope.js";
import { wipeCache, writeCached } from "../src/core/localCache.js";
import { FILE_DIFF_RECORD_KIND } from "../src/core/fileDiffs.js";
import { unchangedStatus, worktreeOf } from "./gitWireFixture.js";

globalThis.indexedDB = new IDBFactory();
globalThis.IDBKeyRange = IDBKeyRange;

const testCacheScope = scopeFor("dev-1");

const log = () => ({
  branch: "main",
  commits: [{ hash: "a".repeat(40), short: "aaaaaaa", subject: "earlier work", author: "Ada", email: "z@x", time: 1 }],
  more: false,
});

const settle = async () => {
  for (let i = 0; i < 20; i++) await new Promise((resolve) => setTimeout(resolve, 0));
};

const click = async (element) => {
  element.dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
  await settle();
};

/** Mount the pane over a worktree fixture; `answers` overrides one verb. */
async function mount({ tree, answers = {}, scope = { project_id: "p1" }, cacheScope = null } = {}) {
  const calls = [];
  const callRpc = vi.fn(async (method, params) => {
    calls.push({ method, params });
    if (answers[method]) return answers[method](params);
    if (method === "git.status") return tree.status();
    if (method === "git.diff") return tree.diff(params);
    if (method === "git.log") return log();
    return {};
  });
  const container = document.createElement("div");
  document.body.appendChild(container);
  const pane = mountGitPane(container, { scope, callRpc, cacheScope });
  await settle();
  return { container, pane, calls, callRpc };
}

const pathsAsked = (calls) => calls.filter((call) => call.method === "git.diff").map((call) => call.params.paths);
const fileOf = (container, path) => [...container.querySelectorAll(".file")].find((file) => file.dataset.key.endsWith(path));
const rowsIn = (element) => element.querySelectorAll("tr").length;

/** A bridge that refuses the first body it is asked for — busy, or a connection
 *  blip — and answers every one after it, while the shape never moves. */
function refusingTheFirstBody(tree) {
  const held = tree.status();
  let refused = false;
  return {
    "git.status": (params) => (params.if_status_key === held.status_key ? unchangedStatus(held) : held),
    "git.diff": (params) => {
      if (refused) return tree.diff(params);
      refused = true;
      return Promise.reject(new Error("bridge busy"));
    },
  };
}

beforeEach(async () => {
  await wipeCache();
  document.body.innerHTML = "";
});

afterEach(() => {
  vi.useRealTimers();
  document.body.innerHTML = "";
});

describe("the shape and its bodies", () => {
  it("defers hidden cache changes and resumes from records without another wire read", async () => {
    const tree = worktreeOf({ "src/a.js": "before" });
    const { container, pane, calls } = await mount({ tree, cacheScope: testCacheScope, scope: { worktree_id: "wt-1", project_id: "p1" } });
    await vi.waitFor(() => expect(container.textContent).toContain("before"));
    pane.setVisible(false);
    const before = container.innerHTML;
    tree.write("src/a.js", "after");
    await writeCached(testCacheScope.address({ entityId: "wt-1", kind: "status" }), tree.status());
    const [body] = tree.diff({ paths: ["src/a.js"] }).files;
    await writeCached(testCacheScope.address({ entityId: "wt-1", kind: FILE_DIFF_RECORD_KIND, sub: "src/a.js" }), {
      content_key: body.content_key, patch: body.patch, truncated: false,
    });
    await settle();
    expect(container.innerHTML).toBe(before);
    const wireCount = calls.length;
    pane.setVisible(true);
    await vi.waitFor(() => expect(container.textContent).toContain("after"));
    expect(calls.length).toBe(wireCount);
    pane.dispose();
  });

  it("remembers a hidden push for a checkout only this pane reads", async () => {
    const tree = worktreeOf({ "src/a.js": "before" });
    const { container, pane, calls } = await mount({ tree, cacheScope: testCacheScope });
    pane.setVisible(false);
    const before = calls.filter(({ method }) => method === "git.status").length;
    tree.write("src/a.js", "after");
    refetchEverything();
    await settle();
    expect(calls.filter(({ method }) => method === "git.status")).toHaveLength(before);
    pane.setVisible(true);
    await settle();
    expect(calls.filter(({ method }) => method === "git.status")).toHaveLength(before + 1);
    expect(container.textContent).toContain("after");
    pane.dispose();
  });
  it("opens workspace directories on every change not represented by their push target", async () => {
    const tree = worktreeOf({ "dirty.js": "dirty" });
    const aggregatePatch = tree.wholePatch();
    const { container, pane, calls } = await mount({
      tree,
      scope: { workspace_id: "ws-1", source_id: "dir-1" },
      cacheScope: testCacheScope,
      answers: {
        "git.unpushed": () => ({
          patch: aggregatePatch,
          diff_key: "all-1",
          base: { kind: "push_target", label: "fork/main" },
          file_edited_at: {},
        }),
      },
    });
    expect(container.querySelector('.rrow[data-sel="review"]')).toBeTruthy();
    expect(container.querySelector('.rrow[data-sel="review"] .rsub').textContent).toBe("vs fork/main");
    expect(container.textContent).toContain("dirty");
    expect(calls.some(({ method, params }) => method === "git.unpushed" && params.workspace_id === "ws-1")).toBe(true);
    pane.dispose();
  });

  it("draws the shape's files, then their bodies from git.diff", async () => {
    const tree = worktreeOf({ "src/a.js": "new line", "src/b.js": "second" });
    const { container, pane, calls } = await mount({ tree });
    expect(pathsAsked(calls)).toEqual([["src/a.js", "src/b.js"]]);
    expect(container.textContent).toContain("new line");
    expect(container.textContent).toContain("second");
    pane.dispose();
  });

  it("sends the status key it holds, and does nothing at all with an unchanged answer", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const tree = worktreeOf({ "src/a.js": "new line" });
    const held = tree.status();
    const { container, pane, calls } = await mount({ tree, answers: { "git.status": () => held } });
    const stack = container.querySelector(".dstack");
    const before = fileOf(container, "src/a.js");
    const writes = [];
    const observer = new window.MutationObserver((records) => writes.push(...records));
    observer.observe(stack, { childList: true, subtree: true, characterData: true, attributes: true });

    calls.length = 0;
    let unchangedAsked = 0;
    const { status_key } = held;
    const answers = { "git.status": (params) => (params.if_status_key === status_key ? (unchangedAsked++, unchangedStatus(held)) : held) };
    // the pane's own poll re-asks with the key it holds
    const { container: second, pane: secondPane, calls: secondCalls } = await mount({ tree, answers });
    refetchEverything();
    await vi.advanceTimersByTimeAsync(0);
    await settle();
    expect(unchangedAsked).toBeGreaterThan(0);
    expect(second.textContent).toContain("new line");
    observer.disconnect();
    expect(writes).toEqual([]);
    expect(fileOf(container, "src/a.js")).toBe(before);
    expect(pathsAsked(secondCalls)).toEqual([["src/a.js"]]);
    secondPane.dispose();
    pane.dispose();
  });

  it("asks again only for the file whose content moved", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const tree = worktreeOf({ "src/a.js": "new line", "src/b.js": "second" });
    const { container, pane, calls } = await mount({ tree });
    const held = fileOf(container, "src/b.js");
    calls.length = 0;
    tree.write("src/a.js", "the agent moved on");
    refetchEverything();
    await vi.advanceTimersByTimeAsync(0);
    await settle();
    expect(pathsAsked(calls)).toEqual([["src/a.js"]]);
    expect(container.textContent).toContain("the agent moved on");
    expect(fileOf(container, "src/b.js")).toBe(held);
    pane.dispose();
  });

  it("leaves a file the reader folded shut unfetched until they open it again", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const tree = worktreeOf({ "src/a.js": "new line", "src/b.js": "second" });
    const { container, pane, calls } = await mount({ tree });
    const head = () => fileOf(container, "src/a.js").querySelector(".fhead");
    await click(head()); // capped → shut
    expect(fileOf(container, "src/a.js").classList.contains("collapsed")).toBe(true);

    calls.length = 0;
    tree.write("src/a.js", "the agent moved on");
    refetchEverything();
    await vi.advanceTimersByTimeAsync(0);
    await settle();
    expect(pathsAsked(calls)).toEqual([]);
    expect(container.textContent).not.toContain("the agent moved on");

    await click(head()); // shut → open, which is when the body is worth having
    expect(pathsAsked(calls)).toEqual([["src/a.js"]]);
    expect(container.textContent).toContain("the agent moved on");
    pane.dispose();
  });

  it("asks again after a body fetch fails, even though the shape has not moved", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const tree = worktreeOf({ "src/a.js": "new line" });
    const { container, pane, calls } = await mount({ tree, answers: refusingTheFirstBody(tree) });
    expect(container.textContent).toContain("loading…");

    refetchEverything();
    await vi.advanceTimersByTimeAsync(0);
    await settle();
    expect(pathsAsked(calls)).toEqual([["src/a.js"], ["src/a.js"]]);
    expect(container.textContent).toContain("new line");
    pane.dispose();
  });

  it("paints a body that landed while the reader was mid-draft on the next free turn", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const tree = worktreeOf({ "src/a.js": "new line" });
    const { container, pane } = await mount({ tree, answers: refusingTheFirstBody(tree) });
    const draft = container.querySelector(".csinput");
    draft.value = "a commit message being typed";

    refetchEverything();
    await vi.advanceTimersByTimeAsync(0);
    await settle();
    expect(container.textContent).not.toContain("new line"); // the draft holds the repaint

    draft.value = "";
    refetchEverything();
    await vi.advanceTimersByTimeAsync(0);
    await settle();
    expect(container.textContent).toContain("new line");
    pane.dispose();
  });

  it("draws a collapsed file's header and a peek, not its whole diff", async () => {
    const long = Array.from({ length: 20 }, (_unused, index) => `line ${index}`);
    const tree = worktreeOf({ "src/a.js": long });
    const { container, pane } = await mount({ tree });
    expect(rowsIn(fileOf(container, "src/a.js"))).toBe(23);
    await click(fileOf(container, "src/a.js").querySelector(".fhead")); // capped → shut
    expect(rowsIn(fileOf(container, "src/a.js"))).toBe(COLLAPSED_PREVIEW_ROWS);
    expect(fileOf(container, "src/a.js").textContent).toContain("src/a.js");
    pane.dispose();
  });
});

describe("files whose names display alike", () => {
  const CAFE = "caf\ufffd.txt";
  const NOTICE = "More than one file displays as this name";
  let mounted = null;
  afterEach(() => mounted?.dispose());

  /** A checkout where `rows` status rows read as CAFE beside one plain file,
   *  and git.diff refuses CAFE while more than one file does. */
  function collidingTree({ rows, files }) {
    const tree = worktreeOf({ [CAFE]: "the file left", "src/a.js": "plain" });
    const at = { rows, files };
    const answers = {
      "git.status": () => {
        const held = tree.status();
        const [cafe, plain] = held.files;
        const twins = Array.from({ length: at.rows }, (_unused, index) => ({ ...cafe, content_key: `${cafe.content_key}${index || ""}` }));
        return { ...held, files: [...twins, plain], files_truncated: at.files > at.rows, status_key: `s-${at.rows}-${at.files}` };
      },
      "git.diff": (params) => ({
        files: tree.diff(params).files.map((file) =>
          file.path === CAFE && at.files > 1
            ? { path: CAFE, content_key: "", patch: "", truncated: false, ambiguous: true }
            : file),
      }),
    };
    return { tree, answers, at };
  }

  const poll = async () => {
    refetchEverything();
    await vi.advanceTimersByTimeAsync(0);
    await settle();
  };
  const cafeAsks = (calls) => pathsAsked(calls).filter((paths) => paths.includes(CAFE)).length;

  it.each([
    ["both rows visible", 2, 0],
    ["one visible row", 1, 1],
  ])("draws the notice with %s, asks no more than once, and reads fresh once it clears", async (_unused, rows, asks) => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const { tree, answers, at } = collidingTree({ rows, files: 2 });
    const { container, pane, calls } = await mount({ tree, answers, cacheScope: testCacheScope });
    mounted = pane;
    await poll();
    await vi.waitFor(() => expect(container.textContent.split(NOTICE)).toHaveLength(rows + 1));
    await poll();
    expect(container.querySelectorAll(".file")).toHaveLength(rows + 1);
    expect(container.textContent.split(NOTICE)).toHaveLength(rows + 1);
    expect(container.textContent).not.toContain("the file left");
    expect(container.textContent).toContain("plain");
    expect(cafeAsks(calls)).toBe(asks);

    at.rows = 1;
    at.files = 1;
    await poll();
    await vi.waitFor(() => expect(container.textContent).toContain("the file left"));
    expect(container.textContent).not.toContain(NOTICE);
    expect(cafeAsks(calls)).toBe(asks + 1);
  });
});
