import { describe, it, expect } from "vitest";
import { pickDevice, resolveLegacyRoute } from "../src/core/routeResolve.js";
import { routeFromHash } from "../src/core/router.js";

// One feed's worth of rows in the new items[] shape (bridge board.list).
const items = [
  { kind: "branch", project_id: "p1", branch: "main", primary: true, worktree_id: "wt-main", run_id: null, task_id: null },
  { kind: "branch", project_id: "p1", branch: "build/login", run_id: "run-1", worktree_id: "wt-1", task_id: "task-9" },
  { kind: "branch", project_id: "p2", branch: "detached-head", run_id: "run-2", worktree_id: "wt-2", task_id: null },
  { kind: "task", project_id: "p2", branch: null, task_id: "task-3", run_id: null, worktree_id: null },
];

describe("resolveLegacyRoute", () => {
  it("resolves a run id to its branch, carrying the canonical tab", () => {
    expect(resolveLegacyRoute({ kind: "run", id: "run-1", tab: "files" }, { items })).toEqual({
      name: "branch", projectId: "p1", branch: "build/login", tab: "files",
    });
    expect(resolveLegacyRoute({ kind: "run", id: "run-2" }, { items })).toEqual({
      name: "branch", projectId: "p2", branch: "detached-head", tab: "changes",
    });
  });

  it("resolves a worktree id to its branch", () => {
    expect(resolveLegacyRoute({ kind: "worktree", id: "wt-1", tab: "changes" }, { items })).toEqual({
      name: "branch", projectId: "p1", branch: "build/login", tab: "changes",
    });
  });

  // A project's own checkout is not a surface any more — a project is the
  // template workspaces are cut from — so there is no kind to look one up by.
  // `#/project/<id>` opens the project's own page, which is a `project` ref
  // like any other work URL that named no machine.
  it("has no primary-checkout kind to resolve", () => {
    expect(resolveLegacyRoute({ kind: "primary", projectId: "p1", tab: "files" }, { items })).toBeNull();
    expect(routeFromHash("#/project/p1")).toEqual({
      name: "resolve", kind: "project", projectId: "p1", route: { name: "project", projectId: "p1", tab: "tasks" },
    });
  });

  it("resolves a task id to its task, keeping the stage deep-link", () => {
    expect(resolveLegacyRoute({ kind: "task", id: "task-3" }, { items })).toEqual({
      name: "task", projectId: "p2", id: "task-3",
    });
    expect(resolveLegacyRoute({ kind: "task", id: "task-3", stage: "s2" }, { items })).toEqual({
      name: "task", projectId: "p2", id: "task-3", stage: "s2",
    });
  });

  // Dedup: a task whose implementation is in flight has no row of its own —
  // its branch row carries the task id. The branch IS the nearest surface.
  it("resolves a task being implemented to the branch that carries it", () => {
    expect(resolveLegacyRoute({ kind: "task", id: "task-9", stage: "s1" }, { items })).toEqual({
      name: "branch", projectId: "p1", branch: "build/login", tab: "changes",
    });
  });

  // A task push deep-links by the tracker task's id alone (#191): the board
  // feed carries every watched task as a `tracker_task` row, and the one a
  // push names is watched, so the row is there to say its project.
  it("resolves a watched tracker task to its page on the tracker", () => {
    const tracked = [
      ...items,
      { kind: "tracker_task", project_id: "p1", task_id: "task-01T", number: 7, deviceId: "dev-1" },
    ];
    expect(resolveLegacyRoute({ kind: "task", id: "task-01T" }, { items: tracked })).toEqual({
      name: "trackerTask", projectId: "p1", taskId: "task-01T", deviceId: "dev-1",
    });
    expect(routeFromHash("#/tasks/task-01T")).toMatchObject({ name: "resolve", kind: "task", id: "task-01T" });
  });

  // An agent push deep-links by its conversation owner's run id (#191). A
  // workspace's run opens the workspace, which the feed's workspace records
  // say even when the run's own row does not.
  it("resolves a workspace's run id to the workspace", () => {
    const workspaces = [{ id: "ws-1", project_id: "p1", entity_id: "run-ws", deviceId: "dev-1" }];
    const withRun = [...items, { kind: "branch", project_id: "p1", branch: "push-x", run_id: "run-ws", worktree_id: "wt-ws", deviceId: "dev-1" }];
    expect(resolveLegacyRoute({ kind: "run", id: "run-ws" }, { items: withRun, workspaces })).toEqual({
      name: "workspace", projectId: "p1", workspaceId: "ws-1", tab: "changes", deviceId: "dev-1",
    });
  });

  // The project agent's conversation is owned by a project scratch run, whose
  // own row names a branch after the project: its push means the project.
  it("resolves a project's run id to the project, not its scratch branch", () => {
    const projects = [{ project_id: "p1", name: "Build", entity_id: "run-proj", deviceId: "dev-1" }];
    const withScratch = [...items, { kind: "branch", project_id: "p1", branch: "Build", run_id: "run-proj", deviceId: "dev-1" }];
    expect(resolveLegacyRoute({ kind: "run", id: "run-proj" }, { items: withScratch, projects })).toEqual({
      name: "project", projectId: "p1", deviceId: "dev-1",
    });
    expect(resolveLegacyRoute({ kind: "run", id: "run-proj" }, { items: withScratch, projects }, { homeDeviceId: "dev-1" })).toEqual({
      name: "project", projectId: "p1", deviceId: "dev-1",
    });
    expect(routeFromHash("#/task/run-proj")).toMatchObject({ name: "resolve", kind: "run", id: "run-proj" });
  });

  it("prefers the row in the project the URL named", () => {
    const ambiguous = [
      { kind: "branch", project_id: "p2", branch: "same-name", worktree_id: "wt-x" },
      { kind: "branch", project_id: "p1", branch: "the-one", worktree_id: "wt-x" },
    ];
    expect(resolveLegacyRoute({ kind: "worktree", projectId: "p1", id: "wt-x" }, { items: ambiguous })).toEqual({
      name: "branch", projectId: "p1", branch: "the-one", tab: "changes",
    });
  });

  it("answers null when nothing in the feed carries that id", () => {
    expect(resolveLegacyRoute({ kind: "run", id: "gone" }, { items })).toBeNull();
    expect(resolveLegacyRoute({ kind: "worktree", projectId: "p9", id: "gone" }, { items })).toBeNull();
    expect(resolveLegacyRoute({ kind: "task", id: "nope" }, { items })).toBeNull();
    expect(resolveLegacyRoute({ kind: "run", id: "run-1" }, { items: [] })).toBeNull();
    expect(resolveLegacyRoute({ kind: "run", id: "run-1" }, { items: undefined })).toBeNull();
    expect(resolveLegacyRoute({ kind: "run", id: "run-1" }, {})).toBeNull();
  });

  // A row with no branch name cannot address a branch URL; the inbox is where
  // an unaddressable entity belongs.
  it("answers null for a row that has no branch to open", () => {
    const nameless = [{ kind: "branch", project_id: "p1", branch: null, run_id: "run-7" }];
    expect(resolveLegacyRoute({ kind: "run", id: "run-7" }, { items: nameless })).toBeNull();
  });

  it("answers null for a ref it has no rule for", () => {
    expect(resolveLegacyRoute({ kind: "mystery", id: "x" }, { items })).toBeNull();
    expect(resolveLegacyRoute(null, { items })).toBeNull();
  });
});

