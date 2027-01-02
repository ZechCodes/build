// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import { identityBadgeHtml, projectBadgeAt, projectBadgeIdentity, rowIdentityBadgeHtml } from "../src/core/environmentIdentity.js";
import { deviceKey } from "../src/core/deviceKey.js";

const badge = (name, device = "laptop", environment = "env-1", kind = "project") => {
  const host = document.createElement("div");
  host.innerHTML = identityBadgeHtml({ key: deviceKey(device, environment), name }, kind);
  return host.firstElementChild;
};

describe("identityBadgeHtml", () => {
  it("keeps decorative glyph letters out of adjacent labels' DOM text", () => {
    for (const kind of ["environment", "project", "workspace"]) {
      const host = document.createElement("button");
      host.innerHTML = identityBadgeHtml({ key:"laptop/env-1", name:"Alpha" }, kind) + "Alpha";
      expect(host.firstElementChild.getAttribute("aria-hidden")).toBe("true");
      expect(host.firstElementChild.textContent).toBe("");
      expect(host.textContent).toBe("Alpha");
    }
  });

  it("keeps the same device/environment hue after module reload and name changes", async () => {
    const first = badge("Alpha");
    vi.resetModules();
    const reloaded = await import("../src/core/environmentIdentity.js");
    expect(reloaded.identityBadgeHtml({ key: "laptop/env-1", name: "Alpha" }, "project")).toBe(first.outerHTML);
    expect(badge("Renamed").dataset.hue).toBe(first.dataset.hue);
    expect(Number(first.dataset.hue)).toBeGreaterThanOrEqual(1);
    expect(Number(first.dataset.hue)).toBeLessThanOrEqual(12);
    expect(first.getAttribute("style")).toBe(`--identity-hue:var(--badge-${first.dataset.hue})`);
  });

  it("gives siblings the same hue and their own glyph", () => {
    const siblings = [badge("Alpha"), badge("Beta"), badge("Sources", "laptop", "env-1", "environment"), badge("Checkout", "laptop", "env-1", "workspace")];
    expect(new Set(siblings.map(row => row.dataset.hue)).size).toBe(1);
    expect(siblings.map(row => row.querySelector("[data-glyph]").dataset.glyph)).toEqual(["AL", "BE", "SO", "CH"]);
    for (const keys of [Array.from({ length: 24 }, (_, i) => badge("Alpha", `device-${i}`)), Array.from({ length: 24 }, (_, i) => badge("Alpha", "laptop", `env-${i}`))]) {
      expect(new Set(keys.map(row => row.dataset.hue)).size).toBeGreaterThan(1);
    }
  });

  it("uses a legacy project id when no environment exists", () => {
    expect(rowIdentityBadgeHtml({ deviceId: "laptop", project_id: "proj-1", name: "Legacy" }, "project"))
      .toBe(identityBadgeHtml({ key: "laptop/proj-1", name: "Legacy", deviceId: "laptop", projectId: "proj-1" }));
  });

  it.each([["alpha beta", "AL"], [" a ", "A"], ["123", "?"], ["🛠", "?"], ["", "?"], ["123 café", "CA"], ["文档", "文档"], ["ßa", "ßA"], ["ß", "ß"]])("selects two source letters before uppercasing each without expansion: %j", (name, expected) => {
    expect(badge(name).querySelector("[data-glyph]").dataset.glyph).toBe(expected);
  });

  it("escapes untrusted names and attributes inside the existing hidden 16px SVG slot", () => {
    const row = badge('<img src=x onerror="alert(1)">', '"/><script>', 'env', '\" onload=\"alert(1)');
    expect(row.tagName.toLowerCase()).toBe("svg");
    expect(row.classList.contains("identity-badge")).toBe(true);
    expect(row.getAttribute("width")).toBe("16");
    expect(row.getAttribute("height")).toBe("16");
    expect(row.getAttribute("aria-hidden")).toBe("true");
    expect(row.getAttribute("focusable")).toBe("false");
    expect(row.querySelector("img,script")).toBeNull();
    expect(row.hasAttribute("onload")).toBe(false);
    expect(row.dataset.kind).toBe('\" onload=\"alert(1)');
  });
});

describe("the badge a project wears everywhere", () => {
  const project = { deviceId: "laptop", id: "proj-1", projectKey: "laptop/proj-1", environment_id: "env-1", name: "Build" };

  it("takes its colour from the environment and its letters from the project", () => {
    expect(projectBadgeIdentity(project)).toEqual({ key: "laptop/env-1", name: "Build", deviceId: "laptop", projectId: "proj-1" });
    expect(identityBadgeHtml(projectBadgeIdentity(project))).toBe(rowIdentityBadgeHtml(project, "project"));
  });

  it("uses the project's id where it has no environment", () => {
    expect(projectBadgeIdentity({ ...project, environment_id: undefined }).key).toBe("laptop/proj-1");
  });

  it("is unknown until the project's name is cached", () => {
    for (const unknown of [undefined, null, { ...project, name: "" }]) expect(projectBadgeIdentity(unknown)).toBeNull();
  });

  it("tells projects of one name on two devices apart", () => {
    const other = { ...project, deviceId: "desktop", projectKey: "desktop/proj-1" };
    const feed = { projects: [project, other] };
    expect(projectBadgeAt(feed, "desktop/proj-1")).toEqual({ key: "desktop/env-1", name: "Build", deviceId: "desktop", projectId: "proj-1" });
    expect(projectBadgeAt(feed, "gone/proj-1")).toBeNull();
    expect(projectBadgeAt(null, "laptop/proj-1")).toBeNull();
  });
});
