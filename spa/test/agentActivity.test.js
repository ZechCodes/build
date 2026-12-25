// @vitest-environment jsdom
// An agent's live activity in the floating panels under its conversation's
// header (#212): which categories stand, what they count, and which is open.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { surfacesSnapshot } from "./surfacesFixture.js";
import { mountAgentActivity } from "../src/core/agentActivity.js";
import { SURFACE_PILL_GRACE_MS } from "../src/core/agentSurfacesModel.js";

vi.mock("../src/core/localCache.js", () => import("./memoryCache.js"));
vi.mock("../src/core/localUiStore.js", () => import("./memoryUiStore.js"));

const EVERYTHING = surfacesSnapshot({ tasks: [{ id: "task-1", number: 7, title: "Hear this", state: "in_progress" }] });
const DONE_SHELLS = { shells: [{ id: "sh1", description: "cargo test", state: "done" }] };
const RUNNING_SHELLS = { shells: [{ id: "sh1", description: "cargo test", state: "running" }] };

let activity, mounts = 0, key;
const host = () => document.querySelector("#host");
const pills = () => [...host().querySelectorAll("[data-floating-panel]")];
const pill = (kind) => host().querySelector(`[data-floating-panel="${kind}"]`);
const open = () => pills().find((each) => each.getAttribute("aria-expanded") === "true")?.dataset.floatingPanel ?? null;
const body = () => host().querySelector("[data-floating-panels-body]");
const settle = async () => { for (let turn = 0; turn < 10; turn += 1) await Promise.resolve(); await activity.settled(); };

async function mount(surfaces, over = {}) {
  activity = mountAgentActivity(host(), { key, onOpenThreadItem: () => {}, ...over });
  await activity.ready;
  activity.set(surfaces);
}

beforeEach(() => {
  key = `run-${(mounts += 1)}:agent-1`;
  document.body.innerHTML = '<div><header></header><div id="host"></div><div id="scroll"></div><textarea></textarea></div>';
});
afterEach(() => { activity?.dispose(); activity = null; vi.useRealTimers(); });

describe("the activity pill", () => {
  it("stands its categories in one order, each with an icon, a name and its count", async () => {
    await mount(EVERYTHING);
    expect(pills().map((each) => each.getAttribute("aria-label"))).toEqual([
      "Agents, 1", "Shells, 1", "Tasks, 1", "Workflows, 1", "Todos, 0/1",
    ]);
    expect(pills().every((each) => each.querySelector("svg"))).toBe(true);
    expect(pill("subagents").querySelector(".lucide-bot")).not.toBeNull();
    expect(pill("tasks").querySelector(".lucide-square-check")).not.toBeNull();
  });

  it("shows only what the agent has, and nothing for an agent with none", async () => {
    await mount(null);
    expect(host().hidden).toBe(true);
    activity.set(RUNNING_SHELLS);
    expect(pills().map((each) => each.dataset.floatingPanel)).toEqual(["shells"]);
  });

  it("lets a finished category linger for its grace, then go", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    await mount(RUNNING_SHELLS);
    activity.set(DONE_SHELLS);
    expect(pill("shells").getAttribute("aria-label")).toBe("Shells, 0");
    vi.advanceTimersByTime(SURFACE_PILL_GRACE_MS + 1);
    expect(host().hidden).toBe(true);
  });

  it("keeps an open category past its grace, and counts the grace from its closing", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    await mount(RUNNING_SHELLS);
    pill("shells").click();
    await settle();
    activity.set(DONE_SHELLS);
    vi.advanceTimersByTime(SURFACE_PILL_GRACE_MS * 2);
    expect(open()).toBe("shells");
    pill("shells").click();
    await settle();
    vi.advanceTimersByTime(SURFACE_PILL_GRACE_MS - 1000);
    expect(pill("shells")).not.toBeNull();
    vi.advanceTimersByTime(2000);
    expect(host().hidden).toBe(true);
  });
});

