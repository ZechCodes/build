import { describe, expect, it } from "vitest";
import { providerShortName } from "../src/core/providerCatalog.js";

describe("the name a conversation knows a harness by", () => {
  it.each([
    ["claude_adk", "Claude"],
    ["claude", "Claude"],
    ["codex_app_server", "Codex"],
    ["codex", "Codex"],
    ["pi", "Pi TUI"],
    ["pi_rpc", "Pi"],
  ])("calls %s %s, whichever carrier runs it", (provider, name) => {
    expect(providerShortName(provider)).toBe(name);
  });

  it("falls back to what the provider calls itself", () => {
    expect(providerShortName("llama")).toBe("llama");
  });

  it("is Agent when nothing is known", () => {
    expect(providerShortName("")).toBe("Agent");
    expect(providerShortName(undefined)).toBe("Agent");
  });
});
