import { describe, it, expect } from "vitest";
import { navigationCatalog } from "../src/core/navigationModel.js";

describe("shared destination route links", () => {
  it("keeps route identities for the project workspace, named child, branch page and hosted task", () => {
    const urls = [
      ["#/device/d/project/p", "project"],
      ["#/device/d/project/p/workspace/w/changes", "workspace"],
      ["#/device/d/project/p/branch/main/files", "branch"],
      ["#/device/d/project/p/tasks/task-7", "trackerTask"],
      ["#/device/d/project/p/plan/old-plan", "task"],
    ];
    for (const [hash, name] of urls) {
      const route = routeFromHash(hash);
      expect(route.name).toBe(name);
      expect(routeFromHash(hashFromRoute(route))).toEqual(route);
    }
    // Retired project terminal tabs retain their Tasks alias. Terminal is a
    // console action; vocabulary does not turn the alias into a new page.
    expect(routeFromHash("#/device/d/project/p/term-2")).toEqual({ name: "project", deviceId: "d", projectId: "p", tab: "tasks" });
  });

  it("round-trips duplicate device-qualified workspace IDs with encoded source IDs", () => {
    const projects = ["one", "two"].map((deviceId) => ({ id: "proj-1", deviceId, name: "Build" }));
    const workspaces = ["one", "two"].map((deviceId) => ({ id: "ws-1", deviceId, project_id: "proj-1", name: "工作 / 🦊",
      directories: [{ id: "directory", source_id: "源码 / 🦊", is_git: true }] }));
    const catalog = navigationCatalog({ projects, workspaces });
    for (const destination of catalog.destinations) {
      expect(routeFromHash(destination.hash)).toEqual({ ...destination.route, tab: destination.route.tab || "tasks" });
      expect(destination.hash).toContain(`/device/${destination.deviceId}/`);
    }
  });

  it.each([
    "#/device/d/project/p/workspace/w/directory/s/files?path=a%2Fb&line=9&agent=a",
    "#/device/d/project/p/workspace/w/directory/s/changes?commit=deadbeef&agent=a",
    "#/device/d/project/p/workspace/w/tasks/task-7?view=board&agent=a",
    "#/device/d/project/p/tasks/task-7/c/tc-9",
    "#/device/d/project/p/files?source=s&path=a%2Fb&line=9&agent=a",
    "#/device/d/project/p/changes?source=s&commit=deadbeef&agent=a",
  ])("preserves Current link %s", (currentHash) => {
    const route = routeFromHash(currentHash);
    const catalog = navigationCatalog({ projects: [{ id: "p", deviceId: "d" }], workspaces: [{ id: "w", deviceId: "d", project_id: "p" }] },
      { route, currentHash });
    const current = catalog.destinations.find((destination) => destination.current);
    expect(current.route).toBe(route);
    expect(current.hash).toBe(currentHash);
  });
});
import { conversationRoute, routeFromHash, hashFromRoute, namesRetiredOverview, takePushOpenMark, withDeviceOrResolve } from "../src/core/router.js";

describe("saved review routes", () => {
  const route = { name: "trackerTask", deviceId: "d", projectId: "p", taskId: "task-7" };
  const commit = "a".repeat(40);

  it.each(["all", "since", "commit"])("round-trips the %s comparison with an encoded directory and path", (mode) => {
    const selected = { ...route, review: { revision: 3, mode, ...(mode === "commit" ? { commit } : {}),
      directoryId: "source / 🦊", path: "src/a b?#.js", side: "old", line: 42 } };
    const hash = hashFromRoute(selected);
    expect(hash).toContain(`/review/r3/${mode}${mode === "commit" ? `/${commit}` : ""}/source%20%2F%20%F0%9F%A6%8A/src/a%20b%3F%23.js?side=old&line=42`);
    expect(routeFromHash(hash)).toEqual(selected);
  });

  it.each(["files", "comments"])("keeps the %s phone tab in its URL", (view) => {
    const selected = { ...route, review: { revision: 1, mode: "all", directoryId: "dir", view } };
    expect(routeFromHash(hashFromRoute(selected))).toEqual(selected);
  });

  it("recognizes a bare revision route, and keeps comment links separate", () => {
    expect(routeFromHash("#/device/d/project/p/tasks/task-7/review/r2/all")).toEqual({
      ...route, review: { revision: 2, mode: "all" },
    });
    expect(routeFromHash("#/device/d/project/p/tasks/task-7/c/tc-9")).toEqual({ ...route, commentId: "tc-9" });
  });

  it("parks device-less review links without losing their selection", () => {
    const selected = { ...route, review: { revision: 2, mode: "all", directoryId: "dir", path: "lib/a.js", line: 4, side: "new" } };
    delete selected.deviceId;
    const parsed = routeFromHash(hashFromRoute(selected));
    expect(parsed).toEqual({ name: "resolve", kind: "project", projectId: "p", route: selected });
  });

  it("ignores invalid comparisons and line targets", () => {
    expect(routeFromHash("#/device/d/project/p/tasks/task-7/review/r0/all/dir")).toEqual(route);
    expect(routeFromHash("#/device/d/project/p/tasks/task-7/review/r1/missing/dir")).toEqual(route);
    expect(routeFromHash("#/device/d/project/p/tasks/task-7/review/r1/commit")).toEqual(route);
    expect(routeFromHash("#/device/d/project/p/tasks/task-7/review/r1/all/dir/a.js?line=-5&side=other&view=board")).toEqual({
      ...route, review: { revision: 1, mode: "all", directoryId: "dir", path: "a.js" },
    });
  });
});

// A work URL that names no device names no machine: every device mints a
// `proj-1`, so `#/project/proj-1/branch/main` parks on a resolve route carrying
// the route it meant, and the app looks the project up across the account. The
// cases below are about that inner route; the parking itself has its own
// section at the bottom.
const workRoute = (hash) => {
  const route = routeFromHash(hash);
  return route.name === "resolve" && route.route ? route.route : route;
};

