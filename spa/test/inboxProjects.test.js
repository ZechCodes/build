// The rail's projects face, as a pure model: the workspaces grouped by the
// project they are in — every project a block, keyed by the account-wide
// project key, with the machine said after a name two machines share.

import { describe, it, expect } from "vitest";
import messageCircle from "lucide-static/icons/message-circle.svg?raw";
import { deviceTagHtml, deviceTags, projectHeadHtml, projectsUnreadCount, workspaceProjectBlocks } from "../src/core/inboxProjects.js";
import { projectMenuModel } from "../src/core/toolbarModel.js";
import { RECENT_AFTER_MS } from "../src/core/inboxOrdering.js";

const devices = [
  { id: "dev-1", name: "workshop" },
  { id: "dev-2", name: "laptop" },
];

const on = (deviceId, project) => ({ ...project, deviceId, projectKey: `${deviceId}/${project.id}` });

const keys = (entries) => entries.map((entry) => entry.key);

/** One workspace row as the rail hands it to the model. */
const entry = (id, projectId, project, unreadCount = 0, over = {}) => ({
  kind: "workspace",
  key: `workspace:dev-1/${id}`,
  workspaceId: id,
  workspaceKey: `dev-1/${id}`,
  deviceId: "dev-1",
  projectId,
  projectKey: projectId ? `dev-1/${projectId}` : "",
  project,
  unreadCount,
  route: { name: "workspace", deviceId: "dev-1", projectId, workspaceId: id, tab: "changes" },
  ...over,
});

