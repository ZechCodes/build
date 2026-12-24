// @vitest-environment jsdom
// #482: every surface that names a project follows it with its device under one
// rule. Each surface is asked the same five questions.
import { describe, expect, it } from "vitest";
import { deviceTagHtml, deviceTags } from "../src/core/inboxProjects.js";
import { projectChoices } from "../src/core/inboxCreateModel.js";
import { navigationCatalog } from "../src/core/navigationModel.js";
import { globalSearchSources } from "../src/core/globalSearchSources.js";
import { searchResults } from "../src/core/globalSearchModel.js";
import { inboxRowHtml, inboxRowPresentation } from "../src/core/inboxRowView.js";
import { projectDeviceName } from "../src/core/projectDevice.js";

const goblin = { id: "d1", name: "Goblin", status: "online" };
const mini = { id: "d2", name: "Mac mini", status: "offline" };
const project = (deviceId, id, name) => ({ deviceId, id, name, projectKey: `${deviceId}/${id}`, entity_id: `e-${deviceId}-${id}` });
const chipsIn = (html) => {
  const host = document.createElement("div");
  host.innerHTML = html;
  expect(host.querySelector("script")).toBeNull();
  return [...host.querySelectorAll(".chat-head-device:not([hidden])")].map((chip) => chip.textContent);
};

const SURFACES = {
  "inbox project tag": (projects, devices) => {
    const tags = deviceTags(projects, devices);
    return projects.map((item) => chipsIn(deviceTagHtml(tags.get(item.projectKey)))[0] ?? "");
  },
  "inbox conversation row": (projects, devices) => projects.map((item) => chipsIn(inboxRowHtml(inboxRowPresentation(
    { key: "k", kind: "chat", name: "Agent", project: item.name, deviceName: projectDeviceName(item, devices), unreadCount: 0 },
    { group: "idle", showProject: true, now: 0 },
  )))[0] ?? ""),
  "new task and new agent options": (projects, devices) => {
    const labels = new Map(projectChoices(projects, devices).map((choice) => [choice.key, choice.label]));
    return projects.map((item) => labels.get(item.projectKey).slice(item.name.length).replace(/^ · /, ""));
  },
  "global search": (projects, devices) => {
    const feed = { projects, workspaces: [], items: [], runs: [] };
    const sources = globalSearchSources({ feed, catalog: navigationCatalog(feed, { devices }), taskLists: [], options: { devices } });
    const { rows } = searchResults(sources, { query: "", tab: "projects" }).sections[0];
    return projects.map((item) => rows.find((row) => row.target.deviceId === item.deviceId && row.name === item.name).device);
  },
};

describe.each(Object.entries(SURFACES))("the device after a project's name: %s", (_name, shown) => {
  const different = [project("d1", "p1", "Build"), project("d2", "p2", "ZWW")];
  const same = [project("d1", "p1", "Build"), project("d2", "p1", "Build")];

  it("says nothing with one device", () => {
    expect(shown([different[0], project("d1", "p3", "Site")], [goblin])).toEqual(["", ""]);
  });
  it("says each project's device with two, names differing, one of them offline", () => {
    expect(shown(different, [goblin, mini])).toEqual(["Goblin", "Mac mini"]);
  });
  it("says each project's device with two, names the same", () => {
    expect(shown(same, [goblin, mini])).toEqual(["Goblin", "Mac mini"]);
  });
  it("follows a rename, and a device going", () => {
    expect(shown(different, [{ ...goblin, name: "Ogre" }, mini])).toEqual(["Ogre", "Mac mini"]);
    expect(shown([different[0]], [goblin])).toEqual([""]);
  });
  it("takes a device name as text", () => {
    const name = "<script>x</script>";
    expect(shown(different, [{ ...goblin, name }, mini])[0]).toBe(name);
  });
});
