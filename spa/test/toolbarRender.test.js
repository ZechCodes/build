// @vitest-environment jsdom
import { expect, it } from "vitest";
import * as renderer from "../src/core/toolbarRender.js";
import { hashFromRoute } from "../src/core/router.js";

const project = { name: "project", deviceId: "device", projectId: "project", tab: "tasks" };
const workspace = { ...project, name: "workspace", workspaceId: "workspace", tab: "changes" };
const show = (route, extra) => ({ kind: route.name, project: "Build", label: "navigation refresh", route, ...extra });
const parse = (html) => {
  const host = document.createElement("div");
  host.innerHTML = html;
  return host;
};

it("retains separate local and global selectors, and names Jump's platform shortcut", () => {
  const host = parse(renderer.toolbarHtml(show(project, { platform: "MacIntel" })));
  const current = host.querySelector('[data-project-return][aria-current="page"]');
  const scoped = host.querySelector('[data-select="workspace"]');
  const jump = host.querySelector('[data-select="project"]');
  expect(current.getAttribute("href")).toBe(hashFromRoute(project));
  expect(current.querySelector('[aria-hidden="true"][data-kind="project"]')).toBeTruthy();
  expect(scoped.querySelector(".tb-name").textContent).toBe("Workspaces");
  expect(jump.getAttribute("aria-label")).toBe("Jump");
  expect(jump.getAttribute("aria-keyshortcuts")).toBe("Meta+K");
  expect(jump.querySelector("kbd").textContent).toBe("⌘K");
  expect(jump.querySelector('[aria-hidden="true"] svg')).toBeTruthy();
  expect(host.querySelector(".toolbar").lastElementChild).toBe(jump);
  expect(host.querySelector(".tb-right > #tb-verb")).toBeTruthy();
  expect(host.querySelector('[data-select="workspace-actions"]')).toBeNull();
});

it("puts a stable actions button after the lock and keeps a direct device-qualified return link", () => {
  const host = parse(renderer.toolbarHtml(show(workspace, { platform: "Linux x86_64", workspaceLock: { locked: true } })));
  const current = host.querySelector("[data-project-return]");
  const scoped = host.querySelector('[data-select="workspace"]');
  const actions = host.querySelector('[data-select="workspace-actions"]');
  expect(current.getAttribute("href")).toBe(hashFromRoute({ ...project, tab: undefined }));
  expect(current.getAttribute("aria-label")).toBe("Open project workspace Build");
  expect(scoped.getAttribute("aria-current")).toBe("page");
  expect(scoped.getAttribute("aria-label")).toContain("navigation refresh");
  expect(actions.previousElementSibling.matches("[data-workspace-lock]")).toBe(true);
  expect(actions.getAttribute("aria-label")).toBe("Workspace actions");
  expect(host.querySelector('[data-select="project"] kbd').textContent).toBe("Ctrl+K");
  expect(host.querySelector("#tb-verb")).toBeNull();
  expect(parse(renderer.toolbarHtml(show(workspace))).querySelector('[data-select="workspace-actions"]')).toBeTruthy();
});

it.each([
  [{ ...workspace, tab: "tasks", taskId: "task", agent: "agent", view: "board" }, { ...workspace, tab: "tasks", agent: "agent", view: "board" }],
  [{ ...project, name: "trackerTask", taskId: "task" }, project],
])("leaves the task title to the heading and links back to the Tasks collection", (route, parent) => {
  const shown = show(route, { task: { number: 241, title: "Improve navigation" } });
  const bar = parse(renderer.toolbarHtml(shown));
  expect(bar.querySelector("[data-tasks-parent]")).toBeNull();
  expect(bar.textContent).not.toContain("#241");
  const ancestry = parse(renderer.toolbarTaskAncestryHtml(shown));
  const tasks = ancestry.querySelector("[data-tasks-parent]");
  expect(tasks.getAttribute("href")).toBe(hashFromRoute(parent));
  expect(tasks.textContent).toBe("Tasks");
  expect(ancestry.textContent).not.toContain("#241");
  expect(ancestry.textContent).not.toContain("Improve navigation");
});

it("does not render Tasks ancestry on other views and keeps a legacy branch leaf intact", () => {
  const route = { ...project, name: "branch", tab: "files", branch: "build/foo/bar" };
  const shown = show(route, { label: route.branch });
  expect(renderer.toolbarTaskAncestryHtml(shown)).toBe("");
  expect(parse(renderer.toolbarHtml(shown)).querySelector('.tb-leaf[aria-current="page"]').textContent).toBe(route.branch);
});

it("patches environment identity in place while retaining full accessible names and focus", () => {
  const shown = show(workspace);
  const host = parse(renderer.toolbarHtml(shown));
  document.body.append(host);
  const link = host.querySelector("[data-project-return]");
  const badge = link.querySelector(".identity-kind");
  const jump = host.querySelector('[data-select="project"]');
  jump.focus();
  const environmentIdentity = { key: "device/env", environmentName: "Main environment", projectName: "Build", showEnvironment: true };
  renderer.patchToolbarProjectIdentity(host, { ...shown, environmentIdentity });
  expect(link.getAttribute("aria-label")).toBe("Open project workspace Main environment › Build");
  expect(link.querySelector(".identity-kind")).toBe(badge);
  expect(link.querySelector(".tb-environment").textContent).toBe("Main environment");
  expect(document.activeElement).toBe(jump);
  renderer.patchToolbarProjectIdentity(host, shown);
  expect(link.querySelector(".tb-environment")).toBeNull();
  expect(link.querySelector(".identity-kind")).toBe(badge);
  expect(document.activeElement).toBe(jump);
  host.remove();
});