describe("workspace project blocks", () => {
  it("orders blocks by their longest-running active entry while rows keep their session order", () => {
    const hour = 60 * 60 * 1000;
    const session = (start, last = start) => ({ session_started_ms: start * hour, last_activity_ms: last * hour });
    const projects = [
      { id: "p1", projectKey: "dev-1/p1", deviceId: "dev-1", name: "Zulu", ...session(10, 20) },
      { id: "p2", projectKey: "dev-1/p2", deviceId: "dev-1", name: "Alpha", ...session(25) },
    ];
    const rows = [
      entry("late", "p1", "Zulu", 0, { anchorMs: 20 * hour, lastActivityMs: 20 * hour }),
      entry("early", "p1", "Zulu", 0, { anchorMs: 10 * hour, lastActivityMs: 10 * hour }),
      entry("other", "p2", "Alpha", 0, { anchorMs: 25 * hour, lastActivityMs: 25 * hour }),
    ];
    const { blocks } = workspaceProjectBlocks(rows, projects, [], null, 30 * hour);
    expect(blocks.map((block) => block.projectKey)).toEqual(["dev-1/p1", "dev-1/p2"]);
    expect(blocks[0].entries.map((row) => row.workspaceId)).toEqual(["early", "late"]);
  });

  it("uses watched tasks and the project conversation, excluding Recent, to rank blocks", () => {
    const hour = 3600_000;
    const now = 100 * hour;
    const projects = [on("dev-1", { id: "p1", name: "Alpha" }), on("dev-1", { id: "p2", name: "Zulu" })];
    const rows = [
      entry("old", "p1", "Alpha", 0, { anchorMs: hour, lastActivityMs: now - 25 * hour }),
      entry("task", "p1", "Alpha", 0, { kind: "tracker_task", anchorMs: 80 * hour, lastActivityMs: now }),
      entry("conversation", "p2", "Zulu", 0, { kind: "project_agent", anchorMs: 70 * hour, lastActivityMs: now }),
    ];
    const ranked = () => workspaceProjectBlocks(rows, projects, [], null, now).blocks;
    expect(ranked().map((block) => block.id)).toEqual(["p2", "p1"]);
    expect(ranked().find((block) => block.id === "p1").recent.map((row) => row.workspaceId)).toEqual(["old"]);
    rows[2].anchorMs = 90 * hour;
    expect(ranked().map((block) => block.id)).toEqual(["p1", "p2"]);
    rows[1].lastActivityMs = now - 24 * hour;
    expect(ranked().map((block) => block.id)).toEqual(["p2", "p1"]);
  });

  it("sinks a project whose only standing row is undated below every project with dated work", () => {
    const projects = [
      on("dev-1", { id: "quiet", name: "Alpha" }),
      on("dev-1", { id: "empty", name: "Beta" }),
      on("dev-1", { id: "dated", name: "Charlie" }),
      on("dev-1", { id: "undated", name: "Zulu" }),
    ];
    const now = 100 * 3600_000;
    const rows = [
      entry("quiet", "quiet", "Alpha", 0, { anchorMs: 1, lastActivityMs: 1 }),
      entry("dated", "dated", "Charlie", 0, { anchorMs: now - 100, lastActivityMs: now }),
      entry("undated", "undated", "Zulu"),
    ];
    const { blocks } = workspaceProjectBlocks(rows, projects, [], null, now);
    expect(blocks.map((block) => block.id)).toEqual(["dated", "quiet", "empty", "undated"]);
    expect(blocks.map((block) => block.standing)).toEqual([true, false, false, false]);
    // Row placement is unchanged: the undated row still stands inside its block.
    expect(blocks.map((block) => block.entries.length)).toEqual([1, 0, 0, 1]);
    expect(blocks.map((block) => block.recent.length)).toEqual([0, 1, 0, 0]);
  });

  it("does not let an untouched project conversation hold its project up", () => {
    const now = 100 * 3600_000;
    const projects = [on("dev-1", { id: "quiet", name: "Alpha" }), on("dev-1", { id: "busy", name: "Zulu" })];
    const rows = [
      entry("agent", "quiet", "Alpha", 0, { kind: "project_agent", anchorMs: null, lastActivityMs: null }),
      entry("busy", "busy", "Zulu", 0, { anchorMs: now - 10, lastActivityMs: now - 10 }),
    ];
    const { blocks } = workspaceProjectBlocks(rows, projects, [], null, now);
    expect(blocks.map((block) => block.id)).toEqual(["busy", "quiet"]);
    // Never talked to, the agent is not listed at all (#1215); its head stays.
    expect(blocks[1].entries).toEqual([]);
    expect(blocks[1].agentEntry.workspaceId).toBe("agent");
  });

  it("keeps a block up while its newest dated row is inside the Recent threshold and sinks it at the cutoff", () => {
    const now = 100 * 3600_000;
    const projects = [on("dev-1", { id: "aging", name: "Zulu" }), on("dev-1", { id: "quiet", name: "Alpha" })];
    const rows = [
      entry("old", "aging", "Zulu", 0, { anchorMs: 1, lastActivityMs: 1 }),
      entry("undated", "aging", "Zulu"),
      entry("fresh", "aging", "Zulu", 0, { anchorMs: 2, lastActivityMs: now - RECENT_AFTER_MS + 1 }),
      entry("quiet", "quiet", "Alpha", 0, { anchorMs: 1, lastActivityMs: 1 }),
    ];
    const order = (at) => workspaceProjectBlocks(rows, projects, [], null, at).blocks.map((block) => block.id);
    expect(order(now)).toEqual(["aging", "quiet"]);
    expect(order(now + 1)).toEqual(["quiet", "aging"]);
  });

  describe("what else can hold a quiet project up (#1210)", () => {
    const now = 100 * 3600_000;
    const old = { anchorMs: 1, lastActivityMs: 1 };
    const projects = [on("dev-1", { id: "held", name: "Zulu" }), on("dev-1", { id: "plain", name: "Alpha" })];
    const plain = entry("plain", "plain", "Alpha", 0, old);
    const order = (held, ...rest) =>
      workspaceProjectBlocks([held, plain], projects, [], null, now, ...rest).blocks.map((block) => block.id);

    it("holds a project up for unread on a quiet row", () => {
      expect(order(entry("held", "held", "Zulu", 2, old))).toEqual(["held", "plain"]);
    });

    it("holds a project up for unread in a watched descendant", () => {
      expect(order(entry("held", "held", "Zulu", 0, { ...old, kind: "project_agent", descendantUnread: true })))
        .toEqual(["held", "plain"]);
    });

    it("holds a project up while a row is working, watched or not", () => {
      expect(order(entry("held", "held", "Zulu", 0, { ...old, working: true }))).toEqual(["held", "plain"]);
      expect(order(entry("held", "held", "Zulu", 0, { ...old, kind: "project_agent", working: true, watchedWorking: false })))
        .toEqual(["held", "plain"]);
    });

    it("holds a project up while one of its tasks runs", () => {
      expect(order(entry("held", "held", "Zulu", 0, old), new Set(["dev-1/held"]))).toEqual(["held", "plain"]);
    });

    it("holds a project up for a fresh watched task, not for an undated one", () => {
      expect(order(entry("held", "held", "Zulu", 0, { kind: "tracker_task", anchorMs: now, lastActivityMs: now })))
        .toEqual(["held", "plain"]);
      expect(order(entry("held", "held", "Zulu", 0, { kind: "tracker_task", anchorMs: null, lastActivityMs: null })))
        .toEqual(["plain", "held"]);
    });

    it("does not hold a project up for a dismissed row, however fresh", () => {
      expect(order(entry("held", "held", "Zulu", 0, { anchorMs: now, lastActivityMs: now, dismissed: true })))
        .toEqual(["plain", "held"]);
    });

    it("does not hold a project up for the row a mounted editor keeps standing", () => {
      const held = entry("held", "held", "Zulu", 0, old);
      const fresh = entry("plain", "plain", "Alpha", 0, { anchorMs: now, lastActivityMs: now });
      const { blocks } = workspaceProjectBlocks([held, fresh], projects, [], null, now, new Set(), held.key);
      expect(blocks.map((block) => block.id)).toEqual(["plain", "held"]);
      expect(blocks[1].standing).toBe(false);
      expect(blocks[1].entries.map((row) => row.workspaceId)).toEqual(["held"]);
    });
  });

  it("keeps a month-old project in its alphabetical place without a project Recent partition", () => {
    const day = 24 * 60 * 60 * 1000;
    const now = 40 * day;
    const projects = [
      on("dev-1", { id: "fresh", name: "Zulu", session_started_ms: now, last_activity_ms: now }),
      on("dev-1", { id: "old", name: "Alpha", session_started_ms: now - 30 * day, last_activity_ms: now - 30 * day }),
    ];
    const rows = [entry("quiet", "old", "Alpha", 3, { lastActivityMs: now - 30 * day })];
    const result = workspaceProjectBlocks(rows, projects, devices, null, now);
    expect(result.blocks.map((block) => block.projectKey)).toEqual(["dev-1/old", "dev-1/fresh"]);
    expect(result).not.toHaveProperty("recentBlocks");
    expect(result.blocks[0]).not.toHaveProperty("isRecent");
    expect(result.blocks[0].recent.map((row) => row.workspaceId)).toEqual(["quiet"]);
    expect(projectsUnreadCount(rows, projects)).toBe(3);
  });

  it("sorts names case-insensitively with locale collation, then device tags and project keys", () => {
    const projects = [
      on("dev-1", { id: "zulu", name: "Zulu", session_started_ms: 1 }),
      on("dev-1", { id: "eclair", name: "éclair" }),
      on("dev-1", { id: "p2", name: "Build" }),
      on("dev-1", { id: "p1", name: "Build" }),
      on("dev-2", { id: "p9", name: "Build" }),
      on("dev-1", { id: "alpha", name: "alpha", session_started_ms: 100 }),
    ];
    const { blocks } = workspaceProjectBlocks([], projects, devices);
    expect(blocks.map((block) => block.projectKey)).toEqual([
      "dev-1/alpha", "dev-2/p9", "dev-1/p1", "dev-1/p2", "dev-1/eclair", "dev-1/zulu",
    ]);
    const offline = workspaceProjectBlocks([], projects, devices, new Set(["dev-1"]));
    expect(offline.blocks.filter((block) => block.name === "Build").map((block) => block.projectKey))
      .toEqual(["dev-2/p9", "dev-1/p1", "dev-1/p2"]);
  });

  it("keeps duplicate project names in the same face and toolbar order across connection changes", () => {
    const projects = [on("dev-1", { id: "p1", name: "Build" }), on("dev-2", { id: "p1", name: "Build" })];
    const cachedDevices = [{ id: "dev-1", name: "Beta" }, { id: "dev-2", name: "Alpha" }];
    const expected = ["dev-2/p1", "dev-1/p1"];
    for (const offlineDeviceIds of [new Set(), new Set(["dev-2"]), new Set(["dev-1"]), new Set(["dev-1", "dev-2"]), new Set()]) {
      const menu = projectMenuModel({ projects, devices: cachedDevices });
      const { blocks } = workspaceProjectBlocks([], projects, cachedDevices, offlineDeviceIds);
      const alpha = blocks.find((block) => block.deviceId === "dev-2");
      expect(deviceTagHtml(alpha)).toContain(offlineDeviceIds.has("dev-2") ? "Offline" : "Alpha");
      expect(menu.map((project) => project.key)).toEqual(expected);
      expect(blocks.map((block) => block.projectKey)).toEqual(expected);
    }
  });

  // A workspace and a project each belong to one machine, so both are grouped
  // and marked by their account-wide names, never by the bare ids a bridge
  // minted: two machines each hold a `proj-1`.
  it("groups workspaces by project key and includes empty and inferred projects", () => {
    const { blocks, unsorted } = workspaceProjectBlocks(
      [entry("one", "p1", "Same", 2), entry("two", "p9", "Same", 3), entry("loose", "", "")],
      [
        { id: "p1", projectKey: "dev-1/p1", deviceId: "dev-1", name: "Same" },
        { id: "p2", projectKey: "dev-1/p2", deviceId: "dev-1", name: "Empty" },
      ],
      [{ id: "dev-1", name: "Laptop" }],
    );
    expect(blocks.map((block) => block.projectKey)).toEqual(["dev-1/p1", "dev-1/p9", "dev-1/p2"]);
    expect(blocks.map((block) => keys(block.entries))).toEqual([["workspace:dev-1/one"], ["workspace:dev-1/two"], []]);
    expect(blocks.map((block) => block.unreadCount)).toEqual([2, 3, 0]);
    expect(keys(unsorted)).toEqual(["workspace:dev-1/loose"]);
    expect(projectHeadHtml(blocks[0], {})).toContain('data-project-create="dev-1/p1"');
    expect(projectHeadHtml(blocks[0], {})).toContain("New workspace in Same");
  });

  it("makes the heading a fold control while retaining the project row's destination", () => {
    const projects = [
      { id: "p1", projectKey: "dev-1/p1", deviceId: "dev-1", name: "Project" },
      { id: "p2", projectKey: "dev-1/p2", deviceId: "dev-1", name: "Empty" },
    ];
    const { blocks } = workspaceProjectBlocks([entry("one", "p1", "Project", 1)], projects);
    expect(blocks.map((block) => block.route)).toEqual([
      { name: "project", projectId: "p1", deviceId: "dev-1" },
      { name: "project", projectId: "p2", deviceId: "dev-1" },
    ]);
    const head = projectHeadHtml(blocks[1], {});
    expect(head).not.toContain("inbox-unroutable");
    expect(head).not.toContain("data-project-open");
    expect(head).toContain('class="inbox-project-name" type="button" data-project-fold="dev-1/p2"');
    expect(head.match(/data-project-fold=/g)).toHaveLength(2);
    expect(head).not.toContain("Open Empty");
  });
});

