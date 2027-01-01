// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { chatHeadPlace, chatHeaderHtml, chatHeaderLayout, conversationScope } from "../src/core/chatHeader.js";
import { syncDeviceChip } from "../src/core/deviceChip.js";

// The rules alone: a comment may name a token to say why it is not used.
const sheet = (name) => readFileSync(resolve(process.cwd(), `src/styles/${name}.css`), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
const styles = sheet("chat");
const shared = sheet("chatHead");

const CONVERSATION = {
  name: "Reviewer",
  heading: { text: "Care reconciliation rules", starting: false },
  provider: "claude_adk",
  scope: { kind: "project", label: "Zimmerman Web", href: "#/project/p1?agent=a1" },
  project: { name: "Zimmerman Web", href: "#/project/p1" },
  controlsHtml: '<button type="button" class="rail-tui">TUI</button>',
};

const headOf = (given) => {
  const host = document.createElement("div");
  host.innerHTML = chatHeaderHtml({ ...CONVERSATION, ...given });
  return host.firstElementChild;
};

describe("the conversation's header beside the list", () => {
  const head = headOf({ layout: "two-column" });

  it("titles the conversation with its topic and says who it is with and where", () => {
    expect(head.matches('.rail-head[data-chat-header="compact"]')).toBe(true);
    // The panel's column is pinned by this one class name; the form rides an attribute.
    expect(head.className).toBe("rail-head");
    expect(head.querySelector(".chat-head-title").textContent).toBe("Care reconciliation rules");
    expect(head.querySelector(".chat-head-title").matches(".rail-who-work")).toBe(true);
    const meta = head.querySelector(".chat-head-meta");
    expect(meta.querySelector('.rail-harness-icon[data-harness-icon="claude_adk"]')).not.toBeNull();
    expect(meta.querySelector(".rail-who-name").textContent).toBe("Reviewer");
    const scope = meta.querySelector('a.chat-head-scope[data-scope="project"]');
    expect(scope.textContent.trim()).toBe("Zimmerman Web");
    expect(scope.getAttribute("href")).toBe("#/project/p1?agent=a1");
    expect(scope.hasAttribute("data-chat-head-link")).toBe(true);
    expect(scope.getAttribute("aria-label")).toBe("Go to project Zimmerman Web");
    expect(scope.querySelector("svg")).not.toBeNull();
    expect(meta.textContent).not.toContain("Project scope");
    expect(meta.querySelector(".chat-head-device")).toBeNull();
    expect(head.querySelector(".rail-who").title).toBe("Care reconciliation rules");
  });

  it("leaves out the way back and the bar the page behind it already gives", () => {
    expect(head.querySelector("[data-chat-back]")).toBeNull();
    expect(head.querySelector(".chat-head-bar, .chat-head-crumbs, .chat-head-device")).toBeNull();
    expect(head.querySelector("[data-layout-menu]")).toBeNull();
  });

  it("offers no Open icon: the scope link is the way to the conversation's page", () => {
    expect(head.querySelector("[data-chat-open-project]")).toBeNull();
    expect(head.lastElementChild.matches(".rail-tui")).toBe(true);
  });

  it("keeps the conversation's own controls and wears no status badge", () => {
    expect(head.querySelector(".rail-tui")).not.toBeNull();
    expect(head.querySelector(".badge, .status-badge, [data-status]")).toBeNull();
    expect(head.textContent).not.toContain("Needs you");
  });
});

describe("the conversation's header on a panel of its own", () => {
  const head = headOf({
    layout: "single", hosted: true,
    scope: { kind: "workspace", label: "mint-agent", href: "#/project/p1/workspace/w1/changes?agent=a1" },
    project: { name: "Build", href: "#/project/p1" },
  });

  it("leads with the way back to the list and only the project it lives in, as a link", () => {
    expect(head.dataset.chatHeader).toBe("single");
    const bar = head.querySelector(".chat-head-bar");
    const back = bar.querySelector("button[data-chat-back]");
    expect(back.getAttribute("aria-label")).toBe("Back to Inbox");
    expect(back.textContent.trim()).toBe("");
    expect(back.querySelector('.back-badge[data-digits="0"]')).not.toBeNull();
    const crumbs = bar.querySelector(".chat-head-crumbs");
    expect(crumbs.getAttribute("aria-label")).toBe("Conversation");
    const project = crumbs.querySelector("a.chat-head-project[data-chat-head-link]");
    expect(project.querySelector('[aria-hidden="true"] svg.lucide-folders')).not.toBeNull();
    expect(project.lastElementChild.textContent).toBe("Build");
    expect(project.title).toBe("Go to project Build");
    expect(project.getAttribute("href")).toBe("#/project/p1");
    expect(project.getAttribute("aria-label")).toBe("Go to project Build");
    expect(bar.textContent).not.toContain("mint-agent");
  });

  it("follows the project name with a device chip that waits for a name", () => {
    const device = head.querySelector(".chat-head-crumbs .chat-head-device");
    expect(device.previousElementSibling.matches(".chat-head-project")).toBe(true);
    expect(device.hidden).toBe(true);
    syncDeviceChip(head.parentElement, "Studio <Mac>");
    expect(device.hidden).toBe(false);
    expect(device.textContent).toBe("Studio <Mac>");
    expect(device.title).toBe("Device: Studio <Mac>");
    syncDeviceChip(head.parentElement, "");
    expect(device.hidden).toBe(true);
  });

  it("names the workspace under the title, with the branch icon, as the way to the conversation's page", () => {
    const scope = head.querySelector('.chat-head-meta a.chat-head-scope[data-scope="workspace"]');
    expect(scope.textContent.trim()).toBe("mint-agent");
    expect(scope.getAttribute("href")).toBe("#/project/p1/workspace/w1/changes?agent=a1");
    expect(scope.getAttribute("aria-label")).toBe("Go to workspace mint-agent");
  });

  it("ends the bar on the layout menu with no Open icon", () => {
    const bar = head.querySelector(".chat-head-bar");
    const layout = bar.querySelector("button[data-layout-menu]");
    expect(layout.getAttribute("aria-haspopup")).toBe("menu");
    expect(layout.getAttribute("aria-expanded")).toBe("false");
    expect(layout.title).toBe("Inbox layout");
    expect(head.querySelector("[data-chat-open-project]")).toBeNull();
  });

  it("puts the controls in the bar above the title and identity", () => {
    const [bar, who] = head.children;
    expect(bar.matches(".chat-head-bar")).toBe(true);
    expect(who.matches(".rail-who")).toBe(true);
    expect(who.querySelector(".chat-head-title").textContent).toBe("Care reconciliation rules");
    expect(who.querySelector(".rail-who-name").textContent).toBe("Reviewer");
    expect(bar.querySelector(".rail-tui")).not.toBeNull();
  });
});

describe("what a header says when there is less to say", () => {
  it("titles a conversation with nothing named yet by who it is with", () => {
    const head = headOf({ layout: "two-column", name: "New agent", heading: null, provider: "" });
    expect(head.querySelector(".chat-head-title").textContent).toBe("New agent");
    expect(head.querySelector(".chat-head-title").matches(".rail-who-name")).toBe(true);
    expect(head.querySelector(".rail-who-work")).toBeNull();
    expect(head.querySelector(".rail-who").title).toBe("New agent");
    expect(head.querySelector(".chat-head-scope").textContent.trim()).toBe("Zimmerman Web");
  });

  it("shimmers a title the agent has not written yet", () => {
    const head = headOf({ heading: { text: "Starting…", starting: true } });
    expect(head.querySelector(".rail-who-work").classList.contains("rail-who-starting")).toBe(true);
    expect(head.querySelector(".rail-who-name").classList.contains("rail-who-starting")).toBe(false);
  });

  it("writes what it is given as text", () => {
    const head = headOf({ layout: "single", hosted: true, name: "<b>x</b>",
      scope: { kind: "workspace", label: "<i>w</i>", href: "#/w" }, project: { name: "<u>p</u>", href: "#/p" } });
    expect(head.querySelector(".rail-who-name").textContent).toBe("<b>x</b>");
    expect(head.querySelector('.chat-head-scope[data-scope="workspace"]').textContent.trim()).toBe("<i>w</i>");
    expect(head.querySelector(".chat-head-project").textContent.trim()).toBe("<u>p</u>");
    expect(head.querySelector("b, i, u")).toBeNull();
  });

  it("keeps the bar without a project link until the project's name is known", () => {
    const head = headOf({ layout: "single", hosted: true, project: null });
    expect(head.querySelector(".chat-head-bar")).not.toBeNull();
    expect(head.querySelector(".chat-head-crumbs, .chat-head-device")).toBeNull();
  });
});

describe("which header a mount wears", () => {
  it("follows the shell's layout and is compact wherever nothing says", () => {
    expect(chatHeaderLayout({ headerLayout: () => "single" })).toBe("single");
    expect(chatHeaderLayout({ headerLayout: () => "two-column" })).toBe("two-column");
    expect(chatHeaderLayout({})).toBe("two-column");
    expect(chatHeaderLayout(undefined)).toBe("two-column");
  });
});

describe("where a conversation works", () => {
  it("is the project's own name for the project's agents and the workspace for a workspace's", () => {
    expect(conversationScope({ kind: "project", projectName: "Build", projectId: "p1" }))
      .toEqual({ kind: "project", label: "Build", href: "#/project/p1" });
    expect(conversationScope({ kind: "workspace", projectId: "p1", workspaceId: "w1", workspaceName: "mint-agent", agentId: "a1" }))
      .toEqual({ kind: "workspace", label: "mint-agent", href: "#/project/p1/workspace/w1/changes?agent=a1" });
  });

  it("says nothing where there is no name to give", () => {
    expect(conversationScope({ kind: "workspace", workspaceName: "" })).toBeNull();
    expect(conversationScope({ kind: "project", projectName: "" })).toBeNull();
    expect(conversationScope({ kind: "task" })).toBeNull();
    expect(conversationScope({})).toBeNull();
  });
});

describe("what the rail knows, as what a head says", () => {
  const WORKSPACE = {
    layout: "single", hosted: true, kind: "workspace", deviceId: "d1", projectId: "p1", workspaceId: "w1",
    projectName: "Build", workspaceName: "mint-agent", agentId: "a1",
  };

  it("names the project in the bar and the workspace under the title, each a way to its page", () => {
    expect(chatHeadPlace(WORKSPACE)).toEqual({
      layout: "single",
      hosted: true,
      scope: { kind: "workspace", label: "mint-agent", href: "#/device/d1/project/p1/workspace/w1/changes?agent=a1" },
      project: { name: "Build", href: "#/device/d1/project/p1", deviceId: "d1", projectId: "p1" },
    });
  });

  const PROJECT = { ...WORKSPACE, kind: "project", workspaceId: null, workspaceName: "" };

  it.each(["single", "two-column"])("links the project just once in a hosted %s header", (layout) => {
    const place = chatHeadPlace({ ...PROJECT, layout });
    expect(place.project).toEqual({ name: "Build", href: "#/device/d1/project/p1", deviceId: "d1", projectId: "p1" });
    expect(place.scope).toBeNull();
    const head = headOf(place);
    expect(head.querySelectorAll("a")).toHaveLength(1);
    expect(head.querySelector(".chat-head-meta .rail-who-name").textContent).toBe("Reviewer");
    expect(head.querySelector(".chat-head-meta a")).toBeNull();
  });

  it("leaves just the agent icon below a name used as the title", () => {
    const head = headOf({ ...chatHeadPlace(PROJECT), heading: null });
    expect(head.querySelector(".chat-head-title").textContent).toBe("Reviewer");
    expect(head.querySelector(".chat-head-meta [data-harness-icon]")).not.toBeNull();
    expect(head.querySelector(".chat-head-meta").textContent.trim()).toBe("");
  });

  it("keeps the project link with the agent selected on a standalone rail", () => {
    const head = headOf(chatHeadPlace({ ...PROJECT, hosted: false }));
    expect(head.querySelector(".chat-head-bar")).toBeNull();
    expect(head.querySelector(".chat-head-scope").getAttribute("href")).toBe("#/device/d1/project/p1?agent=a1");
  });

  it("leaves out a name it has not learned yet", () => {
    expect(chatHeadPlace({ ...WORKSPACE, projectName: "" }).project).toBeNull();
  });

  it("names nothing for a kind with no page of its own", () => {
    expect(chatHeadPlace({ ...WORKSPACE, kind: "task" })).toEqual({ layout: "single", hosted: true, scope: null, project: null });
  });
});

describe("the header's stylesheet", () => {
  const ruleOf = (selector) => {
    const at = styles.indexOf(`\n${selector} {`);
    expect(at, selector).toBeGreaterThan(-1);
    return styles.slice(at, styles.indexOf("}", at));
  };

  it("gives the panel under each form the room its head takes", () => {
    expect(ruleOf('.rail-panel:has(> .rail-head[data-chat-header="compact"])')).toContain("--surface-head:");
    expect(ruleOf('.rail-panel:has(> .rail-head[data-hosted-chat-head])')).toContain("--surface-head:");
  });

  it("leaves the way back to the sheet a task's header shares", () => {
    expect(styles).not.toContain(".chat-head-back");
    expect(shared).toContain(":is(.chat-head-back, .task-chat-back, .task-chat-open) {");
    expect(sheet("taskChat")).not.toContain(".task-chat-back {");
  });

  it("reads its colours from the theme's names and never from the dim one", () => {
    for (const rules of [styles, shared]) {
      expect(rules).not.toContain("var(--dim)");
      expect(rules).not.toContain("accent-fill");
      expect(rules).not.toMatch(/#[0-9a-f]{3,8}\b/i);
      expect(rules).not.toMatch(/^:root\b/m);
    }
  });
});
