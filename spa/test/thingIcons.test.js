// @vitest-environment jsdom

// One icon per kind of thing, everywhere the app names it (#464). core/icons.js
// says which glyph is which thing's; these hold every surface to it.

import { describe, expect, it } from "vitest";
import indexHtml from "../index.html?raw";
import { agentMenuEntries } from "../src/core/agentMenuView.js";
import { agentModesPanelHtml } from "../src/core/agentModes.js";
import { bubbleHtml, panelHeadHtml } from "../src/core/agentRail.js";
import { projectAgentBubble, railBubbles } from "../src/core/agentRailModel.js";
import { agentRolesPanelHtml } from "../src/core/agentRolesPanel.js";
import { chatAvatarHtml } from "../src/core/chatPresentation.js";
import { consoleNewTerminalHtml } from "../src/core/console.js";
import { defaultHarnessPanelHtml } from "../src/core/defaultHarness.js";
import { WORKSPACE_TABS } from "../src/core/directoryRail.js";
import { entryHtml } from "../src/core/globalSearchRows.js";
import { harnessDefaultsPanelHtml } from "../src/core/harnessDefaults.js";
import { agentGlyph, agentIconHtml, harnessIcon } from "../src/core/harnessIcon.js";
import * as icons from "../src/core/icons.js";
import { inboxConversations } from "../src/core/inboxConversations.js";
import { inboxRowHtml, inboxRowPresentation } from "../src/core/inboxRowView.js";
import { isolationPanelHtml } from "../src/core/isolation.js";
import { AGENT_CHOICE, PICK_CHOICE, PROJECT_CHOICE, TASK_CHOICE, TASKS_CHOICE, WORKSPACE_CHOICE } from "../src/core/mismatchShadeModel.js";
import { shadeHtml } from "../src/core/mismatchShadeRender.js";
import { projectAgentPanelHtml } from "../src/core/projectAgentSetting.js";
import { pageTabs } from "../src/core/projectPages/faces.js";
import { taskAvatarHtml } from "../src/core/taskAvatar.js";
import { taskReviewSummaryHtml } from "../src/core/taskReviewSummaryRender.js";
import { threadHtml } from "../src/core/thread.js";
import { actorIdentityHtml } from "../src/core/trackerIdentity.js";
import { taskNoticeLineHtml } from "../src/core/trackerNotice.js";
import { watchSettingPanelHtml } from "../src/core/watchSetting.js";
import { workspaceLifecyclePanelHtml } from "../src/core/workspaceLifecycleSetting.js";
import { srcJsFiles, srcSourceOf } from "./treeFiles.js";

/** Each thing's name in core/icons.js, and the lucide glyph that is only its. */
const THINGS = {
  ICON_PROJECT: "folders",
  ICON_WORKSPACE: "monitor",
  ICON_AGENT: "bot",
  ICON_TASK: "square-check",
  ICON_REVIEW: "git-pull-request",
  ICON_CHAT: "message-circle",
  ICON_COMMENT: "message-square",
  ICON_TERMINAL: "terminal",
  ICON_BRANCH: "git-branch",
  ICON_FOLDER: "folder",
  ICON_REPOSITORY: "folder-git-2",
  ICON_FILE: "file",
  ICON_PAGE: "app-window",
  ICON_SECRET: "key-round",
  ICON_INBOX: "inbox",
};

const glyphsIn = (html) => [...html.matchAll(/class="lucide lucide-([\w-]+)"/g)].map((match) => match[1]);
const importedGlyphs = (source) => [...source.matchAll(/lucide-static\/icons\/([\w-]+)\.svg/g)].map((match) => match[1]);

describe("the set", () => {
  it.each(Object.entries(THINGS))("%s is the %s glyph", (name, glyph) => {
    expect(glyphsIn(icons[name])).toEqual([glyph]);
  });

  it("gives a thing's glyph no second name, but for a done task's mark", () => {
    const glyphs = importedGlyphs(srcSourceOf("core/icons.js"));
    const repeated = Object.values(THINGS).filter((glyph) => glyphs.filter((other) => other === glyph).length !== 1);
    expect(repeated).toEqual(["square-check"]);
    const users = srcJsFiles().filter((file) => /\bICON_SQUARE_CHECK\b/.test(srcSourceOf(file)));
    expect(users).toEqual(["core/icons.js", "core/trackerChips.js"]);
  });

  it("is where every surface gets a thing's icon", () => {
    const strays = srcJsFiles().filter((file) => file !== "core/icons.js")
      .flatMap((file) => importedGlyphs(srcSourceOf(file)).filter((glyph) => Object.values(THINGS).includes(glyph))
        .map((glyph) => `${file}: ${glyph}`));
    expect(strays).toEqual([]);
  });

  it("is not stood in for by an emoji", () => {
    const pictured = srcJsFiles().filter((file) => /📦|📁|📂|🗂|🤖|🖥|💻|🎭|🧭|🧹|👀|🔑|🔒|📄/u.test(srcSourceOf(file)));
    expect(pictured).toEqual([]);
  });
});