describe("routeFromHash", () => {
  it("round-trips a page the project's agents made, and lands a page with no id on Tasks (#410)", () => {
    const route = { name: "project", deviceId: "d 1", projectId: "p", tab: "page", pageId: "launch-plan", agent: "a1" };
    expect(hashFromRoute(route)).toBe("#/device/d%201/project/p/page/launch-plan?agent=a1");
    expect(routeFromHash(hashFromRoute(route))).toEqual(route);
    expect(workRoute("#/project/p/page")).toEqual({ name: "project", projectId: "p", tab: "tasks" });
  });

  it.each(["terminal", "term-2"])("lands retired project %s deep links on Tasks", (tab) => {
    const hash = `#/device/d/project/p/${tab}`;
    expect(routeFromHash(hash)).toEqual({ name: "project", deviceId: "d", projectId: "p", tab: "tasks" });
    expect(hashFromRoute(routeFromHash(hash))).toBe("#/device/d/project/p");
    expect(workRoute(`#/project/p/${tab}`)).toEqual({ name: "project", projectId: "p", tab: "tasks" });
  });

  it("round-trips project Changes source, commit and conversation on the exact device", () => {
    const route = { name: "project", deviceId: "d 1", projectId: "p", tab: "changes", sourceId: "source / 🦊", commit: "deadbeef", agent: "a1" };
    expect(hashFromRoute(route)).toBe("#/device/d%201/project/p/changes?agent=a1&source=source+%2F+%F0%9F%A6%8A&commit=deadbeef");
    expect(routeFromHash(hashFromRoute(route))).toEqual(route);
    expect(workRoute("#/project/p/changes?source=docs&commit=abc")).toEqual({ name: "project", projectId: "p", tab: "changes", sourceId: "docs", commit: "abc" });
    expect(workRoute("#/project/p?source=docs&commit=abc")).toEqual({ name: "project", projectId: "p", tab: "tasks" });
    expect(workRoute("#/project/p/files?source=docs&commit=abc").commit).toBeUndefined();
  });
  it("round-trips project Files source, path, line and conversation", () => {
    const route = { name: "project", deviceId: "d1", projectId: "p", tab: "files", sourceId: "docs", file: "src/a b.js", line: 7, agent: "a1" };
    expect(hashFromRoute(route)).toBe("#/device/d1/project/p/files?agent=a1&source=docs&path=src%2Fa+b.js&line=7");
    expect(routeFromHash(hashFromRoute(route))).toEqual(route);
    expect(workRoute("#/project/p/files?source=docs")).toEqual({ name: "project", projectId: "p", tab: "files", sourceId: "docs" });
  });
  it("round-trips a workspace request to create an agent", () => {
    const route = { name: "workspace", deviceId: "d1", projectId: "p", workspaceId: "ws", tab: "changes", newAgent: true };
    expect(routeFromHash(hashFromRoute(route))).toEqual(route);
  });
  it("round-trips a routed task comment and a workspace commit", () => {
    const comment = { name: "trackerTask", deviceId: "d1", projectId: "p", taskId: "task-42", commentId: "tc-7" };
    expect(hashFromRoute(comment)).toBe("#/device/d1/project/p/tasks/task-42/c/tc-7");
    expect(routeFromHash(hashFromRoute(comment))).toEqual(comment);
    const commit = { name: "workspace", deviceId: "d1", projectId: "p", workspaceId: "ws", sourceId: "src",
      tab: "changes", commit: "b8ce4ee9" };
    expect(routeFromHash(hashFromRoute(commit))).toEqual(commit);
    expect(hashFromRoute(commit)).toContain("?commit=b8ce4ee9");
  });

  it("parses workspace directories and their selected tab", () => {
    const withDirectory = "#/device/d1/project/p/workspace/ws/directory/src/files?path=lib%2Fa.js&line=8";
    expect(routeFromHash(withDirectory)).toEqual({
      name: "workspace", deviceId: "d1", projectId: "p", workspaceId: "ws", sourceId: "src", tab: "files",
      file: "lib/a.js", line: 8,
    });
    expect(hashFromRoute(routeFromHash(withDirectory))).toBe(withDirectory);

    expect(routeFromHash("#/device/d%201/project/a%20b/workspace/w%2Fs/directory/source%201/changes")).toEqual({
      name: "workspace", deviceId: "d 1", projectId: "a b", workspaceId: "w/s", sourceId: "source 1", tab: "changes",
    });
    expect(routeFromHash("#/device/d1/project/p/workspace/ws/files")).toEqual({
      name: "workspace", deviceId: "d1", projectId: "p", workspaceId: "ws", tab: "files",
    });
    expect(routeFromHash("#/device/d1/project/p/workspace/ws/directory/src/nope").tab).toBe("changes");
  });

  // #29. The tab is the workspace's, not the checkout's: a directory never
  // scopes it, and a branch has no tasks tab at all.
  it("parses the workspace tasks tab, its board and one task inside it", () => {
    expect(routeFromHash("#/device/d1/project/p/workspace/ws/tasks")).toEqual({
      name: "workspace", deviceId: "d1", projectId: "p", workspaceId: "ws", tab: "tasks",
    });
    expect(routeFromHash("#/device/d1/project/p/workspace/ws/tasks?view=board")).toEqual({
      name: "workspace", deviceId: "d1", projectId: "p", workspaceId: "ws", tab: "tasks", view: "board",
    });
    expect(routeFromHash("#/device/d1/project/p/workspace/ws/tasks/task-7")).toEqual({
      name: "workspace", deviceId: "d1", projectId: "p", workspaceId: "ws", tab: "tasks", taskId: "task-7",
    });
  });

  it("reads the project's Later list and no workspace's (#1228)", () => {
    expect(routeFromHash("#/device/d1/project/p?view=later")).toEqual({
      name: "project", deviceId: "d1", projectId: "p", tab: "tasks", view: "later",
    });
    expect(routeFromHash("#/device/d1/project/p/workspace/ws/tasks?view=later")).toEqual({
      name: "workspace", deviceId: "d1", projectId: "p", workspaceId: "ws", tab: "tasks",
    });
  });

  // A workspace is one machine's checkout, so a workspace URL with no device in
  // it is the same question a device-less branch URL is, and parks in the same
  // place — carrying the whole workspace route, directory and file included.
  it("parks a device-less workspace URL on the resolve route", () => {
    expect(routeFromHash("#/project/p/workspace/ws/files")).toEqual({
      name: "resolve", kind: "project", projectId: "p",
      route: { name: "workspace", projectId: "p", workspaceId: "ws", tab: "files" },
    });
    expect(routeFromHash("#/project/p/workspace/ws/directory/src/files?path=lib%2Fa.js&line=8")).toEqual({
      name: "resolve", kind: "project", projectId: "p",
      route: {
        name: "workspace", projectId: "p", workspaceId: "ws", sourceId: "src", tab: "files",
        file: "lib/a.js", line: 8,
      },
    });
  });
  it("lands on the inbox for the empty, bare and unknown hashes", () => {
    expect(routeFromHash("")).toEqual({ name: "inbox" });
    expect(routeFromHash("#")).toEqual({ name: "inbox" });
    expect(routeFromHash("#/")).toEqual({ name: "inbox" });
    expect(routeFromHash("#/inbox")).toEqual({ name: "inbox" });
    expect(routeFromHash("#/nope")).toEqual({ name: "inbox" });
  });

  it("parses a capture's decision page, which is named by the capture alone", () => {
    expect(routeFromHash("#/capture/capture-1")).toEqual({ name: "capture", id: "capture-1" });
    expect(routeFromHash("#/capture/capture%201")).toEqual({ name: "capture", id: "capture 1" });
    // A capture route with no capture names nothing.
    expect(routeFromHash("#/capture")).toEqual({ name: "inbox" });
  });

  it("parses a branch work item with its two tabs", () => {
    expect(workRoute("#/project/proj-1/branch/main/changes")).toEqual({
      name: "branch", projectId: "proj-1", branch: "main", tab: "changes",
    });
    expect(workRoute("#/project/proj-1/branch/main/files").tab).toBe("files");
    // No tab segment is Changes — review is the product.
    expect(workRoute("#/project/proj-1/branch/main")).toEqual({
      name: "branch", projectId: "proj-1", branch: "main", tab: "changes",
    });
    expect(workRoute("#/project/proj-1/branch/main/bogus").tab).toBe("changes");
  });

  it("carries a slashed branch name, encoded or hand-typed", () => {
    const encoded = "#/project/p/branch/build%2Fui-rebuild/files";
    expect(workRoute(encoded)).toEqual({ name: "branch", projectId: "p", branch: "build/ui-rebuild", tab: "files" });
    // A hand-typed (unencoded) slash names the same branch.
    expect(workRoute("#/project/p/branch/build/ui-rebuild/files")).toEqual({
      name: "branch", projectId: "p", branch: "build/ui-rebuild", tab: "files",
    });
    expect(workRoute("#/project/p/branch/build/ui-rebuild")).toEqual({
      name: "branch", projectId: "p", branch: "build/ui-rebuild", tab: "changes",
    });
    expect(workRoute("#/project/a%20b/branch/a%20branch")).toEqual({
      name: "branch", projectId: "a b", branch: "a branch", tab: "changes",
    });
  });

  // The Files tab names a file, so a link to a file is a link somebody can send
  // — and a reload keeps the reviewer's place. It rides as a query rather than
  // as more path segments: both a branch name and a file path carry slashes,
  // and two slashed things in one path cannot be told apart.
  describe("the file the Files tab is open on", () => {
    it("carries the path and the line", () => {
      expect(workRoute("#/project/p/branch/main/files?path=src%2Fapp.js&line=42")).toEqual({
        name: "branch", projectId: "p", branch: "main", tab: "files", file: "src/app.js", line: 42,
      });
    });

    it("carries a path with no line", () => {
      const route = workRoute("#/project/p/branch/main/files?path=src%2Fapp.js");
      expect(route.file).toBe("src/app.js");
      expect(route.line).toBeUndefined();
    });

    it("names no file when the tab is open on none", () => {
      expect(workRoute("#/project/p/branch/main/files").file).toBeUndefined();
    });

    it("survives a slashed branch name beside a slashed path", () => {
      const route = workRoute("#/project/p/branch/build%2Fui/files?path=src%2Fcore%2Fapp.js&line=7");
      expect(route.branch).toBe("build/ui");
      expect(route.file).toBe("src/core/app.js");
      expect(route.line).toBe(7);
    });

    it("ignores a line that is not a line", () => {
      expect(workRoute("#/project/p/branch/main/files?path=a.js&line=nope").line).toBeUndefined();
    });

    it("writes the file back into the hash", () => {
      expect(hashFromRoute({ name: "branch", projectId: "p", branch: "build/ui", tab: "files", file: "src/app.js", line: 42 })).toBe(
        "#/project/p/branch/build%2Fui/files?path=src%2Fapp.js&line=42",
      );
    });

    it("writes a file with no line", () => {
      expect(hashFromRoute({ name: "branch", projectId: "p", branch: "main", tab: "files", file: "a.js" })).toBe(
        "#/project/p/branch/main/files?path=a.js",
      );
    });

    it("says nothing about a file on the Changes tab, which has none", () => {
      expect(hashFromRoute({ name: "branch", projectId: "p", branch: "main", tab: "changes", file: "a.js" })).toBe(
        "#/project/p/branch/main/changes",
      );
    });

    it("round-trips", () => {
      const route = { name: "branch", projectId: "p", branch: "build/ui", tab: "files", file: "src/a b.js", line: 3 };
      expect(workRoute(hashFromRoute(route))).toEqual(route);
    });
  });

  // A branch may be NAMED after a tab; a lone segment is always the branch.
  it("reads a lone segment as the branch even when it spells a tab", () => {
    expect(workRoute("#/project/p/branch/changes")).toEqual({
      name: "branch", projectId: "p", branch: "changes", tab: "changes",
    });
    expect(workRoute("#/project/p/branch/files")).toEqual({
      name: "branch", projectId: "p", branch: "files", tab: "changes",
    });
  });

  it("parses a task with no tab segment and an optional stage suffix", () => {
    expect(workRoute("#/project/p/plan/plan-1")).toEqual({ name: "task", projectId: "p", id: "plan-1" });
    expect(workRoute("#/project/p/plan/plan-1/stage/second-half")).toEqual({
      name: "task", projectId: "p", id: "plan-1", stage: "second-half",
    });
    // No stage suffix → no stage key at all, so equality checks stay clean.
    expect(workRoute("#/project/p/plan/plan-1").stage).toBeUndefined();
    expect(workRoute("#/project/a%20b/plan/p%20l/stage/s%20x")).toEqual({
      name: "task", projectId: "a b", id: "p l", stage: "s x",
    });
  });

  it("parses the account pages", () => {
    expect(routeFromHash("#/account")).toEqual({ name: "account", page: "settings" });
    expect(routeFromHash("#/account/settings")).toEqual({ name: "account", page: "settings" });
    expect(routeFromHash("#/account/devices")).toEqual({ name: "account", page: "devices" });
    expect(routeFromHash("#/account/archive")).toEqual({ name: "account", page: "archive" });
    expect(routeFromHash("#/account/bogus")).toEqual({ name: "account", page: "settings" });
    expect(routeFromHash("#/account/settings/new-work")).toEqual({ name: "account", page: "settings", section: "new-work" });
  });
});