// Every device mints a `proj-1`, so a legacy id can name work on more than one
// machine at once. Which one the reader meant is a policy, not a lookup: the
// home device first, then whichever device the account lists first.
describe("pickDevice", () => {
  const onA = { deviceId: "dev-a", branch: "a" };
  const onB = { deviceId: "dev-b", branch: "b" };

  it("prefers the candidate on the home device", () => {
    expect(pickDevice([onB, onA], { homeDeviceId: "dev-a", deviceOrder: ["dev-b", "dev-a"] })).toBe(onA);
  });

  it("falls back to the first online device in the account's order", () => {
    expect(pickDevice([onB, onA], { homeDeviceId: null, deviceOrder: ["dev-b", "dev-a"] })).toBe(onB);
    expect(pickDevice([onB, onA], { homeDeviceId: null, deviceOrder: ["dev-a", "dev-b"] })).toBe(onA);
    // A home device with nothing among the candidates says nothing about them.
    expect(pickDevice([onB, onA], { homeDeviceId: "dev-z", deviceOrder: ["dev-a"] })).toBe(onA);
  });

  it("falls back to the first candidate when no policy names any of them", () => {
    expect(pickDevice([onB, onA], { homeDeviceId: null, deviceOrder: [] })).toBe(onB);
    expect(pickDevice([onB, onA], {})).toBe(onB);
    expect(pickDevice([onB, onA])).toBe(onB);
  });

  it("answers null when there is nothing to pick", () => {
    expect(pickDevice([], { homeDeviceId: "dev-a", deviceOrder: ["dev-a"] })).toBeNull();
    expect(pickDevice(null, {})).toBeNull();
  });
});

