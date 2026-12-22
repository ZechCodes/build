// @vitest-environment jsdom
import { describe, it, expect } from "vitest";
import { railWhoHtml } from "../src/core/agentRailRender.js";

describe("the conversation heading", () => {
  it("keeps the agent name in a large first line and current work below", () => {
    const host = document.createElement("div");
    host.innerHTML = railWhoHtml("Rail <helper>", { text: "Unify <prompt> delivery" });
    expect(host.querySelector(".rail-who-name").textContent).toBe("Rail <helper>");
    expect(host.querySelector(".rail-who-work").textContent).toBe("Unify <prompt> delivery");
    expect(host.querySelector(".rail-who-name").dataset.titleMotion).toBeUndefined();
  });

  it("has one line when the agent has no current work", () => {
    const host = document.createElement("div");
    host.innerHTML = railWhoHtml("Agent 2", null);
    expect(host.querySelector(".rail-who-name").textContent).toBe("Agent 2");
    expect(host.querySelector(".rail-who-work")).toBeNull();
  });

  it("shimmers Starting only on the work line", () => {
    const host = document.createElement("div");
    host.innerHTML = railWhoHtml("Project agent", { text: "Starting", starting: true });
    expect(host.querySelector(".rail-who-work").classList.contains("rail-who-starting")).toBe(true);
    expect(host.querySelector(".rail-who-name").classList.contains("rail-who-starting")).toBe(false);
  });
});