// Every URL the pre-redesign client could mint still opens something, and it
// opens the nearest thing in the new shell. The ones that name an entity whose
// branch a pure function cannot know park on a `resolve` route for the app to
// look up in the feed.
describe("legacy routes canonicalize to the nearest new route", () => {
  it("sends the retired global surfaces to the inbox", () => {
    expect(routeFromHash("#/notifications")).toEqual({ name: "inbox" });
    expect(routeFromHash("#/board")).toEqual({ name: "inbox" });
    expect(routeFromHash("#/task")).toEqual({ name: "inbox" });
    expect(routeFromHash("#/plan")).toEqual({ name: "inbox" });
    expect(routeFromHash("#/worktree")).toEqual({ name: "inbox" });
    expect(routeFromHash("#/worktree/proj-1")).toEqual({ name: "inbox" });
    expect(routeFromHash("#/main")).toEqual({ name: "inbox" });
    // `#/main/<id>` was the base checkout under an older spelling. That checkout
    // spelling has no device/project resolution contract and remains retired.
    expect(routeFromHash("#/main/p")).toEqual({ name: "inbox" });
    expect(routeFromHash("#/main/p/files")).toEqual({ name: "inbox" });
    expect(routeFromHash("#/project")).toEqual({ name: "inbox" });
  });

  it("sends settings to its account page", () => {
    expect(routeFromHash("#/settings")).toEqual({ name: "account", page: "settings" });
  });

  it("parks a run URL on a resolve route carrying the canonical tab", () => {
    expect(routeFromHash("#/task/run-1")).toEqual({ name: "resolve", kind: "run", id: "run-1", tab: "changes" });
    expect(routeFromHash("#/task/run-1/files")).toEqual({ name: "resolve", kind: "run", id: "run-1", tab: "files" });
    expect(routeFromHash("#/project/p/task/run-1/files")).toEqual({
      name: "resolve", kind: "run", projectId: "p", id: "run-1", tab: "files",
    });
    expect(routeFromHash("#/task/a%20b/files").id).toBe("a b");
  });

  it("parks a worktree URL on a resolve route", () => {
    expect(routeFromHash("#/worktree/p/wt-1/files")).toEqual({
      name: "resolve", kind: "worktree", projectId: "p", id: "wt-1", tab: "files",
    });
    expect(routeFromHash("#/project/p/worktree/wt-1")).toEqual({
      name: "resolve", kind: "worktree", projectId: "p", id: "wt-1", tab: "changes",
    });
    expect(routeFromHash("#/worktree/a%20b/wt%201")).toEqual({
      name: "resolve", kind: "worktree", projectId: "a b", id: "wt 1", tab: "changes",
    });
  });

  // Canonical project URLs open Tasks; explicit checkout faces name themselves.
  it("lands every base-project URL on the project's own page", () => {
    for (const hash of ["#/project/p", "#/project/p/bogus"]) {
      expect([hash, workRoute(hash)]).toEqual([hash, { name: "project", projectId: "p", tab: "tasks" }]);
    }
    // A collection under a project with nothing named in it says the project and
    // no more, so it lands there too.
    for (const hash of ["#/project/p/workspace", "#/project/p/branch", "#/project/p/task", "#/project/p/worktree"]) {
      expect([hash, workRoute(hash)]).toEqual([hash, { name: "project", projectId: "p", tab: "tasks" }]);
    }
    expect(routeFromHash("#/device/d1/project/p")).toEqual({ name: "project", deviceId: "d1", projectId: "p", tab: "tasks" });
  });

  // The project is one machine's, so a project URL with no device in it is the
  // same question every other work URL asks: which machine holds this `proj-1`.
  it("parks a device-less project URL on the resolve hop", () => {
    expect(routeFromHash("#/project/p")).toEqual({
      name: "resolve", kind: "project", projectId: "p", route: { name: "project", projectId: "p", tab: "tasks" },
    });
  });

  it("parks a project-less task URL on a resolve route, stage and all", () => {
    expect(routeFromHash("#/plan/pl-1")).toEqual({ name: "resolve", kind: "task", id: "pl-1" });
    expect(routeFromHash("#/plan/pl-1/stages/s2")).toEqual({ name: "resolve", kind: "task", id: "pl-1", stage: "s2" });
    expect(routeFromHash("#/plan/pl-1/review/s2")).toEqual({ name: "resolve", kind: "task", id: "pl-1", stage: "s2" });
    expect(routeFromHash("#/plan/pl-1/conversation")).toEqual({ name: "resolve", kind: "task", id: "pl-1" });
  });

  it("resolves a project-scoped plan URL straight to its task", () => {
    expect(workRoute("#/project/p/plan/pl-1")).toEqual({ name: "task", projectId: "p", id: "pl-1" });
    expect(workRoute("#/project/p/plan/pl-1/stages/s2")).toEqual({ name: "task", projectId: "p", id: "pl-1", stage: "s2" });
    expect(workRoute("#/project/p/plan/pl-1/review/s2")).toEqual({ name: "task", projectId: "p", id: "pl-1", stage: "s2" });
    expect(workRoute("#/project/p/plan/pl-1/conversation")).toEqual({ name: "task", projectId: "p", id: "pl-1" });
    expect(workRoute("#/project/p/plan/pl-1/agent")).toEqual({ name: "task", projectId: "p", id: "pl-1" });
  });

  // Conversation and Agent are the agent rail now; Stages is the task view;
  // Diff merged into Changes; terminals moved to the console. Every one of them
  // lands on the entity's Changes tab.
  it("folds the retired entity tabs into Changes", () => {
    for (const tab of ["conversation", "agent", "stages", "diff", "plan", "term-1", "term-12", "bogus"]) {
      expect([tab, routeFromHash(`#/task/r/${tab}`).tab]).toEqual([tab, "changes"]);
      expect([tab, routeFromHash(`#/worktree/p/w/${tab}`).tab]).toEqual([tab, "changes"]);
      expect([tab, workRoute(`#/project/p/branch/main/${tab}`).tab]).toEqual([tab, "changes"]);
      // Retired tabs under a bare project keep their Tasks landing. The
      // project workspace now exposes Changes and Files explicitly.
      expect([tab, workRoute(`#/project/p/${tab}`)]).toEqual([tab, { name: "project", projectId: "p", tab: "tasks" }]);
    }
    expect(workRoute("#/project/p/plan")).toEqual({ name: "project", projectId: "p", tab: "tasks" });
    // Files is the one entity tab that survived under its own name.
    for (const hash of ["#/task/r/files", "#/worktree/p/w/files", "#/project/p/branch/main/files"]) {
      expect([hash, workRoute(hash).tab]).toEqual([hash, "files"]);
    }
  });

  // A terminal tab named a terminal, and the terminal outlived the tab: the
  // surface is the entity's Changes, with the console open on that terminal.
  it("carries the terminal a term-<n> tab named", () => {
    expect(workRoute("#/project/p/branch/main/term-3")).toEqual({
      name: "branch", projectId: "p", branch: "main", tab: "changes", term: "term-3",
    });
    expect(routeFromHash("#/task/r/term-1")).toEqual({ name: "resolve", kind: "run", id: "r", tab: "changes", term: "term-1" });
    expect(routeFromHash("#/worktree/p/w/term-12")).toEqual({
      name: "resolve", kind: "worktree", projectId: "p", id: "w", tab: "changes", term: "term-12",
    });
    // Retired base-project terminal aliases keep their Tasks landing and do
    // not select a source shell; the project's Console tray opens the console.
    expect(workRoute("#/project/p/term-2")).toEqual({ name: "project", projectId: "p", tab: "tasks" });
    // Every other tab names no terminal.
    expect(routeFromHash("#/project/p/branch/main/diff").term).toBeUndefined();
    // A branch NAMED like a terminal tab is still a branch.
    expect(workRoute("#/project/p/branch/term-3")).toEqual({
      name: "branch", projectId: "p", branch: "term-3", tab: "changes",
    });
  });

  // The old tab bar's right cluster named project-wide panes, not the entity's
  // work: they belong to the global surfaces that own them now.
  it("sends the cluster tabs to the global surface that owns them", () => {
    for (const base of ["#/task/r", "#/worktree/p/w", "#/project/p/branch/main", "#/project/p/plan/i"]) {
      expect([base, routeFromHash(`${base}/inbox`)]).toEqual([base, { name: "inbox" }]);
      expect([base, routeFromHash(`${base}/archive`)]).toEqual([base, { name: "account", page: "archive" }]);
    }
    // On a bare project the inbox cluster keeps the project it was read on: the
    // rail standing there is a surface of its own, beside the project's page.
    // Archive is still the account's one archive.
    expect(routeFromHash("#/project/p/inbox")).toEqual({ name: "inbox", projectId: "p" });
    expect(routeFromHash("#/project/p/archive")).toEqual({ name: "account", page: "archive" });
  });

  // The rail standing in a project needs a URL of its own: the app rewrites the
  // hash to whatever the route it took up writes, so without one every project
  // link would land scoped and re-parse as the whole account's inbox.
  it("round-trips the inbox standing in a project, device and all", () => {
    for (const hash of ["#/project/p/inbox", "#/device/d1/project/p1/inbox"]) {
      expect([hash, hashFromRoute(routeFromHash(hash))]).toEqual([hash, hash]);
    }
    expect(hashFromRoute({ name: "inbox" })).toBe("#/inbox");
    expect(hashFromRoute(workRoute("#/project/p"))).toBe("#/project/p");
  });
});