// Which machine a project is on is worth saying only where the name does not
// say which project it is. One account, one rule: the whole set is asked once,
// and every project reads its own answer out of that.
describe("the machine said after a project name", () => {
  const tagFor = (projects, list = devices) => (project) =>
    deviceTagHtml({ ...project, ...deviceTags(projects, list).get(project.projectKey) });

  it("says the machine on a name two machines share", () => {
    const projects = [on("dev-1", { id: "p1", name: "relaydb" }), on("dev-2", { id: "p7", name: "relaydb" })];
    const tag = tagFor(projects);
    expect(tag(projects[0])).toContain("workshop");
    expect(tag(projects[1])).toContain("laptop");
  });

  it("says nothing where the names differ", () => {
    const projects = [on("dev-1", { id: "p1", name: "relaydb" }), on("dev-2", { id: "p7", name: "dotfiles" })];
    const tag = tagFor(projects);
    expect(tag(projects[0])).toBe("");
    expect(tag(projects[1])).toBe("");
  });

  // A machine can answer before the account's device list has caught up with
  // it — paired in another tab, or still being fetched. There is no name to
  // say, so the clash is marked and nothing is said.
  it("says nothing for a machine the device list has not caught up with", () => {
    const projects = [on("dev-1", { id: "p1", name: "relaydb" }), on("dev-9", { id: "p7", name: "relaydb" })];
    const tags = deviceTags(projects, devices);
    expect(tags.get("dev-9/p7")).toEqual({ clash: true, deviceName: null, offline: false });
    expect(tagFor(projects)(projects[1])).toBe("");
  });
});

