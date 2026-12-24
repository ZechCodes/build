// @vitest-environment jsdom
import { it, expect } from "vitest";
import { inboxRowHtml } from "../src/core/inbox.js";
import { paintOfflineRows } from "../src/core/inboxDevices.js";
import { deviceTags, projectBlockHtml } from "../src/core/inboxProjects.js";

it("paints cached offline marks while keeping the project and workspace controls enabled", () => {
  const deviceId = "dev-1";
  const project = { id: "p1", projectKey: "dev-1/p1", name: "Cached project", deviceId };
  const row = { kind: "workspace", key: "workspace:dev-1/ws-1", name: "Cached workspace", deviceId,
    ready: true, canFinish: true };
  const list = document.createElement("div");
  const paint = (status) => {
    const devices = [{ id: deviceId, name: "Desktop", status }];
    const offlineDeviceIds = new Set(devices.filter((device) => device.status === "offline").map((device) => device.id));
    const tag = deviceTags([project], devices, offlineDeviceIds).get(project.projectKey);
    list.innerHTML = projectBlockHtml({ ...project, ...tag, key: "project:dev-1/p1", entries: [row], recent: [] });
    list.querySelector(".inbox-project-rows").innerHTML = inboxRowHtml(row);
    paintOfflineRows(list, () => row, offlineDeviceIds);
    const actions = list.querySelectorAll("[data-project-chat], [data-project-hide], [data-project-create], [data-workspace-done]");
    return {
      projectMark: list.querySelector(".inbox-project-head > .inbox-away")?.textContent ?? "",
      workspaceMark: list.querySelector(".inbox-project-rows .inbox-away")?.textContent,
      enabledActions: [...actions].filter((action) => !action.matches(":disabled, [aria-disabled='true']"))
        .map((action) => action.outerHTML),
    };
  };

  const online = paint("online");
  const offline = paint("offline");
  expect(online).toMatchObject({ projectMark: "", workspaceMark: undefined });
  expect(offline).toMatchObject({ projectMark: "Offline", workspaceMark: "offline" });
  expect(online.enabledActions).toHaveLength(4);
  expect(offline.enabledActions).toEqual(online.enabledActions);
});