describe("hashFromRoute", () => {
  it("is the inverse of routeFromHash", () => {
    for (const route of [
      { name: "inbox" },
      { name: "account", page: "settings" },
      { name: "account", page: "settings", section: "diagnostics" },
      { name: "account", page: "devices" },
      { name: "account", page: "archive" },
      { name: "branch", projectId: "p", branch: "main", tab: "changes" },
      { name: "branch", projectId: "p", branch: "build/ui-rebuild", tab: "files" },
      { name: "branch", projectId: "a b", branch: "a branch", tab: "changes" },
      { name: "task", projectId: "p", id: "pl-1" },
      { name: "task", projectId: "a b", id: "pl 1", stage: "stage 2" },
      { name: "capture", id: "capture-1" },
      { name: "capture", id: "capture 1" },
      { name: "workspace", projectId: "p", workspaceId: "ws", sourceId: "src", tab: "changes" },
      { name: "workspace", projectId: "a b", workspaceId: "w/s", sourceId: "source 1", tab: "files", file: "src/a b.js", line: 3 },
      { name: "workspace", projectId: "p", workspaceId: "ws", tab: "files" },
      // #29: the workspace's own tasks tab, its board, and one task opened
      // inside it — all still `name: "workspace"`, which is what keeps the
      // shell's rail standing across the switch.
      { name: "workspace", projectId: "p", workspaceId: "ws", tab: "tasks" },
      { name: "workspace", deviceId: "d1", projectId: "p", workspaceId: "ws", tab: "tasks", view: "board" },
      { name: "workspace", projectId: "p", workspaceId: "ws", tab: "tasks", taskId: "task-1" },
      { name: "workspace", projectId: "a b", workspaceId: "w/s", tab: "tasks", taskId: "task 1" },
      { name: "project", projectId: "p", tab: "tasks" },
      { name: "project", deviceId: "d1", projectId: "p", tab: "tasks" },
      // #1228: the project's Later list names itself; a workspace has none.
      { name: "project", deviceId: "d1", projectId: "p", tab: "tasks", view: "later" },
      { name: "project", projectId: "a b", tab: "tasks" },
      { name: "project", projectId: "p", tab: "settings", section: "workspaces" },
      { name: "project", deviceId: "d1", projectId: "a b", tab: "settings", section: "workspaces" },
    ]) {
      expect([route, workRoute(hashFromRoute(route))]).toEqual([route, route]);
    }
  });

  it("writes the canonical hashes", () => {
    expect(hashFromRoute({ name: "inbox" })).toBe("#/inbox");
    expect(hashFromRoute({ name: "account", page: "archive" })).toBe("#/account/archive");
    expect(hashFromRoute({ name: "branch", projectId: "p", branch: "main", tab: "files" })).toBe("#/project/p/branch/main/files");
    expect(hashFromRoute({ name: "branch", projectId: "p", branch: "build/x" })).toBe("#/project/p/branch/build%2Fx/changes");
    expect(hashFromRoute({ name: "task", projectId: "p", id: "i-1" })).toBe("#/project/p/plan/i-1");
    expect(hashFromRoute({ name: "task", projectId: "p", id: "i-1", stage: "s2" })).toBe("#/project/p/plan/i-1/stage/s2");
    expect(hashFromRoute({ name: "workspace", projectId: "p", workspaceId: "ws", sourceId: "src", tab: "files" })).toBe(
      "#/project/p/workspace/ws/directory/src/files",
    );
    expect(hashFromRoute({ name: "capture", id: "capture-1" })).toBe("#/capture/capture-1");
    expect(hashFromRoute({ name: "capture" })).toBe("#/inbox");
    expect(hashFromRoute({ name: "account" })).toBe("#/account/settings");
  });

  it("falls back to the inbox for routes that name no surface", () => {
    expect(hashFromRoute({ name: "board" })).toBe("#/inbox");
    expect(hashFromRoute({ name: "whatever" })).toBe("#/inbox");
    // A resolve route is a parse result, never a destination: it keeps the
    // legacy hash on screen until the app rewrites it, so asking for its hash
    // asks for the landing surface.
    expect(hashFromRoute({ name: "resolve", kind: "run", id: "r" })).toBe("#/inbox");
    // An incomplete work-item route cannot address anything.
    expect(hashFromRoute({ name: "branch", projectId: "p" })).toBe("#/inbox");
    expect(hashFromRoute({ name: "task", id: "i" })).toBe("#/inbox");
    expect(hashFromRoute({ name: "workspace", projectId: "p" })).toBe("#/inbox");
  });
});

