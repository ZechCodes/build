// @vitest-environment jsdom
// The one provider/model/effort panel both the compose box's advanced flow and
// the toolbar's create menu ask their question with.

import { describe, it, expect } from "vitest";
import {
  NO_AGENT_CHOICE,
  agentChoiceParams,
  agentChoicePanelHtml,
  chosenProviderId,
  modelMenuOptions,
  modelMenuSelection,
  modelMenuTitle,
  readAgentChoice,
  reconcileAgentChoice,
} from "../src/core/agentChoice.js";
import { creatableCatalog } from "../src/core/providerCatalog.js";

const catalog = {
  default_provider: "claude",
  providers: [
    {
      id: "claude",
      label: "Claude Code",
      models: [
        { id: "opus", label: "Opus", supports_effort: true, efforts: ["low", "high"] },
        { id: "haiku", label: "Haiku", supports_effort: false },
      ],
      efforts: ["low", "high"],
    },
    { id: "codex_app_server", label: "Codex", models: [], efforts: [] },
    { id: "codex", label: "Codex TUI", models: [{ id: "gpt", label: "GPT", supports_effort: true }], efforts: ["medium"] },
  ],
};

catalog.providers[1].models = catalog.providers[2].models;
catalog.providers[1].efforts = catalog.providers[2].efforts;
catalog.providers.push({ ...catalog.providers[0], id: "claude_adk" });

/** What the bridge serves: four harnesses, under an account whose
 *  default is the plain Claude Code one. */
const fourHarnesses = {
  default_provider: "claude_adk",
  providers: [
    { id: "claude_adk", label: "Claude Code", models: [], efforts: [] },
    { id: "claude", label: "Claude Code", models: [], efforts: [] },
    { id: "codex_app_server", label: "Codex", models: [], efforts: [] },
    { id: "codex", label: "Codex TUI", models: [], efforts: [] },
  ],
};

const piAccountCatalog = {
  default_provider: "pi",
  providers: [
    { id: "pi", label: "Pi", installed: true, models: [], efforts: ["off", "minimal", "low", "medium", "high", "xhigh", "max"], cli_name: "pi", cli_version: null },
    { id: "claude_adk", label: "Claude Code", models: [], efforts: [] },
    { id: "claude", label: "Claude Code TUI", models: [], efforts: [] },
    { id: "codex", label: "Codex", models: [], efforts: [] },
  ],
};

const mount = (html) => {
  const host = document.createElement("div");
  host.innerHTML = html;
  return host;
};

describe("which provider a choice is on", () => {
  it("takes the one it named, then the catalog's default, then whatever there is", () => {
    expect(chosenProviderId(catalog, { provider: "codex" })).toBe("codex_app_server");
    expect(chosenProviderId(catalog, NO_AGENT_CHOICE)).toBe("claude_adk");
    expect(chosenProviderId({ providers: [{ id: "codex" }] }, { provider: "gone" })).toBe("codex_app_server");
    expect(chosenProviderId({ providers: [] }, NO_AGENT_CHOICE)).toBe("");
  });

  it("resolves old provider IDs against the native offer", () => {
    const offered = creatableCatalog(fourHarnesses);
    expect(chosenProviderId(offered, { provider: "codex" })).toBe("codex_app_server");
    expect(chosenProviderId(offered, { provider: "claude" })).toBe("claude_adk");
  });
});

describe("the panel", () => {
  it("starts shut — picking a harness is the rare act", () => {
    const host = mount(agentChoicePanelHtml(catalog, NO_AGENT_CHOICE));
    expect(host.querySelector("[data-agent-choice-toggle]").getAttribute("aria-expanded")).toBe("false");
    expect(host.querySelector(".agent-choice-fields").hidden).toBe(true);
  });

  it("offers the catalog's agents, the chosen agent's models, and its efforts", () => {
    const host = mount(agentChoicePanelHtml(catalog, { provider: "codex", model: "gpt", effort: "medium" }, { open: true }));
    expect([...host.querySelectorAll("#agent-choice-provider option")].map((o) => o.value)).toEqual(["claude_adk", "codex_app_server"]);
    expect(host.querySelector("#agent-choice-provider").value).toBe("codex_app_server");
    expect([...host.querySelectorAll("#agent-choice-model option")].map((o) => o.value)).toEqual(["", "gpt"]);
    expect(host.querySelector("#agent-choice-effort").value).toBe("medium");
  });

  it("disables effort for a model that has none", () => {
    const host = mount(agentChoicePanelHtml(catalog, { provider: "claude", model: "haiku", effort: "" }, { open: true }));
    expect(host.querySelector("#agent-choice-effort").disabled).toBe(true);
  });

  it("offers the two agents, out of the four harnesses the bridge serves", () => {
    const host = mount(agentChoicePanelHtml(fourHarnesses, NO_AGENT_CHOICE, { open: true }));

    const options = [...host.querySelectorAll("#agent-choice-provider option")];
    expect(options.map((option) => option.value)).toEqual(["claude_adk", "codex_app_server"]);
    expect(options.map((option) => option.textContent)).toEqual(["Claude Code", "Codex"]);
  });

  // A preference stored when the other carrier was on offer. It is a record,
  // and the offer is where it clamps: the panel paints the Claude Code entry
  // rather than painting nothing selected.
  it("paints a stored preference for the other claude carrier as Claude Code", () => {
    const host = mount(agentChoicePanelHtml(fourHarnesses, { provider: "claude", model: "", effort: "" }, { open: true }));

    expect(host.querySelector("#agent-choice-provider").value).toBe("claude_adk");
  });

  it("keeps two panels apart by their own prefix", () => {
    const host = mount(agentChoicePanelHtml(catalog, NO_AGENT_CHOICE, { prefix: "tb-choice", open: true }));
    expect(host.querySelector("#tb-choice-provider")).toBeTruthy();
    expect(readAgentChoice(host, "tb-choice").provider).toBe("claude_adk");
  });
});

