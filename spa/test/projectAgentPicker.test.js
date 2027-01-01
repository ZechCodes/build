// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { mountProjectAgentPicker, projectAgentParams } from "../src/core/projectAgentPicker.js";

const catalog = {
  default_provider: "claude_adk",
  providers: [
    { id: "claude_adk", installed: true, models: [{ id: "sonnet", label: "Sonnet", supports_effort: false }] },
    { id: "codex", installed: true, models: [{ id: "sol", label: "Sol", supports_effort: true, efforts: ["low", "high"] }] },
    { id: "pi", installed: false, models: [{ id: "unavailable", label: "Unavailable" }] },
  ],
};

let host;
beforeEach(() => {
  document.body.innerHTML = '<div id="picker" data-project-agent-picker></div>';
  host = document.querySelector("#picker");
});

afterEach(() => { host.remove(); });

const trigger = () => host.querySelector("[aria-expanded]");
const harnesses = () => [...host.querySelectorAll("[data-agent-picker-provider]")];
const models = () => [...host.querySelectorAll("[data-agent-picker-model]")];
const labels = buttons => buttons.map(button => button.textContent.trim());

function key(key, target = document.activeElement) {
  return target.dispatchEvent(new KeyboardEvent("keydown", { key, cancelable: true, bubbles: true }));
}

it("uses the device's Project Builder settings and offers only the cached startable harnesses", () => {
  const defaultChoice = { provider: "codex", model: "sol", effort: "low" };
  const onChange = vi.fn();
  mountProjectAgentPicker(host, { catalog, defaultChoice, onChange });
  expect(trigger().textContent).toContain("Sol · low");
  expect(trigger().previousElementSibling.classList.contains("create-label")).toBe(true);
  expect(trigger().previousElementSibling.textContent).toBe("Project Builder");
  expect(host.querySelector(".project-agent-picker-popup").getAttribute("aria-label")).toBe("Project Builder choices");
  expect(trigger().querySelector('[data-harness-icon="codex"]')).not.toBeNull();
  trigger().click();
  expect(harnesses().map(button => button.getAttribute("aria-label"))).toEqual(["Default", "Claude Code", "Codex"]);
  expect(harnesses().every(button => button.title === button.getAttribute("aria-label"))).toBe(true);
  expect(labels(models())).toEqual(["Default", "Sol"]);
  const effort = host.querySelector("select");
  expect(effort.value).toBe("low");
  expect(onChange).not.toHaveBeenCalled();
  effort.value = "high";
  effort.dispatchEvent(new Event("change", { bubbles: true }));
  expect(onChange).toHaveBeenCalledExactlyOnceWith({ provider: "codex", model: "sol", effort: "high" });
  expect(trigger().textContent).toContain("Sol · high");
  expect(trigger().getAttribute("aria-expanded")).toBe("true");
});

it("moves within and between columns and commits a model with Enter", () => {
  const onChange = vi.fn();
  mountProjectAgentPicker(host, { catalog, defaultChoice: { provider: "claude_adk" }, onChange });
  trigger().click();
  expect(document.activeElement.getAttribute("aria-label")).toBe("Claude Code");
  expect(host.querySelector("select")).toBeNull();
  key("ArrowDown");
  expect(document.activeElement.getAttribute("aria-label")).toBe("Codex");
  expect(labels(models())).toEqual(["Default", "Sonnet"]);
  key("Enter");
  expect(labels(models())).toEqual(["Default", "Sol"]);
  expect(onChange).not.toHaveBeenCalled();
  key("ArrowRight");
  expect(document.activeElement.textContent.trim()).toBe("Default");
  key("ArrowLeft");
  expect(document.activeElement.getAttribute("aria-label")).toBe("Codex");
  key("ArrowRight"); key("ArrowDown"); key("Enter");
  expect(onChange).toHaveBeenCalledExactlyOnceWith({ provider: "codex", model: "sol", effort: "" });
  expect(trigger().getAttribute("aria-expanded")).toBe("true");
  expect(document.activeElement.textContent.trim()).toBe("Sol");
  expect(host.querySelector("select").value).toBe("");
  key("Escape");
  expect(trigger().getAttribute("aria-expanded")).toBe("false");
  expect(document.activeElement).toBe(trigger());
  expect(trigger().textContent).toContain("Sol");
});

it("closes immediately when the selected model has no effort levels", () => {
  const onChange = vi.fn();
  mountProjectAgentPicker(host, { catalog, defaultChoice: { provider: "claude_adk" }, onChange });
  trigger().click();
  models()[1].click();
  expect(trigger().getAttribute("aria-expanded")).toBe("false");
  expect(document.activeElement).toBe(trigger());
  expect(onChange).toHaveBeenCalledExactlyOnceWith({ provider: "claude_adk", model: "sonnet", effort: "" });
});

it("keeps a selected model when a touch outside or a second trigger press closes the picker", () => {
  const onChange = vi.fn();
  mountProjectAgentPicker(host, { catalog, defaultChoice: { provider: "codex" }, onChange });
  trigger().click();
  models()[1].click();
  const touch = new Event("pointerdown", { bubbles: true });
  Object.defineProperty(touch, "pointerType", { value: "touch" });
  document.body.dispatchEvent(touch);
  expect(trigger().getAttribute("aria-expanded")).toBe("false");
  expect(trigger().textContent).toContain("Sol");
  trigger().click();
  expect(models()[1].getAttribute("aria-pressed")).toBe("true");
  trigger().click();
  expect(trigger().getAttribute("aria-expanded")).toBe("false");
  expect(onChange).toHaveBeenCalledExactlyOnceWith({ provider: "codex", model: "sol", effort: "" });
});