describe("device settings routes", () => {
  it("round-trips a device id separately from the active workspace", () => {
    const route = { name: "device", id: "device / 2" };
    expect(hashFromRoute(route)).toBe("#/device/device%20%2F%202/settings");
    expect(routeFromHash(hashFromRoute(route))).toEqual(route);
  });
});

// A route names the machine the work is on, in front of the project: the same
// project id lives on every device the account has.
describe("device-bearing routes", () => {
  it("parses and round-trips a branch on a named device", () => {
    const changes = "#/device/d1/project/p1/branch/main/changes";
    expect(routeFromHash(changes)).toEqual({ name: "branch", deviceId: "d1", projectId: "p1", branch: "main", tab: "changes" });
    expect(hashFromRoute(routeFromHash(changes))).toBe(changes);

    const files = "#/device/d%201/project/p1/branch/build%2Fui/files?path=src%2Fapp.js&line=42";
    expect(routeFromHash(files)).toEqual({
      name: "branch", deviceId: "d 1", projectId: "p1", branch: "build/ui", tab: "files", file: "src/app.js", line: 42,
    });
    expect(hashFromRoute(routeFromHash(files))).toBe(files);

    // A hand-typed slash in the branch name still reads as the branch.
    expect(routeFromHash("#/device/d1/project/p1/branch/build/ui/files")).toEqual({
      name: "branch", deviceId: "d1", projectId: "p1", branch: "build/ui", tab: "files",
    });
  });

  it("parses and round-trips a task on a named device, stage and all", () => {
    const task = "#/device/d1/project/p1/plan/i-1";
    expect(routeFromHash(task)).toEqual({ name: "task", deviceId: "d1", projectId: "p1", id: "i-1" });
    expect(hashFromRoute(routeFromHash(task))).toBe(task);

    const staged = "#/device/d1/project/p1/plan/i-1/stage/s2";
    expect(routeFromHash(staged)).toEqual({ name: "task", deviceId: "d1", projectId: "p1", id: "i-1", stage: "s2" });
    expect(hashFromRoute(routeFromHash(staged))).toBe(staged);
  });

  it("keeps the device's own settings page, which names no project", () => {
    expect(routeFromHash("#/device/d1")).toEqual({ name: "device", id: "d1" });
    expect(routeFromHash("#/device/d1/settings")).toEqual({ name: "device", id: "d1" });
  });

  it("stamps the device onto a legacy project URL that carries one", () => {
    expect(routeFromHash("#/device/d1/project/p1")).toEqual({ name: "project", projectId: "p1", deviceId: "d1", tab: "tasks" });
    expect(routeFromHash("#/device/d1/project/p1/inbox")).toEqual({ name: "inbox", projectId: "p1", deviceId: "d1" });
    expect(routeFromHash("#/device/d1/project/p1/worktree/wt-1")).toEqual({
      name: "resolve", kind: "worktree", projectId: "p1", id: "wt-1", tab: "changes", deviceId: "d1",
    });
  });
});

// Until a device is named, a work URL is a question: which machine's `proj-1`?
// It parks on the same resolve route every legacy URL parks on, carrying the
// route it meant so the answer only has to supply the device.
describe("a work URL with no device parks on a resolve route", () => {
  it("carries the branch it meant, tab and file included", () => {
    expect(routeFromHash("#/project/p1/branch/main/changes")).toEqual({
      name: "resolve", kind: "project", projectId: "p1",
      route: { name: "branch", projectId: "p1", branch: "main", tab: "changes" },
    });
    expect(routeFromHash("#/project/p1/branch/main/files?path=a%2Fb&line=7")).toEqual({
      name: "resolve", kind: "project", projectId: "p1",
      route: { name: "branch", projectId: "p1", branch: "main", tab: "files", file: "a/b", line: 7 },
    });
  });

  it("carries the task it meant", () => {
    expect(routeFromHash("#/project/p1/plan/i-1/stage/s2")).toEqual({
      name: "resolve", kind: "project", projectId: "p1",
      route: { name: "task", projectId: "p1", id: "i-1", stage: "s2" },
    });
  });

  // The terminal a `term-<n>` URL named is read where the URL is read, so it
  // has to survive the parking as well as the resolve hop.
  it("keeps the terminal a legacy tab named within reach", () => {
    expect(routeFromHash("#/project/p/branch/main/term-3").term).toBe("term-3");
  });

  it("is what withDeviceOrResolve makes of a route built by hand", () => {
    const branch = { name: "branch", projectId: "p1", branch: "main", tab: "changes" };
    expect(withDeviceOrResolve(branch)).toEqual({ name: "resolve", kind: "project", projectId: "p1", route: branch });
    // Anything that already names a device, names no project, or is not a work
    // surface is already where it belongs.
    const onDevice = { ...branch, deviceId: "d1" };
    expect(withDeviceOrResolve(onDevice)).toBe(onDevice);
    const inbox = { name: "inbox" };
    expect(withDeviceOrResolve(inbox)).toBe(inbox);
    const legacy = { name: "resolve", kind: "run", id: "r" };
    expect(withDeviceOrResolve(legacy)).toBe(legacy);
    const nameless = { name: "branch", branch: "main" };
    expect(withDeviceOrResolve(nameless)).toBe(nameless);
  });

  // A device is never invented: a route that names none is written without one,
  // and reading it back asks the question again.
  it("is written device-less, never with a device made up for it", () => {
    expect(hashFromRoute({ name: "branch", projectId: "p1", branch: "main", tab: "changes" })).toBe("#/project/p1/branch/main/changes");
    expect(hashFromRoute({ name: "task", projectId: "p1", id: "i-1" })).toBe("#/project/p1/plan/i-1");
  });
});

