// @vitest-environment jsdom
import { expect, test } from "vitest";
import { deviceChipHtml, projectWithDeviceHtml } from "../src/core/deviceChip.js";
import { projectDeviceName, projectNameText, projectText } from "../src/core/projectDevice.js";

const goblin = { id: "d1", name: "Goblin", status: "online" };
const mini = { id: "d2", name: "Mac mini", status: "offline" };
const build = { id: "p1", name: "Build", deviceId: "d1" };

test("one device, or a list not cached yet, shows nothing", () => {
  expect(projectDeviceName(build, [goblin])).toBe("");
  expect(projectDeviceName(build, [])).toBe("");
  expect(projectDeviceName(build, undefined)).toBe("");
});

test("with two devices every project names its own, clash or not, offline or not", () => {
  const devices = [goblin, mini];
  expect(projectDeviceName(build, devices)).toBe("Goblin");
  expect(projectDeviceName({ id: "p2", name: "ZWW", deviceId: "d2" }, devices)).toBe("Mac mini");
  expect(projectDeviceName({ id: "p1", name: "Build", deviceId: "d2" }, devices)).toBe("Mac mini");
});

test("a rename shows, and an unnamed device falls back to its id, and an unlisted one says nothing", () => {
  expect(projectDeviceName(build, [{ ...goblin, name: "Ogre" }, mini])).toBe("Ogre");
  expect(projectDeviceName(build, [{ ...goblin, name: "  " }, mini])).toBe("d1");
  expect(projectDeviceName({ ...build, deviceId: "gone" }, [goblin, mini])).toBe("");
  expect(projectDeviceName({ id: "p", deviceId: "" }, [goblin, mini])).toBe("");
  expect(projectDeviceName(null, [goblin, mini])).toBe("");
});

test("text-only places say Name · Device by the same rule", () => {
  expect(projectText(build, [goblin, mini])).toBe("Build · Goblin");
  expect(projectText(build, [goblin])).toBe("Build");
  expect(projectNameText("Build", "")).toBe("Build");
});

test("the chip follows the name, escaped, and is read once", () => {
  const host = document.createElement("div");
  host.innerHTML = projectWithDeviceHtml("Build", "<b>x</b>");
  expect(host.querySelector("b")).toBeNull();
  expect(host.querySelector(".chat-head-device").textContent).toBe("<b>x</b>");
  expect(host.textContent).toBe("Build <b>x</b>");
  expect(projectWithDeviceHtml("Build", "")).toBe("Build");
  expect(deviceChipHtml("Goblin", { spoken: false })).toContain('aria-hidden="true"');
  expect(deviceChipHtml("Goblin")).not.toContain("aria-hidden");
});
