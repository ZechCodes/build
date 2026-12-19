// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { IDBFactory, IDBKeyRange } from "fake-indexeddb";

globalThis.indexedDB = new IDBFactory();
globalThis.IDBKeyRange = IDBKeyRange;

const { panelHeadHtml } = await import("../src/core/agentRail.js");

describe("agent conversation headers", () => {
  for (const mode of ["chat", "tui"]) {
    it.each([
      { provider: "claude_adk", model: "claude-opus-5", label: "Opus" },
      { provider: "codex_app_server", active_model: "gpt-6-astra", label: "Astra" },
      { provider: "pi", model: "claude-sonnet-4-6", label: "Sonnet" },
    ])(`keeps identity and controls without a model label in ${mode}: $provider`, (agent) => {
      const host = document.createElement("div");
      host.innerHTML = panelHeadHtml("Build", mode, {
        agent,
        provider: agent.provider,
        heading: { text: "Bridge roll and #564" },
        watch: { watching: true, watchers: 1, pending: false },
      });

      expect(host.querySelector(".rail-who-name").textContent).toBe("Build");
      expect(host.querySelector(".rail-who-work").textContent).toBe("Bridge roll and #564");
      expect(host.querySelector(".rail-harness-icon")).not.toBeNull();
      expect(host.querySelector(".rail-watch")).not.toBeNull();
      expect(host.querySelector(".pinbtn")).not.toBeNull();
      expect(host.querySelector(".agent-model-badge")).toBeNull();
      expect(host.textContent).not.toContain(agent.label);
    });
  }
});

describe("the head a conversation is given", () => {
  const paint = (given) => {
    const host = document.createElement("div");
    host.innerHTML = panelHeadHtml("Agent 1", "chat", { provider: "claude_adk", heading: { text: "Refine agent chat" }, ...given });
    return host.querySelector(".rail-head");
  };

  it("is the compact head, titled by the topic with the agent named beneath, wherever nothing says otherwise", () => {
    const head = paint();
    expect(head.dataset.chatHeader).toBe("compact");
    expect(head.querySelector(".chat-head-title").textContent).toBe("Refine agent chat");
    expect(head.querySelector(".chat-head-meta .rail-who-name").textContent).toBe("Agent 1");
    expect(head.querySelector("[data-chat-back]")).toBeNull();
    expect(head.querySelector("[data-chat-open-project]")).toBeNull();
  });

  it("keeps every control it had, in the order it had them", () => {
    const head = paint({ removable: true, watch: { watching: true, watchers: 1, pending: false } });
    const order = [...head.querySelectorAll(".rail-tui, .rail-remove, .rail-watch, .pinbtn")]
      .map((control) => control.className.split(" ").find((name) => /^(rail-tui|rail-remove|rail-watch|pinbtn)$/.test(name)));
    expect(order).toEqual(["rail-tui", "rail-remove", "rail-watch", "pinbtn"]);
  });

  it("says where the conversation is and opens its page, from the place the rail hands it", () => {
    const head = paint({
      place: { layout: "single", hosted: true, scope: { kind: "workspace", label: "mint-agent" }, crumbs: ["Build", "mint-agent"], openHref: "#/project/p1/workspace/w1/changes?agent=a1" },
    });
    expect(head.dataset.chatHeader).toBe("single");
    expect(head.querySelector("[data-chat-back]")).not.toBeNull();
    expect([...head.querySelectorAll(".chat-head-crumb")].map((crumb) => crumb.textContent)).toEqual(["Build", "mint-agent"]);
    expect(head.querySelector(".chat-head-scope").textContent.trim()).toBe("mint-agent");
    expect(head.querySelector("a[data-chat-open-project]").getAttribute("href")).toBe("#/project/p1/workspace/w1/changes?agent=a1");
  });

  it("leaves a list's head the one row it was", () => {
    const host = document.createElement("div");
    host.innerHTML = panelHeadHtml("Agents", "chat", { hasTerminal: false, showHarnessIcon: false });
    const head = host.querySelector(".rail-head");
    expect(head.dataset.chatHeader).toBe("plain");
    expect(head.querySelector(".rail-who-name").textContent).toBe("Agents");
    expect(head.querySelector(".rail-harness-icon")).toBeNull();
  });
});
