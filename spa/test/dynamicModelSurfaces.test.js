/** @vitest-environment jsdom */
import { beforeEach, expect, it, vi } from "vitest";
import { agentChoicePanelHtml, agentChoiceParams, readAgentChoice } from "../src/core/agentChoice.js";
import { agentRolesPanelHtml, mountAgentRoles } from "../src/core/agentRolesPanel.js";
import { harnessDefaultsFor, loadHarnessDefaults } from "../src/core/agentDefaults.js";
import { harnessDefaultsPanelHtml, mountHarnessDefaults } from "../src/core/harnessDefaults.js";
import { wipeCache, writeCached } from "../src/core/localCache.js";
import { mountProjectAgentPicker, projectAgentParams } from "../src/core/projectAgentPicker.js";
import { mountProjectAgentSetting, projectAgentPanelHtml } from "../src/core/projectAgentSetting.js";
import { normalizeModelCatalog } from "../src/core/providerCatalog.js";
import { deviceModelsAddress } from "../src/core/settingsRecords.js";
import { assigneeOptions } from "../src/core/trackerAssignee.js";
import { draftAssignParams } from "../src/core/trackerAssigneeControl.js";
import { creationWritesSupported } from "../src/core/writeOperationProgress.js";
import { absentModel, dynamicModelReply, exactModel } from "./dynamicModelFixture.js";

const deviceId = "dynamic-fixture";
const reply = () => ({ ...dynamicModelReply(), dynamic_catalog_supported: true });
const catalog = () => normalizeModelCatalog(reply(), deviceId);
const selection = { provider: "opencode", model: exactModel, effort: "big" };

function choose(control, value) {
  control.value = value;
  control.dispatchEvent(new Event("change", { bubbles: true }));
}

beforeEach(async () => {
  await wipeCache();
  localStorage.clear();
  document.body.replaceChildren();
});

it("keeps exact model and effort in the shared creation and dispatch choice", () => {
  const offered = catalog();
  const choice = { ...selection, model: absentModel, effort: "" };
  document.body.innerHTML = agentChoicePanelHtml(offered, choice, { open: true });
  expect(document.querySelector("[data-model-issue]").textContent).toContain("could not be confirmed");
  expect([...document.querySelector("#agent-choice-provider").options].map(({ text }) => text))
    .toEqual(["Claude Code", "Codex", "Pi TUI", "OpenCode", "Pi"]);
  expect(agentChoiceParams(offered, readAgentChoice(document.body))).toEqual({ provider: "opencode", model: absentModel });
  const options = assigneeOptions([]);
  const draft = { optionId: "new_workspace", choice: selection };
  expect(draftAssignParams(options, draft, offered, { taskId: "task-1" }).assignee).toMatchObject(selection);

  const legacy = normalizeModelCatalog(dynamicModelReply(), deviceId);
  document.body.innerHTML = agentChoicePanelHtml(legacy, choice, { open: true });
  const saved = document.querySelector("#agent-choice-provider").selectedOptions[0];
  expect(saved.disabled).toBe(true);
  expect(saved.value).toBe("opencode");
  expect(agentChoiceParams(legacy, readAgentChoice(document.body))).toEqual({ provider: "opencode", model: absentModel });
  expect(agentChoiceParams({ ...legacy, default_provider: "opencode" }, {})).toEqual({ provider: "opencode" });
});

it("uses a dynamic model's levels in browser defaults and the project creation picker", () => {
  document.body.innerHTML = harnessDefaultsPanelHtml();
  mountHarnessDefaults(document.body, { catalog: catalog() });
  choose(document.querySelector("#defmodel-opencode"), exactModel);
  const effort = document.querySelector("#defeffort-opencode");
  expect([...effort.options].map(({ value }) => value)).toEqual(["", "tiny", "big"]);
  choose(effort, "big");
  expect(harnessDefaultsFor(loadHarnessDefaults(), "opencode")).toEqual({ model: exactModel, effort: "big" });
  expect(harnessDefaultsFor(loadHarnessDefaults(), "pi")).toEqual({ model: "", effort: "" });

  document.body.innerHTML = "<div id=picker></div>";
  const onChange = vi.fn();
  mountProjectAgentPicker(document.querySelector("#picker"), { catalog: catalog(), defaultChoice: selection, onChange });
  document.querySelector(".project-agent-picker-trigger").click();
  choose(document.querySelector("dynamic-model-picker select"), exactModel);
  expect(onChange).toHaveBeenLastCalledWith(selection);
  expect(projectAgentParams(catalog(), { ...selection, model: absentModel }, selection)).toMatchObject({ model: absentModel });
  expect(projectAgentParams(catalog(), { ...selection, provider: "" }, selection)).toEqual(selection);
  expect(creationWritesSupported({ capabilities: ["environments", "project_only_creation"] },
    "environment.create_project", { project_agent: selection })).toBe(false);
  expect(creationWritesSupported({ capabilities: ["environments", "project_only_creation", "models.dynamicCatalog"] },
    "environment.create_project", { project_agent: selection })).toBe(true);
});

it("writes the project default and role rows with the exact dynamic ID", async () => {
  await writeCached(deviceModelsAddress(deviceId), reply());
  document.body.innerHTML = projectAgentPanelHtml() + agentRolesPanelHtml();
  let held = { default_harness: "opencode", project_agent: { provider: "opencode", model: absentModel }, role_models: [] };
  const callRpc = vi.fn(async (method, patch) => {
    if (method === "settings.set") held = { ...held, ...patch };
    return held;
  });
  const loadCatalog = async () => catalog();
  await mountProjectAgentSetting(document.body, { callRpc, deviceId, loadCatalog });
  await mountAgentRoles(document.body, { callRpc, deviceId, loadCatalog });

  const model = document.querySelector("#projectagentmodel-dynamic");
  expect(model.value).toBe(absentModel);
  choose(model, exactModel);
  await vi.waitFor(() => expect(callRpc).toHaveBeenCalledWith("settings.set", {
    project_agent: { provider: "opencode", model: exactModel, effort: null },
  }));

  choose(document.querySelector("[data-aroles-harness] select"), "opencode");
  choose(document.querySelector("#aroles-model"), exactModel);
  document.querySelector("[data-aroles-add] button[type=submit]").click();
  await vi.waitFor(() => expect(callRpc).toHaveBeenCalledWith("settings.set", {
    role_models: [{ provider: "opencode", model: exactModel, roles: [], capability: "scoped" }],
  }));
});