describe("the project header actions", () => {
  it("keeps the device and direct hover actions together, with a folded summary dot", () => {
    const block = {
      projectKey: "dev-1/p1",
      name: "relaydb",
      route: { name: "workspace" },
      entries: [],
      recent: [],
      unreadCount: 4,
      unread: true,
      agentEntry: { ownUnreadCount: 4, unreadCount: 4, state: "unread" },
      clash: true,
      deviceName: "workshop",
    };
    const html = projectHeadHtml(block, { folded: new Set([block.projectKey]) });
    expect(html).toContain('class="inbox-project-tools"');
    expect(html).toContain('class="inbox-project-device"');
    expect(html).toContain("workshop");
    expect(html).toContain('class="iconbtn inbox-project-hide"');
    expect(html).toContain('class="iconbtn inbox-project-create"');
    expect(html).not.toContain("data-project-settings");
    expect(html).not.toContain("data-menu");
    expect(html).not.toContain("inbox-menu");
    expect(html).not.toContain("inbox-unread");
    expect(html.indexOf("inbox-project-actions")).toBeLessThan(html.indexOf("inbox-status-dot"));
    expect(html.match(/inbox-status-dot/g)).toHaveLength(1);
    expect(html.trim()).toMatch(/<span[^>]*inbox-status-dot[^>]*><\/span>\s*<\/div>$/);
  });

  // Which machine a block is on is a secondary tag, not a second name: it wears
  // a class of its own so it can be sized and quietened apart from the name it
  // hangs off. One mark, worn the same way on a block head and on a row.
  it("marks the machine as a tag of its own rather than plain dim text", () => {
    expect(deviceTagHtml({ clash: true, deviceName: "workshop" })).toBe(' <span class="dim inbox-device">workshop</span>');
  });
});

