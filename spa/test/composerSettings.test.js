// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";
import { mountComposerSettings } from "../src/core/composerSettings.js";
import { EMPTY_CATALOG, UNASKED_CATALOG } from "../src/core/modelCatalog.js";
import { chosen, offered, pickOption, pressSettings, settingsButton, settingsPopover } from "./composerSettingsControl.js";

const CATALOG = {
  default_provider: "claude_adk",
  providers: [{
    id: "claude_adk", label: "Claude Code", efforts: ["low", "high"],
    models: [
      { id: "claude-opus-5", label: "Claude Opus 5", supports_effort: true },
      { id: "claude-haiku-4-5", label: "Claude Haiku 4.5", supports_effort: false },
    ],
  }],
};
let slot, onChoose, release, settings;
beforeEach(() => {
  document.body.innerHTML = '<div id="slot"></div>';
  slot = document.querySelector("#slot");
  onChoose = vi.fn();
  release = vi.fn();
  settings = mountComposerSettings(slot, { onChoose, hold: () => release });
  settings.set(CATALOG, "claude_adk", { provider: "claude_adk", model: "claude-opus-5", effort: "low" }, "claude-opus-5", "low");
});
const button = () => settingsButton(slot);

describe("the composer's model settings", () => {
  it("shows only the model's family, and says the version to a reader", () => {
    expect(button().textContent.trim()).toBe("Opus");
    expect(button().getAttribute("aria-label")).toContain("Opus 5");
  });

  it("applies a model and a reasoning level together", () => {
    button().click();
    pickOption("effort", "high");
    expect(onChoose).not.toHaveBeenCalled();
    pressSettings("apply");
    expect(onChoose).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ model: "claude-opus-5", effort: "high" }));
    expect(settingsPopover()).toBeNull();
    expect(release).toHaveBeenCalledOnce();
  });

  it("asks no reasoning level of a model that takes none", () => {
    button().click();
    pickOption("model", "claude-haiku-4-5");
    expect(offered("effort")).toEqual([]);
    pressSettings("apply");
    expect(onChoose).toHaveBeenCalledWith(expect.objectContaining({ model: "claude-haiku-4-5", effort: "" }));
  });

  it("changes nothing on Cancel, and starts from the standing choice next time", () => {
    button().click();
    pickOption("model", "claude-haiku-4-5");
    pressSettings("cancel");
    expect(onChoose).not.toHaveBeenCalled();
    button().click();
    expect(chosen("model")).toBe("claude-opus-5");
  });

  it("keeps an unapplied choice when the catalog refreshes under it", () => {
    button().click();
    pickOption("model", "claude-haiku-4-5");
    settings.set(structuredClone(CATALOG), "claude_adk", { provider: "claude_adk", model: "claude-opus-5", effort: "low" }, "claude-opus-5", "low");
    expect(chosen("model")).toBe("claude-haiku-4-5");
  });

  it("leaves the focus on Apply when the catalog refreshes under it", () => {
    button().click();
    settingsPopover().querySelector('[data-settings="apply"]').focus();
    settings.set(structuredClone(CATALOG), "claude_adk", { provider: "claude_adk", model: "claude-opus-5", effort: "low" }, "claude-opus-5", "low");
    expect(document.activeElement.dataset.settings).toBe("apply");
  });

  it("says the models have not loaded, and shows them once they have", () => {
    settings.set({ default_provider: "", providers: [] }, "claude_adk", { provider: "claude_adk", model: "", effort: "" }, "claude-opus-5", "");
    button().click();
    expect(settingsPopover().textContent).toContain("models haven’t loaded yet");
    settings.set(CATALOG, "claude_adk", { provider: "claude_adk", model: "", effort: "" }, "claude-opus-5", "");
    expect(offered("model")).toEqual(["claude-opus-5", "claude-haiku-4-5"]);
    expect(settingsPopover().textContent).not.toContain("haven’t loaded");
  });

  it("closes when the conversation behind it moves to another harness", () => {
    button().click();
    settings.set(CATALOG, "codex", { provider: "codex", model: "", effort: "" });
    expect(settingsPopover()).toBeNull();
  });

  it("closes on a second press of its button", () => {
    button().click();
    button().click();
    expect(settingsPopover()).toBeNull();
  });

  it("offers the harness the agent is on, and no other", () => {
    button().click();
    expect(offered("model")).toEqual(["claude-opus-5", "claude-haiku-4-5"]);
    expect(offered("effort")).toEqual(["low", "high"]);
  });
});

describe("the model the agent is running on", () => {
  const running = (choice, activeModel, activeEffort = "") =>
    settings.set(CATALOG, "claude_adk", { provider: "claude_adk", model: "", effort: "", ...choice }, activeModel, activeEffort);

  it("stands on the button and in the popover when nothing was chosen", () => {
    running({}, "claude-opus-5", "high");
    expect(button().textContent.trim()).toBe("Opus");
    button().click();
    expect(chosen("model")).toBe("claude-opus-5");
    expect(chosen("effort")).toBe("high");
  });

  it("gives way on the button to the next start's model, which the title explains", () => {
    running({ model: "claude-haiku-4-5" }, "claude-opus-5");
    expect(button().textContent.trim()).toBe("Haiku");
    expect(button().title).toBe("Running Claude Opus 5. Claude Haiku 4.5 at the next start.");
  });

  it("does not pass its reasoning level off as the next model's", () => {
    running({ model: "claude-opus-5" }, "claude-haiku-4-5", "high");
    button().click();
    expect(chosen("effort")).toBeNull();
  });

  it("repaints the button when it moves", () => {
    running({}, "claude-opus-5");
    running({}, "claude-haiku-4-5");
    expect(button().textContent.trim()).toBe("Haiku");
  });
});