describe("the choice as params", () => {
  it("always sends the displayed agent while omitting empty model and effort", () => {
    expect(agentChoiceParams(catalog, NO_AGENT_CHOICE)).toEqual({ provider: "claude_adk" });
    expect(agentChoiceParams(catalog, { provider: "claude", model: "opus", effort: "high" })).toEqual({
      provider: "claude_adk",
      model: "opus",
      effort: "high",
    });
  });

  it("drops an effort the chosen model does not support", () => {
    expect(agentChoiceParams(catalog, { provider: "claude", model: "haiku", effort: "high" })).toEqual({
      provider: "claude_adk",
      model: "haiku",
    });
  });

  // What the select painted is what the send carries. A stale token cannot ride
  // out on the wire under a control that showed the reader a different name.
  it("sends the agent the panel painted, not the stale token behind it", () => {
    expect(agentChoiceParams(fourHarnesses, { provider: "claude", model: "", effort: "" })).toEqual({
      provider: "claude_adk",
    });
    expect(agentChoiceParams(fourHarnesses, NO_AGENT_CHOICE)).toEqual({ provider: "claude_adk" });
  });

  it("resolves saved Pi to the native harness only when the device offers it", () => {
    const choice = { provider: "pi", model: "local/test", effort: "low" };
    const old = mount(agentChoicePanelHtml(piAccountCatalog, choice, { open: true }));
    const saved = old.querySelector("#agent-choice-provider option:checked");
    expect(saved.value).toBe("pi_rpc");
    expect(saved.disabled).toBe(true);
    expect(old.textContent).toMatch(/Pi.*unavailable/);
    expect(() => agentChoiceParams(piAccountCatalog, choice)).toThrow(/Pi.*unavailable/);
    const native = { id: "pi_rpc", installed: true, dynamic: {}, models: [{ id: choice.model, supports_effort: true }] };
    const updated = { ...piAccountCatalog, providers: [...piAccountCatalog.providers, native] };
    expect(agentChoiceParams(updated, choice)).toEqual({ ...choice, provider: "pi_rpc" });
    expect(agentChoiceParams(updated, NO_AGENT_CHOICE)).toEqual({ provider: "pi_rpc" });
  });

  it("keeps custom model choices for other harnesses whose catalog is empty", () => {
    const choice = { provider: "claude_adk", model: "company-custom-model", effort: "" };
    const host = mount(agentChoicePanelHtml(fourHarnesses, choice, { open: true }));
    expect(host.querySelector("#agent-choice-model").disabled).toBe(false);
    expect(host.querySelector("#agent-choice-model").value).toBe("company-custom-model");
    expect(agentChoiceParams(fourHarnesses, choice)).toEqual({ provider: "claude_adk", model: "company-custom-model" });
  });

});

describe("reconciling a changed choice", () => {
  it("drops the model with its provider, and the effort with its model", () => {
    expect(reconcileAgentChoice({ provider: "codex", model: "opus", effort: "high" }, { providerChanged: true })).toEqual({
      provider: "codex",
      model: "",
      effort: "",
    });
    expect(reconcileAgentChoice({ provider: "claude", model: "haiku", effort: "high" }, { modelChanged: true })).toEqual({
      provider: "claude",
      model: "haiku",
      effort: "",
    });
  });
});