// A project whose machine cannot be asked anything says so — and says nothing
// else: its head offers what every head offers.
describe("a project on a machine that is away", () => {
  const block = (over = {}) => ({
    key: "project:dev-9/p1",
    projectKey: "dev-9/p1",
    name: "relaydb",
    entries: [],
    recent: [],
    unreadCount: 0,
    ...over,
  });

  // "Offline" always, not only on a name two machines share: which laptop holds
  // it stops being the useful fact the moment none of them can answer.
  it("says Offline instead of the machine's name, clash or no clash", () => {
    expect(deviceTagHtml({ clash: false, deviceName: null, offline: true })).toContain("Offline");
    expect(deviceTagHtml({ clash: true, deviceName: "workshop", offline: true })).toContain("Offline");
    expect(deviceTagHtml({ clash: true, deviceName: "workshop", offline: true })).not.toContain("workshop");
    expect(projectHeadHtml(block({ offline: true }))).toContain("Offline");
  });

  // A machine the account's device list has never heard of can answer for
  // nothing, so a project on it is offline by the same rule.
  it("counts a machine the device list does not name as offline", () => {
    const projects = [on("dev-9", { id: "p1", name: "relaydb" })];
    const tags = deviceTags(projects, devices, new Set());
    expect(tags.get("dev-9/p1")).toEqual({ clash: false, deviceName: null, offline: true });
    // …and a machine the list DOES name is offline only while it says so.
    const here = [on("dev-1", { id: "p1", name: "relaydb" })];
    expect(deviceTags(here, devices, new Set()).get("dev-1/p1").offline).toBe(false);
    expect(deviceTags(here, devices, new Set(["dev-1"])).get("dev-1/p1").offline).toBe(true);
  });

  // Nobody asked about machines — the toolbar's menu rows — is not the same as
  // "every machine is fine": the answer is simply not offered.
  it("says nothing about being away when the caller did not ask", () => {
    expect(deviceTags([on("dev-9", { id: "p1", name: "relaydb" })], devices).get("dev-9/p1").offline).toBe(false);
  });

  // Which controls a head has is what the cache holds, never whether its
  // machine is answering: Hide is a direct control on every block.
  it("offers Hide directly, whether or not its machine is away", () => {
    for (const offline of [true, false]) {
      const head = projectHeadHtml(block({ offline }));
      expect(head).toContain('data-project-hide="dev-9/p1"');
      expect(head).toContain("Hide project");
      expect(head).not.toContain("data-menu");
      expect(head).not.toContain("data-project-settings");
      expect(head.indexOf("inbox-project-actions")).toBeLessThan(head.indexOf("inbox-project-hide"));
      expect(head.indexOf("inbox-project-hide")).toBeLessThan(head.indexOf("inbox-project-create"));
    }
  });

  it("paints the same controls on a head whose machine is away as on one that answers", () => {
    const controls = (offline) =>
      projectHeadHtml(block({ offline }), { openMenuKey: "project:dev-9/p1" })
        .match(/data-project-[a-z]+|data-menu|disabled/g);
    expect(controls(true)).toEqual(controls(false));
  });
});

