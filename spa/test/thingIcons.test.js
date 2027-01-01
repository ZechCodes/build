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
import { identityBadgeHtml } from "../src/core/environmentIdentity.js";
import { entryHtml } from "../src/core/globalSearchRows.js";
import { globalSearchSources } from "../src/core/globalSearchSources.js";
import { harnessDefaultsPanelHtml } from "../src/core/harnessDefaults.js";
import { agentIconHtml, harnessIcon } from "../src/core/harnessIcon.js";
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
import { COMMENT_MARK, OPEN_MARK, REPLY_MARK, UP_MARK } from "../src/core/textIcons.js";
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

const fragment = (html) => {
  const template = document.createElement("template");
  template.innerHTML = html;
  return template.content;
};

describe("the set", () => {
  it.each(Object.entries(THINGS))("%s is the %s glyph", (name, glyph) => {
    expect(glyphsIn(icons[name])).toEqual([glyph]);
  });

  it("imports each thing's glyph once except for the task status mark", () => {
    const glyphs = importedGlyphs(srcSourceOf("core/icons.js"));
    const repeated = Object.values(THINGS).filter((glyph) => glyphs.filter((other) => other === glyph).length !== 1);
    expect(repeated).toEqual(["square-check"]);
    expect(icons.ICON_FOLDERS).toBe(icons.ICON_PROJECT);
    const users = srcJsFiles().filter((file) => /\bICON_SQUARE_CHECK\b/.test(srcSourceOf(file)));
    expect(users).toEqual(["core/icons.js", "core/inboxRowOptions.js", "core/taskReviewLayout.js", "core/trackerChips.js"]);
  });

  it("is where every surface gets a thing's icon", () => {
    const strays = srcJsFiles().filter((file) => file !== "core/icons.js")
      .flatMap((file) => importedGlyphs(srcSourceOf(file)).filter((glyph) => Object.values(THINGS).includes(glyph))
        .map((glyph) => `${file}: ${glyph}`));
    expect(strays).toEqual([]);
  });

  it("keeps emoji-capable marks out of visible labels", () => {
    const views = [
      "core/agentSurfacesRender.js", "core/replyQuote.js", "core/markdownFootnotes.js",
      "core/threadEvents.js", "sheets/browser.js", "commentPop.js", "core/taskRender.js", "core/textIcons.js",
    ];
    // Preserve the old text for selection and assistive technology only.
    const visible = (file) => srcSourceOf(file).replace(/<span class="sr-only">[^<]*<\/span>/g, "");
    expect(views.filter((file) => /[\p{Emoji}&&[^\x00-\x7f]](?!\ufe0e)/v.test(visible(file)))).toEqual([]);
  });

  it.each([
    [COMMENT_MARK, "💬", "message-square"], [OPEN_MARK, "↗", "arrow-up-right"],
    [REPLY_MARK, "↩", "reply"], [UP_MARK, "⬆", "arrow-up"],
  ])("keeps the original text behind a decorative SVG (%#)", (markup, text, icon) => {
    const mark = fragment(markup);
    expect(mark.textContent).toBe(text);
    expect(mark.querySelector(".sr-only").textContent).toBe(text);
    expect(mark.querySelector(`[aria-hidden="true"] > svg.lucide-${icon}`)).not.toBeNull();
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
    ["Project agent", () => projectAgentPanelHtml(), "bot"],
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

// A project's own agent wears its project's badge where other agents wear their
// provider's logo, and looks like them everywhere else (#568).

const PIN = "project-pin";
const WORKER = "project-worker";
const roster = [
  { id: PIN, project_role: "coordinator", provider: "claude_adk", name: "Lead" },
  { id: WORKER, project_role: "worker", provider: "codex", name: "Astra" },
];
const agentModels = Object.fromEntries(roster.map((agent) => [agent.id, agent]));
const BADGE = Object.freeze({ key: "d/env-1", name: "Build", deviceId: "d", projectId: "p" });
const contextWith = (projectBadge) => ({ projectName: "Build", projectBadge, identities: agentModels });
const placeWith = (projectBadge) => ({ deviceId: "d", projectId: "p", projectName: "Build", projectBadge });

const feedOf = (agents, pinned, name = "Build") => ({
  projects: [{ id: "p", name, projectKey: "d/p", deviceId: "d", entity_id: "e", environment_id: "env-1",
    projectRoster: { agents, ...(pinned === undefined ? {} : { pinned_agent_id: pinned }) } }],
});
const chatRows = (agents, pinned, name) => inboxConversations(feedOf(agents, pinned, name));
const inboxRow = (row) => inboxRowHtml(inboxRowPresentation(row, { group: "idle" }));
/** The project is named exactly when the case says its badge is known. */
const chatRowOf = (id, badge = BADGE) => chatRows(roster, PIN, badge ? "Build" : "").find((row) => row.agentId === id);
const menuRow = (id, badge) => {
  const row = { ...chatRowOf(id, badge), agentId: id, unreadCount: 0 };
  return agentMenuEntries({ projectAgents: [row], active: [], finished: [], hiddenMatches: 0 },
    { project: { name: "Build" }, listed: true })[0].html;
};
const foundAgent = (id, badge) => {
  const { agents } = globalSearchSources({ feed: feedOf(roster, PIN, badge ? "Build" : ""), catalog: { projects: [], destinations: [] }, taskLists: [] });
  return entryHtml({ type: "row", key: "a", row: agents.find((row) => row.target.agentId === id) });
};
const head = (id, projectBadge = BADGE) =>
  panelHeadHtml("Lead", "chat", { provider: agentModels[id].provider, isProjectAgent: id === PIN, projectBadge });
const timeline = (data, options, badge = BADGE) => threadHtml(
  { id: "c", items: [{ type: "message", data: { sequence: 1, id: "m", body: "Hello.", ...data } }] },
  { place: placeWith(badge), agentModels, ...options });
const spoken = (id, badge) => timeline({ role: "agent" },
  { speakers: { agent: { name: "Lead", provider: agentModels[id].provider, isProjectAgent: id === PIN } } }, badge);
const arrived = (id, badge) => timeline({ role: "user",
  from_agent: { id, name: agentModels[id].name, owner: { kind: "project", id: "p", name: "Build" } } }, {}, badge);
const noticed = (id, projectBadge = BADGE) => taskNoticeLineHtml(
  { number: 4, title: "Fix", task_id: "t", action: "commented", actor: id },
  { place: placeWith(null), agentModels, projectName: "Build", projectBadge });
const actor = (id) => ({ kind: "agent", agent_id: id });

/** Each surface that shows a provider's logo, drawing one agent with this badge known. */
const LOGO_SURFACES = [
  ["the shared icon", (id, projectBadge) => agentIconHtml({ provider: agentModels[id].provider, isProjectAgent: id === PIN, projectBadge })],
  ["an Inbox row", (id, badge) => inboxRow(chatRowOf(id, badge))],
  ["a chat's head", head],
  ["a message it says", spoken],
  ["a task comment", (id, badge) => taskAvatarHtml(actor(id), contextWith(badge))],
  ["a task's links", (id, badge) => actorIdentityHtml(actor(id), contextWith(badge), { icon: true })],
];
/** Each surface that shows the robot for every agent. */
const ROBOT_SURFACES = [
  ["the Agents menu", menuRow],
  ["search", foundAgent],
];
const badgesIn = (html) => [...fragment(html).querySelectorAll(".identity-badge")].map((badge) => badge.outerHTML);
const logoIn = (html) => fragment(html).querySelector("[data-harness-icon]")?.dataset.harnessIcon;

it("a past action about a task names its agent and wears no logo or badge (#630)", () => {
  for (const id of [PIN, WORKER]) {
    expect(logoIn(noticed(id))).toBeUndefined();
    expect(badgesIn(noticed(id))).toEqual([]);
  }
});

describe("a project's own agent", () => {
  it.each(LOGO_SURFACES)("wears the project's badge in %s", (_, html) => {
    expect(badgesIn(html(PIN, BADGE))).toEqual([fragment(identityBadgeHtml(BADGE)).firstElementChild.outerHTML]);
    expect(logoIn(html(PIN, BADGE))).toBe("project");
  });

  it.each(LOGO_SURFACES)("keeps its provider's logo in %s until the cache names the project", (_, html) => {
    expect(badgesIn(html(PIN, null))).toEqual([]);
    expect(logoIn(html(PIN, null))).toBe("claude_adk");
  });

  it.each(LOGO_SURFACES)("leaves another agent of the project its provider's logo in %s", (_, html) => {
    expect(badgesIn(html(WORKER, BADGE))).toEqual([]);
    expect(logoIn(html(WORKER, BADGE))).toBe("codex");
  });

  it.each(ROBOT_SURFACES)("wears the robot like the others in %s", (_, html) => {
    for (const id of [PIN, WORKER]) {
      expect(glyphsIn(html(id, BADGE))[0]).toBe("bot");
      expect(badgesIn(html(id, BADGE))).toEqual([]);
    }
  });

  it.each([
    ["a workspace's strip", () => projectAgentBubble({ name: "Build", agents: roster, pinnedAgentId: PIN })],
    ["its own strip", () => railBubbles({ kind: "project", projectName: "Build", agents: roster, pinnedAgentId: PIN })[0]],
    ["its own strip before it starts", () => railBubbles({ kind: "project", projectName: "Build" })[0]],
  ])("wears the project's initial on %s, which shows neither logo nor robot", (_, bubble) => {
    expect(fragment(bubbleHtml(bubble())).querySelector(".rail-bubble-label").innerHTML).toBe("B");
  });

  it("wears the initial over a message it sends to another agent, as that agent's other senders do", () => {
    for (const id of [PIN, WORKER]) {
      const face = fragment(arrived(id)).querySelector(".chat-avatar");
      expect([face.className, face.textContent]).toEqual(["thread-avatar chat-avatar is-project", agentModels[id].name[0]]);
    }
  });

  it("keeps the provider's logo while the cached list cannot say which agent it is", () => {
    const unsaid = roster.map(({ project_role: _role, ...agent }) => agent);
    expect(chatRows(unsaid).map((row) => row.isProjectAgent)).toEqual([false, false]);
    expect(inboxRow(chatRows(unsaid)[0])).toContain('data-harness-icon="claude_adk"');
  });

  it("names the provider in the badge's tooltip, which the logo used to show", () => {
    expect(agentIconHtml({ provider: "claude", isProjectAgent: true, projectBadge: BADGE })).toMatch(/title="Project agent · Claude[^"]*"/);
    expect(agentIconHtml({ isProjectAgent: true, projectBadge: BADGE })).not.toContain("title=");
  });

  it("is told from the others by one helper", () => {
    const direct = srcJsFiles().filter((file) => /\bharnessIconHtml\(/.test(srcSourceOf(file)));
    // The "Harness icon" option previews the provider even when the current
    // icon is a project badge, upload or emoji. Agent identities still use the helper.
    expect(direct).toEqual(["core/agentRail.js", "core/harnessIcon.js", "core/iconPicker.js", "core/projectAgentPicker.js"]);
  });
});