// A conversation has a URL: the page the agent belongs to, with the rail
// standing on that agent. It is what a link from a message to "the
// conversation it came from" is written from — the agent rides as a query,
// where the Files tab's file already rides, because the path segments are the
// surface and nothing else.
describe("the conversation a URL names", () => {
  it("round-trips a workspace and a project with and without an agent", () => {
    for (const hash of [
      "#/device/d1/project/p/workspace/ws/changes",
      "#/device/d1/project/p/workspace/ws/changes?agent=ag-1",
      "#/device/d1/project/p/workspace/ws/directory/src/files?path=lib%2Fa.js&line=8&agent=ag-1",
      "#/device/d1/project/p",
      "#/device/d1/project/p?agent=ag-1",
    ]) {
      expect([hash, hashFromRoute(routeFromHash(hash))]).toEqual([hash, hash]);
    }
  });

  it("parses the agent onto the route the page mounts from", () => {
    expect(routeFromHash("#/device/d1/project/p/workspace/ws/changes?agent=ag-1")).toEqual({
      name: "workspace", deviceId: "d1", projectId: "p", workspaceId: "ws", tab: "changes", agent: "ag-1",
    });
    expect(routeFromHash("#/device/d1/project/p?agent=ag-1")).toEqual({
      name: "project", deviceId: "d1", projectId: "p", tab: "tasks", agent: "ag-1",
    });
    // An id with a character a query has to escape survives both ways.
    expect(routeFromHash("#/device/d1/project/p?agent=ag%202").agent).toBe("ag 2");
    // A URL that names no agent says nothing about one.
    expect(routeFromHash("#/device/d1/project/p").agent).toBeUndefined();
    expect(routeFromHash("#/device/d1/project/p?agent=").agent).toBeUndefined();
    // Only the two surfaces with a rail of their own carry one.
    expect(routeFromHash("#/device/d1/project/p/branch/main/changes?agent=ag-1").agent).toBeUndefined();
  });

  it("round-trips the grants subview with a named agent and preserves the host place", () => {
    const project = "#/device/d1/project/p/changes?agent=ag-1&agentView=secrets&source=s&commit=deadbeef";
    const workspace = "#/device/d1/project/p/workspace/ws/directory/src/files?path=lib%2Fa.js&line=8&agent=ag-2&agentView=secrets";
    for (const hash of [project, workspace]) {
      const route = routeFromHash(hash);
      expect(route.agentView).toBe("secrets");
      expect(hashFromRoute(route)).toBe(hash);
    }
    expect(routeFromHash("#/project/p?agent=ag-1&agentView=secrets").route).toMatchObject({
      agent: "ag-1", agentView: "secrets",
    });
  });

  it("round-trips grants on a tracker task alongside the review location", () => {
    const task = "#/device/d1/project/p/tasks/task-7/c/comment-2?agent=ag-1&agentView=secrets";
    const review = "#/device/d1/project/p/tasks/task-7/review/r2/all/source/src/file.js?side=new&line=8&agent=ag-1&agentView=secrets";
    for (const hash of [task, review]) {
      const route = routeFromHash(hash);
      expect(route).toMatchObject({ name: "trackerTask", taskId: "task-7", agent: "ag-1", agentView: "secrets" });
      expect(hashFromRoute(route)).toBe(hash);
    }
  });

  it("round-trips a closed named chat", () => {
    const hash = "#/device/d1/project/p?agent=ag-1&agentView=closed";
    const route = routeFromHash(hash);
    expect(route).toMatchObject({ agent: "ag-1", agentView: "closed" });
    expect(hashFromRoute(route)).toBe(hash);
    expect(routeFromHash("#/device/d1/project/p?agentView=closed").agentView).toBeUndefined();
  });

  // The agents overview is gone (#448); a bookmark to it is its page's address.
  it("opens an old agents overview link as the page it was on, with the agent it names", () => {
    for (const page of ["#/device/d1/project/p", "#/device/d1/project/p/workspace/ws/changes"]) {
      const route = routeFromHash(`${page}?agentView=overview`);
      expect(route.agentView).toBeUndefined();
      expect(hashFromRoute(route)).toBe(hashFromRoute(routeFromHash(page)));
      const named = routeFromHash(`${page}?agent=ag-1&agentView=overview`);
      expect(named).toMatchObject({ agent: "ag-1" });
      expect(named.agentView).toBeUndefined();
      expect([`${page}?agentView=overview`, `${page}?agent=ag-1&agentView=overview`].map(namesRetiredOverview)).toEqual([true, true]);
      expect([page, `${page}?agent=ag-1&agentView=closed`, ""].map(namesRetiredOverview)).toEqual([false, false, false]);
    }
  });

  it("ignores grants without a named agent or outside a conversation host", () => {
    for (const hash of [
      "#/device/d1/project/p?agentView=secrets",
      "#/device/d1/project/p?newAgent=1&agentView=secrets",
      "#/device/d1/project/p/branch/main/changes?agent=ag-1&agentView=secrets",
      "#/device/d1/project/p?agent=ag-1&agentView=unknown",
    ]) expect(routeFromHash(hash).agentView).toBeUndefined();
  });

  // A device-less workspace URL is still a question for the feed, and the
  // conversation it named has to survive the parking.
  it("keeps the agent through the resolve a device-less URL parks on", () => {
    expect(routeFromHash("#/project/p/workspace/ws/changes?agent=ag-1")).toEqual({
      name: "resolve", kind: "project", projectId: "p",
      route: { name: "workspace", projectId: "p", workspaceId: "ws", tab: "changes", agent: "ag-1" },
    });
  });

  it("is what conversationRoute writes, for both kinds of page", () => {
    const workspace = conversationRoute({
      kind: "workspace", projectId: "p", deviceId: "d1", workspaceId: "ws", agentId: "ag-1",
    });
    expect(workspace).toEqual({
      name: "workspace", deviceId: "d1", projectId: "p", workspaceId: "ws", tab: "changes", agent: "ag-1",
    });
    expect(hashFromRoute(workspace)).toBe("#/device/d1/project/p/workspace/ws/changes?agent=ag-1");

    const project = conversationRoute({ kind: "project", projectId: "p", deviceId: "d1", agentId: "ag-1" });
    expect(project).toEqual({ name: "project", deviceId: "d1", projectId: "p", agent: "ag-1" });
    expect(hashFromRoute(project)).toBe("#/device/d1/project/p?agent=ag-1");
  });

  // A route is written with what it was given and nothing invented: no device,
  // no agent, and the page still opens.
  it("leaves out the device and the agent it was not given", () => {
    expect(conversationRoute({ kind: "project", projectId: "p" })).toEqual({ name: "project", projectId: "p" });
    expect(conversationRoute({ kind: "workspace", projectId: "p", workspaceId: "ws" })).toEqual({
      name: "workspace", projectId: "p", workspaceId: "ws", tab: "changes",
    });
  });
});