describe("the project head's status dot", () => {
  const project = on("dev-1", { id: "p1", name: "Build" });
  const now = Date.now();
  const headOf = (rows, ui = {}, runningTasks = new Set()) => {
    const { blocks } = workspaceProjectBlocks(rows, [project], [], null, now, runningTasks);
    return projectHeadHtml(blocks[0], ui);
  };
  const folded = { folded: new Set([project.projectKey]) };
  const agent = (over = {}) => entry("project", "p1", "Build", 0, {
    kind: "project_agent", ownUnreadCount: 0, state: "inactive", ...over,
  });

  it("leaves expanded headings without a duplicate agent dot while retaining unread totals", () => {
    const child = entry("child", "p1", "Build", 4, { state: "working" });
    for (const own of [agent({ ownUnreadCount: 1, unreadCount: 3, state: "unread" }),
      agent({ state: "working", working: true }),
      agent({ state: "unread", working: true, ownUnreadCount: 1, unreadCount: 1 })]) {
      expect(headOf([own, child])).not.toContain("inbox-status-dot");
    }
    expect(projectsUnreadCount([agent({ unreadCount: 2 }), child], [project])).toBe(6);
  });

  it("aggregates hidden children's unread and running into one folded dot, including Recent", () => {
    const rows = [
      agent(),
      entry("recent", "p1", "Build", 3, { state: "working", lastActivityMs: now - 25 * 60 * 60 * 1000 }),
      entry("task", "p1", "Build", 3, { kind: "tracker_task", state: "unread" }),
    ];
    const html = headOf(rows, folded);
    expect(html.match(/inbox-status-dot/g)).toHaveLength(1);
    expect(html).toContain("inbox-status-running");
    expect(html).toContain("inbox-status-unread");
    expect(headOf(rows)).not.toContain("inbox-status-dot");
    expect(projectsUnreadCount(rows, [project])).toBe(3);
  });

  it("pulses folded for a watched task whose assigned agent runs without a Needs-you row", () => {
    const runningTasks = new Set([project.projectKey]);
    expect(headOf([agent()], folded, runningTasks)).toContain("inbox-status-running");
    expect(headOf([agent()], {}, runningTasks)).not.toContain("inbox-status-dot");
    expect(headOf([agent()], folded)).not.toContain("inbox-status-dot");
  });

  it("folds only watched agent work while keeping the expanded head clear", () => {
    const rows = [
      agent({ state: "unread", working: true, watchedWorking: false, ownUnreadCount: 1, unreadCount: 1 }),
      entry("mixed", "p1", "Build", 0, { state: "working", working: true, watchedWorking: false }),
    ];
    expect(headOf(rows, folded)).not.toContain("inbox-status-running");
    expect(headOf(rows, folded)).toContain("inbox-status-unread");
    expect(headOf(rows)).not.toContain("inbox-status-dot");
    expect(headOf([rows[0], { ...rows[1], watchedWorking: true }], folded)).toContain("inbox-status-running");
  });
});