it("handles Escape locally and preserves an open picker through a harmless rewire", () => {
  const options = { catalog, defaultChoice: { provider: "codex" } };
  mountProjectAgentPicker(host, options);
  trigger().click();
  const selected = document.activeElement;
  mountProjectAgentPicker(host, { ...options, catalog: structuredClone(catalog) });
  expect(document.activeElement).toBe(selected);
  expect(trigger().getAttribute("aria-expanded")).toBe("true");
  const parentShortcut = vi.fn();
  document.body.onkeydown = parentShortcut;
  expect(key("Escape")).toBe(false);
  expect(parentShortcut).not.toHaveBeenCalled();
  document.body.onkeydown = null;
  expect(trigger().getAttribute("aria-expanded")).toBe("false");
  expect(document.activeElement).toBe(trigger());
});

it("keeps the picker open during focus transfer between its columns", async () => {
  mountProjectAgentPicker(host, { catalog, defaultChoice: { provider: "codex" } });
  trigger().click();
  const provider = document.activeElement;
  const model = models()[1];
  const activeElement = vi.spyOn(document, "activeElement", "get").mockReturnValue(document.body);
  provider.dispatchEvent(new FocusEvent("focusout", { bubbles: true, relatedTarget: model }));
  await Promise.resolve();
  activeElement.mockRestore();
  model.focus();
  expect(trigger().getAttribute("aria-expanded")).toBe("true");
  expect(document.activeElement).toBe(model);
});

it("can use Default before settings arrive or when the chosen harness lists no models", () => {
  const onChange = vi.fn();
  mountProjectAgentPicker(host, { onChange });
  trigger().click();
  expect(labels(models())).toEqual(["Default"]);
  models()[0].click();
  expect(onChange).toHaveBeenCalledExactlyOnceWith({ provider: "", model: "", effort: "" });
  mountProjectAgentPicker(host, { deviceId: "another", catalog: { providers: [{ id: "pi", installed: true }] }, defaultChoice: { provider: "pi" } });
  expect(trigger().querySelector('[data-harness-icon="pi"]')).not.toBeNull();
  trigger().click();
  expect(labels(models())).toEqual(["Default"]);
  expect(host.querySelector("select")).toBeNull();
});

it("omits defaults and clamps options against the startable device catalog", () => {
  expect(projectAgentParams(null, { provider: "codex", model: "sol" })).toEqual({});
  expect(projectAgentParams(catalog)).toEqual({});
  expect(projectAgentParams(catalog, { provider: "pi", model: "unavailable" })).toEqual({});
  expect(projectAgentParams(catalog, { provider: "codex", model: "unavailable", effort: "high" })).toEqual({ provider: "codex" });
  expect(projectAgentParams(catalog, { provider: "claude_adk", model: "sonnet", effort: "high" })).toEqual({ provider: "claude_adk", model: "sonnet" });
  expect(projectAgentParams(catalog, { provider: "", model: "sol", effort: "high" }, { provider: "codex" })).toEqual({ model: "sol", effort: "high" });
});

it("names and selects the harness immediately in New project, resetting the model and effort", () => {
  const onChange = vi.fn();
  mountProjectAgentPicker(host, { catalog, defaultChoice: { provider: "codex", model: "sol", effort: "high" }, projectOnly: true, onChange });
  trigger().click();
  expect(labels(harnesses())).toEqual(["Claude Code", "Codex TUI"]);
  expect(harnesses()[1].getAttribute("aria-pressed")).toBe("true");
  expect(models()[1].getAttribute("aria-pressed")).toBe("true");
  harnesses()[0].click();
  expect(onChange).toHaveBeenCalledWith({provider:"claude_adk",model:"",effort:""});
  expect(trigger().textContent).toContain("Claude Code · Default");
  expect(harnesses()[0].getAttribute("aria-pressed")).toBe("true");
  expect(models()[0].getAttribute("aria-pressed")).toBe("true");
  expect(host.querySelector("select")).toBeNull();
});

it("shows the device's exact project harness even when its normal agent mode differs", () => {
  const defaultChoice={provider:"codex",model:"sol",effort:"low"};
  const both={...catalog, agent_modes:{codex:"headless"},providers:[...catalog.providers,
    {id:"codex_app_server",installed:true,models:[{id:"astra",label:"Astra"}]}]};
  mountProjectAgentPicker(host,{catalog:both,defaultChoice,projectOnly:true});
  trigger().click();
  expect(labels(harnesses())).toEqual(["Claude Code","Codex TUI","Codex"]);
  expect(labels(models())).toEqual(["Default","Sol"]);
  expect(document.activeElement.dataset.agentPickerProvider).toBe("codex");
});

it("keeps a missing project harness separate from the models of another one", () => {
  const defaultChoice = { provider: "pi", model: "sonnet", effort: "" };
  mountProjectAgentPicker(host, { catalog, defaultChoice, projectOnly: true });
  expect(trigger().textContent).toContain("sonnet");
  trigger().click();
  expect(models()).toHaveLength(0);
  expect(host.querySelector(".project-agent-picker-models").textContent).toMatch(/choose a harness/i);
  harnesses()[0].click();
  expect(labels(models())).toEqual(["Default", "Sonnet"]);
  expect(trigger().textContent).toContain("Claude Code · Default");
});
