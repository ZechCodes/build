// "Harness default": Build sets no threshold and each harness compacts as its
// own configuration says. Distinct from inheritance, offered only to a bridge
// that announces `compaction.harnessDefault`.
import { describe, expect, it, vi } from "vitest";

import {
  compactionLimitOfOptionId,
  compactionMenuGroup,
  compactionMenuOptions,
  createCompactionChoice,
} from "../src/core/conversationCompaction.js";
import { compactionTokenLabel, inheritedCompactionLabel } from "../src/core/compactionPresentation.js";
import { compactionWriteError } from "../src/core/bridgeApi/v1/compactionParams.js";
import { contextGauge } from "../src/core/contextGauge.js";

const SUPPORTED = { harnessDefault: true };
const labels = (agent, support) => compactionMenuOptions(agent, support).map((option) => option.label);
const marked = (agent, support) => compactionMenuOptions(agent, support).filter((option) => option.selected).map((option) => option.id);

describe("the harness default row", () => {
  it("sits beside inheritance, distinct from it, on a bridge that announces it", () => {
    const agent = { max_context_tokens: null, compaction: { inherited: { tokens: 300000, source: { kind: "project", id: "p" } } } };
    expect(labels(agent, SUPPORTED)).toEqual([
      "Use inherited setting — 300k tokens from project", "Harness default", "150k", "200k", "300k",
    ]);
    expect(marked(agent, SUPPORTED)).toEqual(["compact:default"]);
  });

  it("is selected when the conversation chose it, even under a numeric parent", () => {
    const agent = { max_context_tokens: "harness_default", compaction: { inherited: { tokens: 150000, source: { kind: "device" } } } };
    expect(marked(agent, SUPPORTED)).toEqual(["compact:harness"]);
    expect(compactionMenuGroup(agent, SUPPORTED).options[1]).toMatchObject({ id: "compact:harness", selected: true });
  });

  it("is not offered to an older bridge, and a stored choice stays visible read-only", () => {
    expect(labels({ max_context_tokens: null })).toEqual(["Use inherited setting", "150k", "200k", "300k"]);
    const options = compactionMenuOptions({ max_context_tokens: "harness_default" });
    expect(options.find((option) => option.selected)).toEqual({
      id: "compact:observed", label: "Harness default", selected: true, disabled: true,
    });
  });

  it("reads back as the harness default wire word, and inheritance stays null", () => {
    expect(compactionLimitOfOptionId("compact:harness")).toEqual({ maxContextTokens: "harness_default" });
    expect(compactionLimitOfOptionId("compact:default")).toEqual({ maxContextTokens: null });
  });

  it("is written through conversation.settings", async () => {
    const call = vi.fn(async () => ({ agent_id: "a", max_context_tokens: "harness_default", compact_at_tokens: null }));
    const write = vi.fn(async () => {});
    const choice = createCompactionChoice({ call, capture: async () => ({}), write });
    const accepted = await choice.choose({ entityId: "ws", agent: { id: "a", max_context_tokens: 200000 }, maxContextTokens: "harness_default" });
    expect(accepted).toBe(true);
    expect(call).toHaveBeenCalledWith("conversation.settings", { entity_id: "ws", agent_id: "a", max_context_tokens: "harness_default" });
    const rewrite = write.mock.calls[0][2];
    expect(rewrite({ id: "a", max_context_tokens: 200000, compact_at_tokens: 200000 }))
      .toMatchObject({ max_context_tokens: "harness_default", compact_at_tokens: null });
  });

  it("refuses any other word locally", async () => {
    const call = vi.fn();
    const choice = createCompactionChoice({ call, capture: async () => ({}), write: async () => {} });
    expect(await choice.choose({ entityId: "ws", agent: { id: "a" }, maxContextTokens: "never" })).toBe(false);
    expect(call).not.toHaveBeenCalled();
  });
});

describe("the harness default label", () => {
  it("never invents a token count", () => {
    expect(compactionTokenLabel({ tokens: null, harness_default: true })).toBe("Harness default");
    expect(compactionTokenLabel("harness_default")).toBe("Harness default");
  });

  it("names where an inherited harness default comes from, and nothing for the built-in", () => {
    expect(inheritedCompactionLabel({ tokens: null, harness_default: true, source: { kind: "workspace", id: "w" } }))
      .toBe("Use inherited setting — Harness default from workspace");
    expect(inheritedCompactionLabel({ tokens: null, harness_default: true, source: { kind: "default" } }))
      .toBe("Use inherited setting — Harness default");
  });

  it("describes a session started under it without a trigger", () => {
    const description = compactionMenuGroup({ compaction: {
      active: { tokens: null, harness_default: true, translated_trigger: null }, enforcement: "native", reason: "harness_default",
    } }, SUPPORTED).description;
    expect(description).toContain("Applied at last start: Harness default.");
  });
});

describe("writing the harness default", () => {
  it("is refused locally until the bridge announces it", () => {
    for (const params of [{ max_context_tokens: "harness_default" }, { compaction_thresholds: { claude: "harness_default" } }]) {
      expect(compactionWriteError("conversation.settings", params, true, false)).toEqual({
        code: "unknown_method", message: "Update the bridge to choose the harness default.",
      });
      expect(compactionWriteError("conversation.settings", params, true, true)).toBeNull();
    }
  });

  it("never travels in the legacy device scalar, which only holds a number", () => {
    expect(compactionWriteError("settings.set", { compact_above_tokens: "harness_default" }, true, true)?.code).toBe("invalid_params");
    expect(compactionWriteError("settings.set", { compact_above_tokens: 200000 }, true, true)).toBeNull();
  });

  it("still refuses other words and non-positive numbers", () => {
    for (const value of ["default", 0, -1, 1.5]) {
      expect(compactionWriteError("settings.set", { compaction_thresholds: { pi: value } }, true, true)?.code).toBe("invalid_params");
    }
  });
});

describe("the gauge under the harness default", () => {
  it("measures against the model window and says who compacts", () => {
    const gauge = contextGauge({ provider: "claude_adk", last_context_tokens: 100000, compact_at_tokens: null, compaction: {
      active: { tokens: null, harness_default: true, translated_trigger: null }, enforcement: "native", reason: "harness_default",
    } }, { providers: [] });
    expect(gauge.expanded).toBe("100k/1M 10%");
    expect(gauge.title).toContain("Applied at last start: Harness default.");
    expect(gauge.title).not.toContain("Native trigger unknown");
  });
});
