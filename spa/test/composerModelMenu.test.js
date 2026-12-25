// @vitest-environment jsdom
// Where the model settings sit on the composer. What they offer and how a
// choice is applied is composerSettings.test.js.

import { expect, it, vi } from "vitest";
import { composerHtml, focusFieldFromRuntime, mountComposerModelMenu } from "../src/core/composer.js";
import { mountComposerExpansion } from "../src/core/composerExpansion.js";
import { applySettings, settingsButton } from "./composerSettingsControl.js";

const IDS = { input: "ti", send: "ts", hint: "th" };
const CATALOG = {
  default_provider: "claude_adk",
  providers: [{
    id: "claude_adk", label: "Claude Code", efforts: ["low", "high"],
    models: [{ id: "claude-opus-5", label: "Claude Opus 5", supports_effort: true }],
  }],
};
const html = (over = {}) => composerHtml({ inputId: IDS.input, sendId: IDS.send, hintId: IDS.hint, placeholder: "…", ...over });

it("puts the runtime's room on the row's left and the model first among the controls on its right", () => {
  const bar = html({ modelMenu: true, attachable: true, voice: true }).split('class="composer-bar"')[1];
  const places = ["composer-runtime-room", "composer-actions", 'id="timodel"', 'id="tiattach"', 'id="timic"', 'id="ts"'].map((part) => bar.indexOf(part));
  expect(places.every((place) => place >= 0)).toBe(true);
  expect(places).toEqual([...places].sort((left, right) => left - right));
});

it("focuses the field when the room the runtime reads out over is pressed", () => {
  document.body.innerHTML = html({ modelMenu: true });
  const input = document.querySelector("#ti");
  const room = document.querySelector(".composer-runtime-room");
  input.value = "a draft";
  input.setSelectionRange(3, 3);
  focusFieldFromRuntime(document.body, input);

  const press = new MouseEvent("mousedown", { bubbles: true, cancelable: true });
  room.dispatchEvent(press);
  room.click();
  expect(press.defaultPrevented).toBe(true);
  expect(document.activeElement).toBe(input);
  expect(input.selectionStart).toBe(3);
  expect(room.hasAttribute("tabindex")).toBe(false);
});

it("is absent from a composer that does not ask for it", () => {
  document.body.innerHTML = html();
  expect(document.querySelector(".composer-model")).toBeNull();
  expect(mountComposerModelMenu(document.body, { ids: IDS, onChoose: vi.fn() })).toBeNull();
});

it("keeps the composer open while the settings are, and reports what was applied", () => {
  document.body.innerHTML = `<div id="host">${html({ modelMenu: true })}</div>`;
  const host = document.querySelector("#host");
  const input = host.querySelector("#ti");
  const expansion = mountComposerExpansion(host, { box: host.querySelector(".composer"), input });
  const onChoose = vi.fn();
  mountComposerModelMenu(host, { ids: IDS, onChoose }).set(CATALOG, "claude_adk", { provider: "claude_adk", model: "", effort: "" });

  input.focus();
  settingsButton(host).click();
  expect(document.activeElement).not.toBe(input);
  expect(expansion.isExpanded()).toBe(true);
  settingsButton(host).click();

  applySettings(host, { model: "claude-opus-5", effort: "high" });
  expect(onChoose).toHaveBeenCalledExactlyOnceWith({ provider: "claude_adk", model: "claude-opus-5", effort: "high" });
  expansion.dispose();
});