describe("environment inbox identities", () => {
  const projects = [on("dev-1", { id: "a", name: "Alpha", environment_id: "e" }), on("dev-1", { id: "z", name: "Zulu", environment_id: "e" }), on("dev-1", { id: "b", name: "Beta", environment_id: "f" })];
  const environmentNavigation = { support: { "dev-1": true }, environments: [{ id: "e", deviceId: "dev-1", name: "Environment" }, { id: "f", deviceId: "dev-1", name: "Other" }] };
  const rows = [entry("a", "a", "Alpha", 1, { anchorMs: 30 }), entry("z", "z", "Zulu", 1, { anchorMs: 10 }), entry("b", "b", "Beta", 0, { anchorMs: 20 })];
  it("keeps environment blocks adjacent, then sorts siblings by anchor", () => {
    const blocks = workspaceProjectBlocks(rows, projects, devices, null, 100, new Set(), null, environmentNavigation).blocks;
    expect(blocks.map(block => block.id)).toEqual(["z", "a", "b"]);
    expect(blocks[0].environmentIdentity).toMatchObject({ environmentName: "Environment", showEnvironment: true, deviceLabel: "workshop" });
    const html = projectHeadHtml(blocks[0], { folded: new Set([blocks[0].projectKey]) });
    expect(html).toContain('data-kind="project"');
    expect(html).toContain("Environment › Zulu");
    expect(html).toContain("workshop");
    expect(html).toContain("inbox-status-dot");
    expect(projectHeadHtml(blocks[2])).not.toContain("Other › Beta");
  });
  it("leaves unsupported blocks and their ordering unchanged despite cached environments", () => {
    const dated = rows.map((row) => ({ ...row, lastActivityMs: 100 }));
    const blocks = workspaceProjectBlocks(dated, projects, devices, null, 100, new Set(), null, { ...environmentNavigation, support: {} }).blocks;
    expect(blocks.map(block => block.id)).toEqual(["z", "b", "a"]);
    expect(projectHeadHtml(blocks[0])).not.toContain('data-kind="project"');
  });

  it("puts standing siblings first and sends a quiet sibling to the lower group", () => {
    const held = rows.filter((row) => row.projectId !== "a").map((row) =>
      row.projectId === "z" ? { ...row, anchorMs: null } : { ...row, lastActivityMs: 100 });
    const { blocks } = workspaceProjectBlocks(held, projects, devices, null, 100, new Set(), null, environmentNavigation);
    expect(blocks.map((block) => block.id)).toEqual(["z", "b", "a"]);
  });

  it("sinks quiet projects below active ones across environments (Zech's dev list)", () => {
    const now = 100 * 3600_000;
    const names = { build: "Build", do: "Do", skrift: "Skrift", sd: "smarter-dev" };
    const environmentProjects = Object.entries(names).map(([id, name]) =>
      on("dev-1", { id, name, environment_id: `env-${id}` }));
    const navigation = {
      support: { "dev-1": true },
      environments: Object.entries(names).map(([id, name]) => ({ id: `env-${id}`, deviceId: "dev-1", name })),
    };
    const fresh = { anchorMs: now - 3600_000, lastActivityMs: now - 60_000 };
    const stale = { anchorMs: 1, lastActivityMs: now - 3 * RECENT_AFTER_MS };
    const agent = (id) => entry(`${id}-agent`, id, names[id], 0, { kind: "project_agent", anchorMs: null, lastActivityMs: null });
    const environmentRows = [
      entry("b1", "build", "Build", 0, fresh), entry("b2", "build", "Build", 0, fresh), agent("build"),
      entry("d1", "do", "Do", 0, stale), agent("do"),
      entry("s1", "skrift", "Skrift", 0, stale), agent("skrift"),
      entry("m1", "sd", "smarter-dev", 0, fresh), entry("m2", "sd", "smarter-dev", 0, fresh),
      entry("m3", "sd", "smarter-dev", 0, fresh), agent("sd"),
    ];
    const { blocks } = workspaceProjectBlocks(environmentRows, environmentProjects, devices, null, now, new Set(), null, navigation);
    expect(blocks.map((block) => block.name)).toEqual(["Build", "smarter-dev", "Do", "Skrift"]);
    expect(blocks.map((block) => block.environmentIdentity?.environmentName)).toEqual(["Build", "smarter-dev", "Do", "Skrift"]);
  });

  it("sinks a quiet environment block below a standing legacy block", () => {
    const mixed = [...projects, on("dev-2", { id: "legacy", name: "Legacy" })];
    const legacyRow = { ...entry("legacy", "legacy", "Legacy", 1), deviceId: "dev-2", projectKey: "dev-2/legacy" };
    const quietRows = [entry("z", "z", "Zulu", 0, { anchorMs: 1, lastActivityMs: 1 }), legacyRow];
    const { blocks } = workspaceProjectBlocks(quietRows, mixed, devices, null, 100 * 3600_000, new Set(), null, environmentNavigation);
    expect(blocks.map((block) => block.id)).toEqual(["legacy", "a", "z", "b"]);
  });
});

it("archived projects and their entries are absent from inbox blocks", () => {
  const project = { id: "p1", projectKey: "d1/p1", deviceId: "d1", name: "Old", archived_at: 1 };
  const result = workspaceProjectBlocks([{ kind: "workspace", projectKey: "d1/p1", key: "d1/w1" }], [project]);
  expect(result.blocks).toHaveLength(0); expect(result.unsorted).toHaveLength(0);
});