// The composer's own control: one menu, on the left of the row, saying what the
// next turn will run on. It asks nothing about the harness — an agent is locked
// to the one it was created on — so the only questions left are the model and
// how hard it should think.
describe("the composer's model menu", () => {
  const options = (choice, providerId = "claude") => modelMenuOptions(catalog, providerId, choice);
  const ids = (choice, providerId) => options(choice, providerId).map((option) => option.id);
  const chosen = (choice, providerId) =>
    options(choice, providerId).filter((option) => option.selected).map((option) => option.id);

  it("offers the harness's own models, the harness default first", () => {
    expect(ids(NO_AGENT_CHOICE)).toContain("model:");
    expect(ids(NO_AGENT_CHOICE).slice(0, 3)).toEqual(["model:", "model:opus", "model:haiku"]);
    expect(options(NO_AGENT_CHOICE)[1].label).toBe("Opus");
    // The agent's OWN catalog: a codex agent is never offered a claude model.
    expect(ids(NO_AGENT_CHOICE, "codex")).toContain("model:gpt");
    expect(ids(NO_AGENT_CHOICE, "codex")).not.toContain("model:opus");
  });

  it("never offers a harness — the agent is locked to the one it was made on", () => {
    expect(ids({ provider: "claude", model: "opus", effort: "" }).some((id) => id.startsWith("provider"))).toBe(false);
  });

  it("marks what is in use now, on both questions", () => {
    expect(chosen(NO_AGENT_CHOICE)).toEqual(["model:", "effort:"]);
    expect(chosen({ provider: "claude", model: "opus", effort: "high" })).toEqual(["model:opus", "effort:high"]);
  });

  it("offers the chosen model's own reasoning levels", () => {
    expect(ids({ provider: "claude", model: "opus", effort: "" })).toEqual([
      "model:", "model:opus", "model:haiku", "effort:", "effort:low", "effort:high",
    ]);
  });

  it("drops the effort question for a model that does not answer it", () => {
    expect(ids({ provider: "claude", model: "haiku", effort: "" })).toEqual(["model:", "model:opus", "model:haiku"]);
  });

  it("says in words that the pending model waits for the next start", () => {
    expect(modelMenuTitle(catalog, "claude", NO_AGENT_CHOICE, "")).toBe("Model and reasoning effort");
    expect(modelMenuTitle(catalog, "claude", { model: "opus", effort: "" }, "opus")).toBe("Model and reasoning effort");
    expect(modelMenuTitle(catalog, "claude", { model: "haiku", effort: "" }, "opus")).toBe(
      "Running Opus. Haiku at the next start.",
    );
  });

  it("says in words that the next start takes the harness default, once the pick is cleared", () => {
    expect(modelMenuTitle(catalog, "claude", NO_AGENT_CHOICE, "opus")).toBe(
      "Running Opus. Select the model for the next start.",
    );
  });

  it("names one model, not two of the same, for ids the catalog does not carry", () => {
    expect(modelMenuTitle(catalog, "claude", { model: "claude-fable-5-1", effort: "" }, "claude-fable-5-1")).toBe(
      "Model and reasoning effort",
    );
  });

  it("turns a press into the next choice, keeping the harness out of it", () => {
    const current = { provider: "claude", model: "opus", effort: "high" };
    expect(modelMenuSelection("effort:low", current)).toEqual({ provider: "claude", model: "opus", effort: "low" });
    expect(modelMenuSelection("effort:", current)).toEqual({ provider: "claude", model: "opus", effort: "" });
    // A model change drops the effort that hung off the model before it.
    expect(modelMenuSelection("model:haiku", current)).toEqual({ provider: "claude", model: "haiku", effort: "" });
    expect(modelMenuSelection("model:", current)).toEqual({ provider: "claude", model: "", effort: "" });
  });
});

it("shows why Codex is unavailable instead of offering the terminal carrier", () => {
  const host = mount(agentChoicePanelHtml(piAccountCatalog, { provider: "codex" }, { open: true }));
  const option = host.querySelector('option[value="codex_app_server"]');
  expect(option?.disabled).toBe(true);
  const reason = "Codex is unavailable on this device.";
  expect(option.textContent).toBe(reason);
  expect(() => agentChoiceParams(piAccountCatalog, { provider: "codex" })).toThrow(reason);
});

it.each([["0.152.0", true], ["0.153.0-beta.1", true], ["0.153.0", false], [null, false]])(
  "checks the bridge's Codex app server minimum when the CLI reports %s", (cli_version, disabled) => {
    const old = { providers: [{ id: "codex_app_server", installed: true, cli_version }] };
    const choice = { provider: "codex" };
    const host = mount(agentChoicePanelHtml(old, choice, { open: true }));
    const option = host.querySelector("#agent-choice-provider option:checked");
    expect(option.disabled).toBe(disabled);
    if (disabled) {
      const reason = "Codex is unavailable. Update it to 0.153.0 or newer.";
      expect(option.textContent).toBe(reason);
      expect(() => agentChoiceParams(old, choice)).toThrow(reason);
    } else expect(agentChoiceParams(old, choice)).toEqual({ provider: "codex_app_server" });
  },
);