describe("the update note (#205)", () => {
  const OLD_CLI = {
    ...CATALOG,
    providers: [{
      ...CATALOG.providers[0], cli_name: "Claude Code", cli_version: "2.1.280",
      unavailable: [{ id: "claude-sonnet-5-5", label: "Claude Sonnet 5.5", requires_cli: "2.1.284" }],
    }],
  };
  const note = () => settingsPopover().querySelector(".model-update-note");

  it("names the models this machine's CLI is too old for, and never offers them", () => {
    settings.set(OLD_CLI, "claude_adk", { provider: "claude_adk", model: "", effort: "" });
    button().click();
    expect(note().textContent).toBe("Update Claude Code to 2.1.284+ for Claude Sonnet 5.5.");
    expect(offered("model")).toEqual(["claude-opus-5", "claude-haiku-4-5"]);
  });

  it("is absent when the CLI runs every model", () => {
    button().click();
    expect(note()).toBeNull();
  });
});

describe("a catalog refreshed while the settings are open (#220)", () => {
  const listing = (...ids) => ({
    ...CATALOG,
    providers: [{ ...CATALOG.providers[0], models: ids.map((id) => ({ id, label: id, supports_effort: true })) }],
  });
  const refresh = (catalog, model = "a", activeModel = "a") =>
    settings.set(catalog, "claude_adk", { provider: "claude_adk", model, effort: "low" }, activeModel, "low");
  const row = (value) => settingsPopover().querySelector(`input[value="${value}"]`)?.closest(".composer-option");
  const badges = () => [...settingsPopover().querySelectorAll(".composer-option-new")]
    .map((badge) => badge.closest(".composer-option").querySelector("input").value);

  it("tells its owner it opened, once the held models are listed", () => {
    const seen = [];
    settings = mountComposerSettings(slot, { onChoose, onOpen: () => seen.push(offered("model")) });
    refresh(listing("a", "b"));
    button().click();
    expect(seen).toEqual([["a", "b"]]);
  });

  it("keeps the rows that stay, in the new order, and the focus on one of them", () => {
    refresh(listing("a", "b", "c"));
    button().click();
    const [a, b] = [row("a"), row("b")];
    b.querySelector("input").focus();
    refresh(listing("x", "b", "a"));
    expect(offered("model")).toEqual(["x", "b", "a"]);
    expect([row("a"), row("b")]).toEqual([a, b]);
    expect(row("a")).toBe(a);
    expect(document.activeElement).toBe(b.querySelector("input"));
  });

  it("moves the focus to the choice when its row goes", () => {
    refresh(listing("a", "b"));
    button().click();
    row("b").querySelector("input").focus();
    refresh(listing("a"));
    expect(document.activeElement).toBe(row("a").querySelector("input"));
  });

  it("keeps a chosen model its catalog dropped, where it stood, and applies it", () => {
    refresh(listing("a", "b", "c"), "b");
    button().click();
    refresh(listing("a", "c", "d"), "b");
    expect(offered("model")).toEqual(["a", "b", "c", "d"]);
    expect(chosen("model")).toBe("b");
    pressSettings("apply");
    expect(onChoose).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ model: "b", effort: "low" }));
  });

  it("keeps an unapplied choice its catalog dropped", () => {
    refresh(listing("a", "b"));
    button().click();
    pickOption("model", "b");
    refresh(listing("a", "c"));
    expect(offered("model")).toEqual(["a", "b", "c"]);
    expect(chosen("model")).toBe("b");
  });

  it("keeps the chosen model, its focus and Apply when the last model on offer goes", () => {
    refresh(listing("b"), "b", "b");
    button().click();
    const b = row("b");
    b.querySelector("input").focus();
    refresh(listing(), "b", "b");
    expect(offered("model")).toEqual(["b"]);
    expect(chosen("model")).toBe("b");
    expect(row("b")).toBe(b);
    expect(document.activeElement).toBe(b.querySelector("input"));
    expect(settingsPopover().textContent).not.toContain("haven’t loaded");
    pressSettings("apply");
    expect(onChoose).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ model: "b", effort: "low" }));
  });

  it("keeps the saved and the unapplied choice when every model goes", () => {
    refresh(listing("a", "b", "c"));
    button().click();
    pickOption("model", "b");
    refresh(listing());
    expect(offered("model")).toEqual(["a", "b"]);
    expect(chosen("model")).toBe("b");
    pressSettings("apply");
    expect(onChoose).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ model: "b" }));
  });

  it.each([["unasked", UNASKED_CATALOG], ["unanswered", EMPTY_CATALOG], ["absent", null]])(
    "says the models have not loaded over an %s catalog, whatever is chosen", (_, catalog) => {
      refresh(catalog, "b", "b");
      button().click();
      expect(offered("model")).toEqual([]);
      expect(settingsPopover().textContent).toContain("models haven’t loaded yet");
    });

  it("lets go of a model that was only running", () => {
    refresh(listing("a", "b"), "", "b");
    button().click();
    refresh(listing("a"), "", "b");
    expect(offered("model")).toEqual(["a"]);
  });

  it("puts a badge beside a model from the last seven days, until it expires", () => {
    const catalog = listing("a", "b", "c");
    const week = 7 * 24 * 60 * 60 * 1000;
    catalog.providers[0].models[1].first_seen_at = Date.now() - 1000;
    catalog.providers[0].models[2].first_seen_at = Date.now() - week;
    refresh(catalog);
    button().click();
    expect(badges()).toEqual(["b"]);
    expect(row("b").textContent).toContain("New");
    button().click();
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + week });
    try {
      button().click();
      expect(badges()).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("opens over a list that names a model twice", () => {
    refresh(listing("a", "b", "a"));
    button().click();
    expect(offered("model")).toEqual(["a", "b"]);
  });
});