// The tracker's own routes. The singular `task` beside them belongs to the
// retired plan flow and is left exactly as it was: the two are different things
// that happen to share the English word.
describe("the project's Tasks tab and its Workspaces section", () => {
  // #46. Tasks is the first tab and the one a project link opens on, so it is
  // the tab that writes nothing: `#/project/p` IS the Tasks tab.
  it("opens Tasks on a bare project link, and writes no tab for it", () => {
    expect(workRoute("#/project/p")).toEqual({ name: "project", projectId: "p", tab: "tasks" });
    expect(hashFromRoute({ name: "project", projectId: "p", tab: "tasks" })).toBe("#/project/p");
  });

  // #403: the workspaces moved into Project settings. Links to the tab they
  // had still open them, and settle onto the section's own URL.
  it.each([
    ["#/project/p/workspaces", "#/project/p/settings/workspaces"],
    ["#/device/d1/project/p/workspaces", "#/device/d1/project/p/settings/workspaces"],
    ["#/device/d1/project/p/workspaces?agent=a1", "#/device/d1/project/p/settings/workspaces?agent=a1"],
  ])("opens a legacy Workspaces link %s in Project settings", (legacy, canonical) => {
    expect(workRoute(legacy)).toMatchObject({ name: "project", projectId: "p", tab: "settings", section: "workspaces" });
    expect(hashFromRoute(workRoute(legacy))).toBe(canonical);
    expect(hashFromRoute(workRoute(canonical))).toBe(canonical);
  });

  // Every link written before the flip says `/tasks`, and they are the same
  // place — so they still open, and settle onto the canonical form.
  it("keeps /tasks working as an alias for the default", () => {
    expect(workRoute("#/project/p/tasks")).toEqual({ name: "project", projectId: "p", tab: "tasks" });
    expect(hashFromRoute(workRoute("#/project/p/tasks"))).toBe("#/project/p");
  });

  it("carries the board on the default URL", () => {
    const board = "#/device/d1/project/p?view=board";
    expect(routeFromHash(board)).toEqual({ name: "project", deviceId: "d1", projectId: "p", tab: "tasks", view: "board" });
    expect(hashFromRoute(routeFromHash(board))).toBe(board);
  });

  it("round-trips both on the machine the project is on", () => {
    for (const hash of ["#/device/d1/project/p", "#/device/d1/project/p/settings/workspaces"]) {
      expect([hash, hashFromRoute(routeFromHash(hash))]).toEqual([hash, hash]);
    }
  });
});

describe("the task tracker under a project", () => {
  it("opens the project page on its Tasks tab", () => {
    expect(workRoute("#/project/p/tasks")).toEqual({ name: "project", projectId: "p", tab: "tasks" });
  });

  it("opens one task's page", () => {
    expect(workRoute("#/project/p/tasks/task-01K5Z")).toEqual({
      name: "trackerTask", projectId: "p", taskId: "task-01K5Z",
    });
  });

  it("uses Dashboard as the project default and gives List and Board stable URLs", () => {
    const board = "#/device/d1/project/p/tasks?view=board";
    expect(routeFromHash(board)).toEqual({ name: "project", deviceId: "d1", projectId: "p", tab: "tasks", view: "board" });
    // …and writes back as the default tab's own URL (#46).
    expect(hashFromRoute(routeFromHash(board))).toBe("#/device/d1/project/p?view=board");
    expect(hashFromRoute({ name: "project", deviceId: "d1", projectId: "p", tab: "tasks", view: "list" }))
      .toBe("#/device/d1/project/p?view=list");
    expect(routeFromHash("#/device/d1/project/p?view=list").view).toBe("list");
    expect(hashFromRoute({ name: "project", deviceId: "d1", projectId: "p", tab: "tasks", view: "dashboard" }))
      .toBe("#/device/d1/project/p");
    expect(routeFromHash("#/device/d1/project/p?view=dashboard").view).toBeUndefined();
  });

  it("keeps List as the workspace Tasks default and links Dashboard explicitly", () => {
    const base = "#/device/d1/project/p/workspace/ws/tasks";
    expect(hashFromRoute({ name: "workspace", deviceId: "d1", projectId: "p", workspaceId: "ws", tab: "tasks", view: "list" })).toBe(base);
    expect(routeFromHash(`${base}?view=dashboard`).view).toBe("dashboard");
    expect(hashFromRoute(routeFromHash(`${base}?view=dashboard`))).toBe(`${base}?view=dashboard`);
  });

  it("round-trips both, on the machine the project is on", () => {
    // The tab's own URL is the bare project link now; one task's page is
    // untouched by the flip.
    for (const hash of ["#/device/d1/project/p", "#/device/d1/project/p/tasks/task-1"]) {
      expect(hashFromRoute(routeFromHash(hash))).toBe(hash);
    }
  });

  it("encodes a task id that carries a separator", () => {
    expect(hashFromRoute({ name: "trackerTask", deviceId: "d1", projectId: "p", taskId: "a/b" }))
      .toBe("#/device/d1/project/p/tasks/a%2Fb");
  });

  // Both machines mint a `proj-1`, so a tracker URL with no device on it is a
  // question — and the answer must still know which task it was about.
  it("parks on the resolve hop when the URL names no machine", () => {
    expect(routeFromHash("#/project/p/tasks/task-1")).toEqual({
      name: "resolve", kind: "project", projectId: "p",
      route: { name: "trackerTask", projectId: "p", taskId: "task-1" },
    });
  });

  // #46 flipped which tab is the default, so the bare project URL is the
  // Tasks tab now — and a route that names no tab at all still writes it,
  // because "no tab" and "the default" are the same URL.
  it("leaves the default tab writing no tab at all", () => {
    expect(routeFromHash("#/device/d1/project/p")).toEqual({ name: "project", deviceId: "d1", projectId: "p", tab: "tasks" });
    expect(hashFromRoute({ name: "project", deviceId: "d1", projectId: "p" })).toBe("#/device/d1/project/p");
  });

  it("keeps the rail's agent beside the tab", () => {
    const hash = "#/device/d1/project/p/tasks?agent=agent-7&view=board";
    expect(routeFromHash(hash)).toEqual({
      name: "project", deviceId: "d1", projectId: "p", tab: "tasks", agent: "agent-7", view: "board",
    });
    // …and settles onto the default tab's own URL (#46).
    expect(hashFromRoute(routeFromHash(hash))).toBe("#/device/d1/project/p?agent=agent-7&view=board");
  });
});

