// @vitest-environment jsdom

// One icon per kind of thing, everywhere the app names it (#464). core/icons.js
// says which glyph is which thing's; these hold every surface to it.

import { describe, expect, it } from "vitest";
import indexHtml from "../index.html?raw";
import { agentModesPanelHtml } from "../src/core/agentModes.js";
import { agentRolesPanelHtml } from "../src/core/agentRolesPanel.js";
import { consoleNewTerminalHtml } from "../src/core/console.js";
import { defaultHarnessPanelHtml } from "../src/core/defaultHarness.js";
import { WORKSPACE_TABS } from "../src/core/directoryRail.js";
import { entryHtml } from "../src/core/globalSearchRows.js";
import { harnessDefaultsPanelHtml } from "../src/core/harnessDefaults.js";
import { harnessIcon } from "../src/core/harnessIcon.js";
import * as icons from "../src/core/icons.js";
import { isolationPanelHtml } from "../src/core/isolation.js";
import { AGENT_CHOICE, PICK_CHOICE, PROJECT_CHOICE, TASK_CHOICE, TASKS_CHOICE, WORKSPACE_CHOICE } from "../src/core/mismatchShadeModel.js";
import { shadeHtml } from "../src/core/mismatchShadeRender.js";
import { projectAgentPanelHtml } from "../src/core/projectAgentSetting.js";
import { pageTabs } from "../src/core/projectPages/faces.js";
import { taskReviewSummaryHtml } from "../src/core/taskReviewSummaryRender.js";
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