describe("the grace a finished category keeps", () => {
  beforeEach(() => vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] }));

  it("counts from when the work was last seen, not from when it was handed over", async () => {
    await mount(null);
    activity.set(RUNNING_SHELLS, Date.now() - SURFACE_PILL_GRACE_MS - 1);
    expect(pill("shells")).not.toBeNull();
    activity.set(DONE_SHELLS);
    expect(host().hidden).toBe(true);
  });

  it("waits on one timer at a time, none for running work and none once disposed", async () => {
    await mount(RUNNING_SHELLS);
    expect(vi.getTimerCount()).toBe(0);
    activity.set(DONE_SHELLS);
    expect(vi.getTimerCount()).toBe(1);
    activity.set({ ...DONE_SHELLS, checklist: [{ id: "c2", subject: "another", state: "pending" }] });
    expect(vi.getTimerCount()).toBe(1);
    activity.dispose();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("drops a finished category while another stands open", async () => {
    await mount(EVERYTHING);
    pill("shells").click();
    activity.set({ ...EVERYTHING, ...DONE_SHELLS });
    pill("checklist").click();
    await settle();
    vi.advanceTimersByTime(SURFACE_PILL_GRACE_MS + 1);
    expect(pills().map((each) => each.dataset.floatingPanel)).not.toContain("shells");
    expect(open()).toBe("checklist");
  });
});

describe("the open category", () => {
  it("shows the agent's own rows and keeps them current", async () => {
    await mount(RUNNING_SHELLS);
    pill("shells").click();
    expect(open()).toBe("shells");
    await vi.waitFor(() => expect(body().textContent).toContain("cargo test"));
    const row = body().querySelector(".surface-row");
    activity.set({ shells: [{ ...RUNNING_SHELLS.shells[0], description: "cargo clippy" }] });
    expect(body().textContent).toContain("cargo clippy");
    expect(body().querySelector(".surface-row")).toBe(row);
  });

  it("switches at once, and the last of several quick presses stands", async () => {
    await mount(EVERYTHING);
    pill("shells").click();
    pill("tasks").click();
    expect(open()).toBe("tasks");
    pill("tasks").click();
    pill("workflows").click();
    expect(open()).toBe("workflows");
    await settle();
    expect(open()).toBe("workflows");
    await vi.waitFor(() => expect(body().textContent).toContain("Review sweep"));
    expect(body().textContent).not.toContain("cargo test");
  });

  it("is remembered for this conversation, and only this one", async () => {
    await mount(EVERYTHING);
    pill("shells").click();
    await settle();
    activity.dispose();
    await mount(EVERYTHING);
    expect(open()).toBe("shells");
    activity.dispose();
    key = `${key}-other`;
    await mount(EVERYTHING);
    expect(open()).toBeNull();
  });

  it("comes back with its category, unless the reader closed it", async () => {
    await mount(EVERYTHING);
    pill("checklist").click();
    await settle();
    activity.set(RUNNING_SHELLS);
    expect(open()).toBeNull();
    activity.set(EVERYTHING);
    expect(open()).toBe("checklist");
    pill("checklist").click();
    await settle();
    activity.set(RUNNING_SHELLS);
    activity.set(EVERYTHING);
    expect(open()).toBeNull();
  });

  it("opens the call a row came from", async () => {
    const onOpenThreadItem = vi.fn();
    await mount(EVERYTHING, { onOpenThreadItem });
    pill("subagents").click();
    await vi.waitFor(() => expect(body().querySelector("[data-call-sequence]")).not.toBeNull());
    body().querySelector("[data-call-sequence]").click();
    expect(onOpenThreadItem).toHaveBeenCalledWith(12);
    expect(open()).toBe("subagents");
  });

  it("empties once closed, and leaves nothing behind when disposed", async () => {
    await mount(EVERYTHING);
    pill("shells").click();
    await vi.waitFor(() => expect(body().textContent).toContain("cargo test"));
    pill("shells").click();
    await vi.waitFor(() => expect(body().textContent).toBe(""));
    activity.dispose();
    expect(host().childElementCount).toBe(0);
    activity.set(EVERYTHING);
    expect(host().childElementCount).toBe(0);
  });
});