// Everything a link could say before issues were renamed tasks still opens
// where it went. scripts/rename-issue-to-task.keep keeps this block's old
// spellings as they are.
describe("links written before tasks were renamed (#190)", () => {
  // There is no tracker of a branch or of a plan to open, so the retired
  // right-cluster tab still means what it meant on those.
  it("sends the retired Issues cluster tab to the inbox from every other surface", () => {
    for (const base of ["#/task/r", "#/worktree/p/w", "#/project/p/branch/main", "#/project/p/issue/i"]) {
      expect([base, routeFromHash(`${base}/issues`)]).toEqual([base, { name: "inbox" }]);
    }
    expect(routeFromHash("#/device/d1/project/p/branch/main/issues").name).toBe("inbox");
  });

  it("opens a retired plan from a project-less old link, stage and all", () => {
    expect(routeFromHash("#/issue")).toEqual({ name: "inbox" });
    expect(routeFromHash("#/issue/pl-1")).toEqual({ name: "resolve", kind: "task", id: "pl-1" });
    expect(routeFromHash("#/issue/pl-1/stages/s2")).toEqual({ name: "resolve", kind: "task", id: "pl-1", stage: "s2" });
  });

  it("opens the tracker and one task from the old issues segment", () => {
    expect(workRoute("#/project/p/issues")).toEqual({ name: "project", projectId: "p", tab: "tasks" });
    expect(routeFromHash("#/device/d1/project/p/issues/task-1/c/tc-7")).toEqual({
      name: "trackerTask", deviceId: "d1", projectId: "p", taskId: "task-1", commentId: "tc-7",
    });
  });

  it("opens a task from a push delivered before the rename", () => {
    expect(routeFromHash("#/issue/issue-01T")).toEqual({ name: "resolve", kind: "task", id: "task-01T" });
  });

  it("opens the workspace Tasks tab, and a task inside it, from the old segment", () => {
    expect(routeFromHash("#/device/d1/project/p/workspace/ws/issues/task-7")).toEqual({
      name: "workspace", deviceId: "d1", projectId: "p", workspaceId: "ws", tab: "tasks", taskId: "task-7",
    });
  });

  it("reads the task and comment ids an old link carries under their new prefixes", () => {
    expect(routeFromHash("#/device/d1/project/p/issues/issue-1/c/ic-7")).toEqual({
      name: "trackerTask", deviceId: "d1", projectId: "p", taskId: "task-1", commentId: "tc-7",
    });
    expect(routeFromHash("#/device/d1/project/p/workspace/ws/issues/issue-7").taskId).toBe("task-7");
  });

  it("writes the new segment back", () => {
    expect(hashFromRoute(routeFromHash("#/device/d1/project/p/issues/task-1"))).toBe("#/device/d1/project/p/tasks/task-1");
    expect(hashFromRoute(routeFromHash("#/device/d1/project/p/workspace/ws/issues")))
      .toBe("#/device/d1/project/p/workspace/ws/tasks");
  });

  it("opens a retired plan from its old issue segment and writes it as a plan", () => {
    expect(workRoute("#/project/p/issue/pl-1")).toEqual({ name: "task", projectId: "p", id: "pl-1" });
    expect(hashFromRoute(routeFromHash("#/device/d1/project/p/issue/pl-1"))).toBe("#/device/d1/project/p/plan/pl-1");
  });

  it("still opens a run from the task segment it always had", () => {
    expect(routeFromHash("#/task/run-1")).toEqual({ name: "resolve", kind: "run", id: "run-1", tab: "changes" });
  });
});

// #200: a push notification's deep link, as the service worker hands it to the
// app (`build.push.open`, the part after /app/). Each shape names the agent the
// chat rail opens on.
describe("a notification's deep link", () => {
  const cases = [
    ["#/device/dev-1/project/proj-1/workspace/ws-1/changes?agent=agent-1",
      { name: "workspace", deviceId: "dev-1", projectId: "proj-1", workspaceId: "ws-1", tab: "changes" }],
    ["#/device/dev-1/project/proj-1/workspace/ws-1?agent=agent-1",
      { name: "workspace", deviceId: "dev-1", projectId: "proj-1", workspaceId: "ws-1" }],
    ["#/device/dev-1/project/proj-1?agent=agent-1",
      { name: "project", deviceId: "dev-1", projectId: "proj-1" }],
  ];
  for (const [hash, place] of cases) {
    it(`opens agent-1 from ${hash}`, () => {
      const route = routeFromHash(hash);
      expect(route).toMatchObject({ ...place, agent: "agent-1" });
      // And writes the same link back, so the router settles on it.
      expect(routeFromHash(hashFromRoute(route))).toEqual(route);
    });
  }
});

// #200 review: the service worker marks the link a notification click opens
// (`from=push`, public/sw.js) so that one open lands on the latest message. The
// mark is taken off before the route is read, and is never part of a route.
describe("the notification-open mark", () => {
  it("is taken off a link that carries it, leaving the rest of the query", () => {
    expect(takePushOpenMark("#/device/d/project/p/workspace/w/changes?agent=a&from=push")).toEqual({
      hash: "#/device/d/project/p/workspace/w/changes?agent=a",
      fromPush: true,
    });
    expect(takePushOpenMark("#/task/t1/diff?from=push")).toEqual({ hash: "#/task/t1/diff", fromPush: true });
  });

  it("leaves a link without it untouched", () => {
    for (const hash of ["#/device/d/project/p?agent=a", "#/device/d/project/p", "", "#/x?from=elsewhere"]) {
      expect(takePushOpenMark(hash)).toEqual({ hash, fromPush: false });
    }
  });

  it("never reaches a route, and no route writes it back", () => {
    const route = routeFromHash("#/device/d/project/p/workspace/w/changes?agent=a&from=push");
    expect(route).not.toHaveProperty("from");
    expect(route).not.toHaveProperty("fromPush");
    expect(hashFromRoute(route)).toBe("#/device/d/project/p/workspace/w/changes?agent=a");
  });
});


describe("commit file diff routes", () => {
  it.each(["workspace", "project"])("round trips %s path and old-side line", (name) => {
    const route = { name, deviceId: "d", projectId: "p", ...(name === "workspace" ? { workspaceId: "w" } : {}),
      tab: "changes", commit: "deadbeef", path: "src/a b?#:test.js", side: "old", line: 42 };
    const hash = hashFromRoute(route);
    expect(hash).toContain("commit=deadbeef&path=src%2Fa+b%3F%23%3Atest.js&side=old&line=42");
    expect(routeFromHash(hash)).toEqual(route);
  });

  it("ignores diff targets without a commit and invalid line selections", () => {
    const base = "#/device/d/project/p/workspace/w/changes";
    expect(routeFromHash(`${base}?path=a.js&side=old&line=42`)).toEqual({ name: "workspace", deviceId: "d", projectId: "p", workspaceId: "w", tab: "changes" });
    expect(routeFromHash(`${base}?commit=abcd&path=a.js&side=wrong&line=-1`)).toEqual({ name: "workspace", deviceId: "d", projectId: "p", workspaceId: "w", tab: "changes", commit: "abcd", path: "a.js" });
  });
});

describe("project settings links", () => {
  it.each(["one / desk", "two / desk"])("round-trips a section on %s without conflating equal project IDs", (deviceId) => {
    const route = { name: "project", deviceId, projectId: "same / project", tab: "settings", section: "secrets", agent: "agent/1" };
    const hash = hashFromRoute(route);
    expect(hash).toBe(`#/device/${encodeURIComponent(deviceId)}/project/same%20%2F%20project/settings/secrets?agent=agent%2F1`);
    expect(routeFromHash(hash)).toEqual(route);
  });

  it("keeps bare settings as the index URL and normalizes unknown sections to General", () => {
    const root = "#/device/d/project/p/settings";
    expect(routeFromHash(root)).toEqual({ name: "project", deviceId: "d", projectId: "p", tab: "settings" });
    expect(hashFromRoute(routeFromHash(`${root}/constructor`))).toBe(`${root}/general`);
  });
});