const shadeChoice = (act) => shadeHtml({ heading: "", choices: [{ act, kind: "x", name: "" }], note: "" });
const searchRow = (kind) => entryHtml({ type: "row", key: kind, row: { kind, name: "x", hash: "#/", context: "", status: "" } });

describe("a surface", () => {
  it.each([
    ["an agent found by search", () => searchRow("agent"), "bot"],
    ["a task found by search", () => searchRow("task"), "square-check"],
    ["a project found by search", () => searchRow("project"), "folders"],
    ["a workspace found by search", () => searchRow("workspace"), "monitor"],
    ["a task on the shade", () => shadeChoice(TASK_CHOICE), "square-check"],
    ["a choice of tasks on the shade", () => shadeChoice(TASKS_CHOICE), "square-check"],
    ["a project on the shade", () => shadeChoice(PROJECT_CHOICE), "folders"],
    ["a workspace on the shade", () => shadeChoice(WORKSPACE_CHOICE), "monitor"],
    ["an agent on the shade", () => shadeChoice(AGENT_CHOICE), "bot"],
    ["another agent on the shade", () => shadeChoice(PICK_CHOICE), "bot"],
    ["an agent of an unknown provider", () => harnessIcon("unheard-of"), "bot"],
    ["the Files tab", () => WORKSPACE_TABS.find(({ id }) => id === "files").icon, "folder"],
    ["the Tasks tab", () => WORKSPACE_TABS.find(({ id }) => id === "tasks").icon, "square-check"],
    ["a project page that names no icon", () => pageTabs({ pages: [{ id: "a", title: "A" }] })[0].icon, "app-window"],
    ["a review's status", () => taskReviewSummaryHtml({ status: "open" }), "git-pull-request"],
    ["New terminal", () => consoleNewTerminalHtml(), "terminal"],
    ["Agent modes", () => agentModesPanelHtml(), "bot"],
    ["Models and roles", () => agentRolesPanelHtml(), "bot"],
    ["Fallback agent", () => defaultHarnessPanelHtml(), "bot"],
    ["Project agent", () => projectAgentPanelHtml(), "folders"],
    ["Agent defaults", () => harnessDefaultsPanelHtml(), "bot"],
    ["Quiet workspaces", () => workspaceLifecyclePanelHtml(), "monitor"],
    ["Work isolation", () => isolationPanelHtml(), "monitor"],
    ["Watching", () => watchSettingPanelHtml(), "square-check"],
  ])("shows %s with its thing's icon", (_, html, glyph) => {
    expect(glyphsIn(html())[0]).toBe(glyph);
  });

  it("draws the Inbox's button in index.html with the Inbox's own shapes", () => {
    const page = new DOMParser().parseFromString(indexHtml, "text/html");
    const icon = new DOMParser().parseFromString(icons.ICON_INBOX, "text/html").querySelector("svg");
    const shapes = (svg) => [...svg.children].map((shape) => shape.outerHTML);
    expect(shapes(page.querySelector("#inbox-open svg"))).toEqual(shapes(icon));
  });
});

// A project's own agent wears the project's icon wherever an agent is drawn
// (#546). `agent` draws one through each surface, as the project's or not.

const PIN = "project-pin";
const WORKER = "project-worker";
const roster = [
  { id: PIN, project_role: "coordinator", provider: "claude_adk", name: "Lead" },
  { id: WORKER, project_role: "worker", provider: "codex", name: "Astra" },
];
const agentModels = Object.fromEntries(roster.map((agent) => [agent.id, agent]));
const context = { projectName: "Build", identities: agentModels };
const place = { deviceId: "d", projectId: "p" };

const chatRows = (agents, pinned) => inboxConversations({
  projects: [{ id: "p", name: "Build", projectKey: "d/p", deviceId: "d", entity_id: "e",
    projectRoster: { agents, ...(pinned === undefined ? {} : { pinned_agent_id: pinned }) } }],
});
const inboxRow = (row) => inboxRowHtml(inboxRowPresentation(row, { group: "idle" }));
const chatRowOf = (id) => chatRows(roster, PIN).find((row) => row.agentId === id);
const menuRow = (id) => {
  const row = { ...chatRowOf(id), agentId: id, unreadCount: 0 };
  return agentMenuEntries({ projectAgents: [row], active: [], finished: [], hiddenMatches: 0 },
    { project: { name: "Build" }, listed: true })[0].html;
};
const head = (id) => panelHeadHtml("Lead", "chat", { provider: agentModels[id].provider, isProjectAgent: id === PIN });
const timeline = (data, options) => threadHtml(
  { id: "c", items: [{ type: "message", data: { sequence: 1, id: "m", body: "Hello.", ...data } }] }, { place, agentModels, ...options });
