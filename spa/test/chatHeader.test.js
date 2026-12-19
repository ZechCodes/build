// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { chatHeadPlace, chatHeaderHtml, chatHeaderLayout, conversationScope, OPEN_IN_PROJECT } from "../src/core/chatHeader.js";

// The rules alone: a comment may name a token to say why it is not used.
const styles = readFileSync(resolve(process.cwd(), "src/styles/chat.css"), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");

const CONVERSATION = {
  name: "Reviewer",
  heading: { text: "Care reconciliation rules", starting: false },
  provider: "claude_adk",
  scope: { kind: "project", label: "Project scope" },
  crumbs: ["Zimmerman Web"],
  openHref: "#/project/p1",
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
    expect(meta.querySelector('.chat-head-scope[data-scope="project"]').textContent.trim()).toBe("Project scope");
    expect(meta.querySelector(".chat-head-scope svg")).not.toBeNull();
    expect(head.querySelector(".rail-who").title).toBe("Care reconciliation rules");
  });

  it("leaves out the way back and the breadcrumb the list beside it already gives", () => {
    expect(head.querySelector("[data-chat-back]")).toBeNull();
    expect(head.querySelector(".chat-head-crumbs")).toBeNull();
    expect(head.querySelector("[data-layout-menu]")).toBeNull();
    expect(head.textContent).not.toContain("Zimmerman Web");
  });

  it("ends on an icon-only way to the conversation's page, named for a tooltip and a screen reader", () => {
    const open = head.querySelector("a[data-chat-open-project]");
    expect(open.getAttribute("href")).toBe("#/project/p1");
    expect(open.title).toBe(OPEN_IN_PROJECT);
    expect(open.getAttribute("aria-label")).toBe("Open in project");
    expect(open.textContent.trim()).toBe("");
    expect(open.querySelector("svg")).not.toBeNull();
    expect(head.lastElementChild).toBe(open);
  });

  it("keeps the conversation's own controls and wears no status badge", () => {
    expect(head.querySelector(".rail-tui")).not.toBeNull();
    expect(head.querySelector(".badge, .status-badge, [data-status]")).toBeNull();
    expect(head.textContent).not.toContain("Needs you");
  });
});