describe("resolveLegacyRoute across devices", () => {
  // Both machines mint a `proj-1`, and a legacy id can name a checkout in each
  // of them: the same worktree id on two devices is two different checkouts.
  const checkoutOn = (deviceId, branch) => ({
    kind: "branch", project_id: "proj-1", branch, worktree_id: "wt-1", deviceId,
  });
  const collision = { items: [checkoutOn("dev-b", "their-main"), checkoutOn("dev-a", "main")] };
  const policy = { homeDeviceId: "dev-a", deviceOrder: ["dev-b", "dev-a"] };

  it("picks the home device's copy when a project id collides", () => {
    expect(resolveLegacyRoute({ kind: "worktree", projectId: "proj-1", id: "wt-1" }, collision, policy)).toEqual({
      name: "branch", deviceId: "dev-a", projectId: "proj-1", branch: "main", tab: "changes",
    });
  });

  it("picks the first online device when there is no home device", () => {
    expect(resolveLegacyRoute({ kind: "worktree", projectId: "proj-1", id: "wt-1" }, collision, { homeDeviceId: null, deviceOrder: ["dev-b", "dev-a"] })).toEqual({
      name: "branch", deviceId: "dev-b", projectId: "proj-1", branch: "their-main", tab: "changes",
    });
  });

  it("ignores the policy when only one device carries the id", () => {
    const only = { items: [checkoutOn("dev-b", "their-main")] };
    expect(resolveLegacyRoute({ kind: "worktree", projectId: "proj-1", id: "wt-1" }, only, policy)).toEqual({
      name: "branch", deviceId: "dev-b", projectId: "proj-1", branch: "their-main", tab: "changes",
    });
  });

  // A URL that names a machine is not asking which one: `#/device/<d>/project/
  // <p>` says it outright, and the home device's `proj-1` is not what it meant.
  it("opens the device the URL named rather than asking the policy", () => {
    expect(resolveLegacyRoute({ kind: "worktree", projectId: "proj-1", id: "wt-1", deviceId: "dev-b" }, collision, policy)).toEqual({
      name: "branch", deviceId: "dev-b", projectId: "proj-1", branch: "their-main", tab: "changes",
    });
  });

  it("answers nothing when the device the URL named carries no such row", () => {
    expect(resolveLegacyRoute({ kind: "worktree", projectId: "proj-1", id: "wt-1", deviceId: "dev-z" }, collision, policy)).toBeNull();
  });

  it("carries the device onto a resolved task too", () => {
    const tasks = { items: [{ kind: "task", project_id: "proj-1", task_id: "i-1", branch: null, deviceId: "dev-b" }] };
    expect(resolveLegacyRoute({ kind: "task", id: "i-1", stage: "s2" }, tasks, policy)).toEqual({
      name: "task", deviceId: "dev-b", projectId: "proj-1", id: "i-1", stage: "s2",
    });
  });
});

