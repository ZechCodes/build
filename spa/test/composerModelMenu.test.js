// @vitest-environment jsdom
// Where the model settings sit on the composer. What they offer and how a
// choice is applied is composerSettings.test.js.

import { expect, it, vi } from "vitest";
import { composerHtml, mountComposerModelMenu } from "../src/core/composer.js";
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

it("puts the runtime's room and then the model on the row's left, opposite the send", () => {
  const bar = html({ modelMenu: true }).split('class="composer-bar"')[1];
  const places = ["composer-runtime-room", 'id="timodel"', "composer-actions", 'id="ts"'].map((part) => bar.indexOf(part));
  expect(places.every((place) => place >= 0)).toBe(true);
  expect(places).toEqual([...places].sort((left, right) => left - right));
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