describe("the project agent leaves the Projects face once it is quiet (#1215)", () => {
  const now = 100 * 3600_000;
  const projects = [on("dev-1", { id: "p1", name: "Build" }), on("dev-1", { id: "p2", name: "Zulu" })];
  const agent = (over = {}) => entry("agent", "p1", "Build", 0, {
    key: "project-agent:dev-1/p1", kind: "project_agent", state: "inactive", route: { name: "project", deviceId: "dev-1", projectId: "p1" }, ...over,
  });
  const busy = entry("busy", "p2", "Zulu", 0, { anchorMs: now - 10, lastActivityMs: now - 10 });
  const blockOf = (rows, at = now) => workspaceProjectBlocks(rows, projects, [], null, at).blocks.find((block) => block.id === "p1");
  const listed = (block) => keys([...block.entries, ...block.recent]);

  it("drops a project agent whose activity is past the Recent threshold from rows, Recent and its count", () => {
    const quietWorkspace = entry("old", "p1", "Build", 0, { anchorMs: 1, lastActivityMs: 1 });
    const block = blockOf([agent({ anchorMs: 1, lastActivityMs: 2 }), quietWorkspace, busy]);
    expect(listed(block)).toEqual(["workspace:dev-1/old"]);
    expect(block.recent).toHaveLength(1);
    expect(block.agentEntry.key).toBe("project-agent:dev-1/p1");
  });

  it("drops a project agent nobody has talked to", () => {
    expect(listed(blockOf([agent({ anchorMs: null, lastActivityMs: null }), busy]))).toEqual([]);
  });

  it.each([
    ["fresh activity", { anchorMs: now - 10, lastActivityMs: now - 10 }],
    ["working", { anchorMs: 1, lastActivityMs: 1, working: true, state: "working" }],
    ["unread", { anchorMs: 1, lastActivityMs: 1, unreadCount: 2, state: "unread" }],
    ["descendant unread", { anchorMs: 1, lastActivityMs: 1, descendantUnread: true, state: "unread" }],
  ])("keeps the project agent listed exactly as today while it has %s", (_, over) => {
    const block = blockOf([agent(over), busy]);
    expect(listed(block)).toEqual(["project-agent:dev-1/p1"]);
    // Placement is today's rule: working or fresh rows stand; unread on an
    // old conversation keeps today's Recent place, and counts there.
    expect(keys(block.recent)).toEqual(over.working || over.lastActivityMs > 2 ? [] : ["project-agent:dev-1/p1"]);
  });

  it("leaves at the cutoff clock and sinks a block that held only that row, head intact", () => {
    const fresh = agent({ anchorMs: now - RECENT_AFTER_MS, lastActivityMs: now - RECENT_AFTER_MS + 1 });
    const order = (at) => workspaceProjectBlocks([fresh, busy], projects, [], null, at).blocks.map((block) => block.id);
    expect(listed(blockOf([fresh, busy], now))).toEqual(["project-agent:dev-1/p1"]);
    expect(order(now)).toEqual(["p1", "p2"]);
    const quiet = blockOf([fresh, busy], now + 1);
    expect(listed(quiet)).toEqual([]);
    expect(quiet.standing).toBe(false);
    expect(order(now + 1)).toEqual(["p2", "p1"]);
    const head = projectHeadHtml(quiet);
    expect(head).toContain('data-project-chat="dev-1/p1"');
    expect(head).toMatch(/data-project-fold="dev-1\/p1"[^>]* disabled/);
  });
});

describe("the project head's Chat button (#1215)", () => {
  const project = on("dev-1", { id: "p1", name: "Build" });
  const headFor = (rows, ui) => projectHeadHtml(workspaceProjectBlocks(rows, [project], [], null, Date.now()).blocks[0], ui);

  it("stands before the hover-revealed actions, outside them, named Chat, with no state of its own", () => {
    const html = headFor([]);
    const tools = html.slice(html.indexOf('class="inbox-project-tools"'));
    const actions = tools.slice(tools.indexOf('class="inbox-project-actions"'));
    const chat = tools.indexOf("data-project-chat");
    expect(chat).toBeGreaterThan(-1);
    // Always shown, so it is not inside the actions that only hover reveals.
    expect(actions).not.toContain("data-project-chat");
    expect(chat).toBeLessThan(tools.indexOf('class="inbox-project-device"'));
    expect(chat).toBeLessThan(tools.indexOf('class="inbox-project-actions"'));
    expect(actions.indexOf("data-project-hide")).toBeLessThan(actions.indexOf("data-project-create"));
    const button = html.match(/<button[^>]*data-project-chat[^>]*>/)[0];
    expect(button).toContain('class="iconbtn inbox-project-chat"');
    expect(button).toContain('aria-label="Chat"');
    expect(button).toContain('title="Chat"');
    expect(button).toContain('data-project-chat="dev-1/p1"');
    expect(button).not.toMatch(/unread|working|status|aria-current|disabled/);
    const fullButton = html.match(/<button[^>]*data-project-chat[^>]*>[\s\S]*?<\/button>/)[0];
    expect(fullButton).toContain(messageCircle);
  });

  it("is the same whether the head is folded or not", () => {
    const chatOf = (html) => html.match(/<button[^>]*data-project-chat[^>]*>[\s\S]*?<\/button>/)[0];
    expect(chatOf(headFor([], { folded: new Set([project.projectKey]) }))).toBe(chatOf(headFor([])));
  });
});