describe("the conversation's header on a panel of its own", () => {
  const head = headOf({ layout: "single", hosted: true, crumbs: ["Build", "mint-agent"] });

  it("leads with the way back to the list and where the conversation lives", () => {
    expect(head.dataset.chatHeader).toBe("single");
    const bar = head.querySelector(".chat-head-bar");
    const back = bar.querySelector("button[data-chat-back]");
    expect(back.getAttribute("aria-label")).toBe("Back to Inbox");
    expect(back.textContent.trim()).toBe("");
    expect(back.querySelector("svg")).not.toBeNull();
    const crumbs = [...bar.querySelectorAll(".chat-head-crumbs .chat-head-crumb")].map((crumb) => crumb.textContent);
    expect(crumbs).toEqual(["Build", "mint-agent"]);
    expect(bar.querySelector(".chat-head-crumbs").getAttribute("aria-label")).toBe("Conversation");
  });

  it("puts the layout menu and the way to the page at the bar's far end", () => {
    const bar = head.querySelector(".chat-head-bar");
    const layout = bar.querySelector("button[data-layout-menu]");
    expect(layout.getAttribute("aria-haspopup")).toBe("menu");
    expect(layout.getAttribute("aria-expanded")).toBe("false");
    expect(layout.title).toBe("Inbox layout");
    expect(bar.querySelector("[data-layout-menu]").previousElementSibling.matches("a[data-chat-open-project]")).toBe(true);
    expect(head.querySelectorAll("[data-chat-open-project]")).toHaveLength(1);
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
    expect(head.querySelector(".chat-head-scope").textContent.trim()).toBe("Project scope");
  });

  it("shimmers a title the agent has not written yet", () => {
    const head = headOf({ heading: { text: "Starting…", starting: true } });
    expect(head.querySelector(".rail-who-work").classList.contains("rail-who-starting")).toBe(true);
    expect(head.querySelector(".rail-who-name").classList.contains("rail-who-starting")).toBe(false);
  });

  it("is one plain row for a head that is nobody's conversation", () => {
    const head = headOf({ name: "Agents", heading: null, identity: false, scope: null, openHref: "", layout: "single" });
    expect(head.dataset.chatHeader).toBe("plain");
    expect(head.querySelector(".rail-who-name").textContent).toBe("Agents");
    expect(head.querySelector(".chat-head-meta, .chat-head-bar, .rail-harness-icon, [data-chat-open-project]")).toBeNull();
  });

  it("offers no way to a page it was not given, and writes what it is given as text", () => {
    const head = headOf({ layout: "two-column", openHref: "", name: "<b>x</b>", scope: { kind: "workspace", label: "<i>w</i>" } });
    expect(head.querySelector("[data-chat-open-project]")).toBeNull();
    expect(head.querySelector(".rail-who-name").textContent).toBe("<b>x</b>");
    expect(head.querySelector('.chat-head-scope[data-scope="workspace"]').textContent.trim()).toBe("<i>w</i>");
    expect(head.querySelector("b, i")).toBeNull();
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
  it("is the project for the project's agents and the workspace for a workspace's", () => {
    expect(conversationScope({ kind: "project" })).toEqual({ kind: "project", label: "Project scope" });
    expect(conversationScope({ kind: "workspace", workspaceName: "mint-agent" })).toEqual({ kind: "workspace", label: "mint-agent" });
  });

  it("says nothing where there is no name to give", () => {
    expect(conversationScope({ kind: "workspace", workspaceName: "" })).toBeNull();
    expect(conversationScope({ kind: "task" })).toBeNull();
    expect(conversationScope({})).toBeNull();
  });
});

describe("what the rail knows, as what a head says", () => {
  const WORKSPACE = {
    layout: "single", hosted: true, kind: "workspace", deviceId: "d1", projectId: "p1", workspaceId: "w1",
    projectName: "Build", workspaceName: "mint-agent", agentId: "a1",
  };

  it("names the project, then the workspace, and opens the workspace's page on this agent", () => {
    expect(chatHeadPlace(WORKSPACE)).toEqual({
      layout: "single",
      hosted: true,
      scope: { kind: "workspace", label: "mint-agent" },
      crumbs: ["Build", "mint-agent"],
      openHref: "#/device/d1/project/p1/workspace/w1/changes?agent=a1",
    });
  });

  it("names only the project for the project's own agents", () => {
    const place = chatHeadPlace({ ...WORKSPACE, kind: "project", workspaceId: null, workspaceName: "" });
    expect(place.crumbs).toEqual(["Build"]);
    expect(place.scope).toEqual({ kind: "project", label: "Project scope" });
    expect(place.openHref).toBe("#/device/d1/project/p1?agent=a1");
  });

  it("leaves out a name it has not learned yet", () => {
    expect(chatHeadPlace({ ...WORKSPACE, projectName: "" }).crumbs).toEqual(["mint-agent"]);
  });

  it("offers no page to a conversation already standing on it, nor to a kind with no page of its own", () => {
    expect(chatHeadPlace({ ...WORKSPACE, hosted: false }).openHref).toBe("");
    expect(chatHeadPlace({ ...WORKSPACE, kind: "task" })).toEqual({ layout: "single", hosted: true, scope: null, crumbs: [], openHref: "" });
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

  it("draws the way to the page in the accent and never in the fill", () => {
    expect(ruleOf(".chat-head-icon")).toContain("color:var(--accent)");
    expect(styles).not.toContain("accent-fill");
  });

  it("reads its colours from the theme's names and never from the dim one", () => {
    expect(styles).not.toContain("var(--dim)");
    expect(styles).not.toMatch(/#[0-9a-f]{3,8}\b/i);
    expect(styles).not.toMatch(/^:root\b/m);
  });
});