const spoken = (id) => timeline({ role: "agent" },
  { speakers: { agent: { name: "Lead", provider: agentModels[id].provider, isProjectAgent: id === PIN } } });
const arrived = (id) => timeline({ role: "user",
  from_agent: { id, name: agentModels[id].name, owner: { kind: "project", id: "p", name: "Build" } } });
const noticed = (id) => taskNoticeLineHtml(
  { number: 4, title: "Fix", task_id: "t", action: "commented", actor: id }, { place, agentModels, projectName: "Build" });
const actor = (id) => ({ kind: "agent", agent_id: id });

describe("a project's own agent", () => {
  it.each([
    ["the shared icon", () => agentIconHtml({ provider: "claude", isProjectAgent: true })],
    ["the shared glyph", () => agentGlyph(true)],
    ["an Inbox row", () => inboxRow(chatRowOf(PIN))],
    ["the Agents menu", () => menuRow(PIN)],
    ["search", () => entryHtml({ type: "row", key: "a", row: { kind: "agent", isProjectAgent: true, name: "x", hash: "#/", context: "", status: "" } })],
    ["the shade", () => shadeHtml({ heading: "", choices: [{ act: AGENT_CHOICE, kind: "x", name: "", isProjectAgent: true }], note: "" })],
    ["a chat's head", () => head(PIN)],
    ["a message it says", () => spoken(PIN)],
    ["a message it sends to another agent", () => arrived(PIN)],
    ["a task notice", () => noticed(PIN)],
    ["a task comment", () => taskAvatarHtml(actor(PIN), context)],
    ["a task's links", () => actorIdentityHtml(actor(PIN), context, { icon: true })],
    ["a workspace's strip", () => bubbleHtml(projectAgentBubble({ name: "Build", agents: roster, pinnedAgentId: PIN }))],
    ["its own strip", () => bubbleHtml(railBubbles({ kind: "project", projectName: "Build", agents: roster, pinnedAgentId: PIN })[0])],
    ["its own strip before it starts", () => bubbleHtml(railBubbles({ kind: "project", projectName: "Build" })[0])],
  ])("wears the project's icon in %s", (_, html) => {
    expect(glyphsIn(html())[0]).toBe("folders");
    expect(html()).not.toContain('data-harness-icon="claude');
  });

  it.each([
    ["an Inbox row", () => inboxRow(chatRowOf(WORKER))],
    ["a chat's head", () => head(WORKER)],
    ["a message it says", () => spoken(WORKER)],
    ["a task notice", () => noticed(WORKER)],
    ["a task comment", () => taskAvatarHtml(actor(WORKER), context)],
    ["a task's links", () => actorIdentityHtml(actor(WORKER), context, { icon: true })],
  ])("leaves another agent of the project its provider's logo in %s", (_, html) => {
    expect(html()).toContain('data-harness-icon="codex"');
    expect(html()).not.toContain('data-harness-icon="project"');
  });

  it("leaves other agents the robot where no provider is shown", () => {
    expect(glyphsIn(agentGlyph(false))).toEqual(["bot"]);
    expect(glyphsIn(menuRow(WORKER))[0]).toBe("bot");
    expect(glyphsIn(arrived(WORKER))[0]).not.toBe("folders");
  });

  it("keeps the provider's logo while the cached list cannot say which agent it is", () => {
    const unsaid = roster.map(({ project_role: _role, ...agent }) => agent);
    expect(chatRows(unsaid).map((row) => row.isProjectAgent)).toEqual([false, false]);
    expect(inboxRow(chatRows(unsaid)[0])).toContain('data-harness-icon="claude_adk"');
  });

  it("names the provider in the icon's tooltip, which the logo used to show", () => {
    expect(agentIconHtml({ provider: "claude", isProjectAgent: true })).toMatch(/title="Project agent · Claude[^"]*"/);
    expect(agentIconHtml({ isProjectAgent: true })).not.toContain("title=");
  });

  it("is told from the others by one helper", () => {
    const direct = srcJsFiles().filter((file) => /\bharnessIconHtml\(/.test(srcSourceOf(file)));
    // agentRail.js draws the chooser of providers; harnessIcon.js is the helper.
    expect(direct).toEqual(["core/agentRail.js", "core/harnessIcon.js"]);
  });
});