// A work URL with no device in it asks which machine holds that project. The
// answer is the same policy, read off the whole account's feed — and a plain
// folder has no work row at all, so the projects are searched beside the rows.
describe("resolveLegacyRoute for a project with no device named", () => {
  const branchRoute = { name: "branch", projectId: "proj-1", branch: "main", tab: "changes" };
  const ref = { name: "resolve", kind: "project", projectId: "proj-1", route: branchRoute };
  const policy = { homeDeviceId: "dev-a", deviceOrder: ["dev-b", "dev-a"] };

  it("stamps the picked device onto the route the URL meant", () => {
    const feed = {
      items: [
        { kind: "branch", project_id: "proj-1", branch: "their-main", deviceId: "dev-b" },
        { kind: "branch", project_id: "proj-1", branch: "main", deviceId: "dev-a" },
      ],
      projects: [],
    };
    expect(resolveLegacyRoute(ref, feed, policy)).toEqual({ ...branchRoute, deviceId: "dev-a" });
    expect(resolveLegacyRoute(ref, feed, { homeDeviceId: null, deviceOrder: ["dev-b", "dev-a"] })).toEqual({
      ...branchRoute, deviceId: "dev-b",
    });
  });

  it("finds a plain folder through the projects when no row carries it", () => {
    const feed = { items: [], projects: [{ id: "proj-1", name: "notes", deviceId: "dev-b" }] };
    expect(resolveLegacyRoute(ref, feed, policy)).toEqual({ ...branchRoute, deviceId: "dev-b" });
    // project.list rows name the project the wire's way; both halves read.
    const wire = { items: [], projects: [{ project_id: "proj-1", deviceId: "dev-a" }] };
    expect(resolveLegacyRoute(ref, wire, policy)).toEqual({ ...branchRoute, deviceId: "dev-a" });
  });

  it("answers null when no device carries that project at all", () => {
    expect(resolveLegacyRoute(ref, { items: [], projects: [] }, policy)).toBeNull();
  });

  // The project's own page names a project and nothing else, so the machine is
  // the whole of what is missing — and a project nobody has cut a workspace in
  // yet has no row anywhere but the project list. It still has to open.
  it("resolves the project's own page off the projects alone", () => {
    // A project route names its tab, and Tasks is the one a bare link opens (#46).
    const page = { name: "project", projectId: "proj-1", tab: "tasks" };
    const empty = { items: [], workspaces: [], projects: [{ project_id: "proj-1", deviceId: "dev-b" }] };
    expect(resolveLegacyRoute({ ...ref, route: page }, empty, policy)).toEqual({ ...page, deviceId: "dev-b" });
    expect(resolveLegacyRoute({ ...ref, route: page }, { items: [], projects: [] }, policy)).toBeNull();
    // The end-to-end hop: the URL a reader pasted, and the page it opens.
    const hash = routeFromHash("#/project/proj-1");
    expect(resolveLegacyRoute(hash, empty, policy)).toEqual({ ...page, deviceId: "dev-b" });
  });

  // A workspace is a checkout on one machine, and a fresh one has no work rows
  // yet: the feed's workspaces answer for it, exactly as the projects do for a
  // plain folder. The whole hop, from the URL a reader pasted to the route the
  // app opens.
  it("answers a device-less workspace URL from the feed's workspaces", () => {
    const parked = routeFromHash("#/project/proj-1/workspace/w1/files");
    expect(parked).toEqual({
      name: "resolve", kind: "project", projectId: "proj-1",
      route: { name: "workspace", projectId: "proj-1", workspaceId: "w1", tab: "files" },
    });
    const feed = { items: [], projects: [], workspaces: [{ id: "w1", project_id: "proj-1", deviceId: "dev-b" }] };
    expect(resolveLegacyRoute(parked, feed, policy)).toEqual({ ...parked.route, deviceId: "dev-b" });
  });
});

it("resolves a device-less settings section against the chosen copy of a project", () => {
  const ref = routeFromHash("#/project/p1/settings/agent-defaults?agent=agent%2F1");
  const projects = ["one", "two"].map(deviceId => ({ project_id: "p1", deviceId }));
  expect(resolveLegacyRoute(ref, { projects }, { homeDeviceId: "two" })).toEqual({
    name: "project", projectId: "p1", tab: "settings", section: "agent-defaults", deviceId: "two", agent: "agent/1",
  });
});
