import { describe, expect, it, onTestFinished, vi } from "vitest";
import { agentDisplayName, agentInitials, agentName, projectAgentName } from "../src/core/agentName.js";

describe("what to call an agent", () => {
  it("prefers the name an agent carries", () => {
    expect(agentDisplayName({ name: "Rail scroll", ordinal: 2 })).toBe("Rail scroll");
    expect(agentName({ name: "  Tracker  " })).toBe("Tracker");
  });

  // The ordinal is what every agent had before names, and what an agent nobody
  // has named still has. A client reading an older bridge sees no `name` at
  // all, and must read exactly as it did.
  it("falls back to the ordinal, and to a caller's place in a list", () => {
    expect(agentDisplayName({ ordinal: 2 })).toBe("Agent 2");
    expect(agentDisplayName({ name: "" }, 3)).toBe("Agent 3");
    expect(agentDisplayName({})).toBe("Agent");
    expect(agentDisplayName(null)).toBe("Agent");
  });

  it("cuts a bubble's letters from the name and nothing else", () => {
    expect(agentInitials({ name: "Rail scroll" })).toBe("RS");
    expect(agentInitials({ name: "Tracker" })).toBe("T");
    expect(agentInitials({ name: "one two three" })).toBe("OT");
    // An unnamed agent keeps its painted pattern; a letter cut from an ordinal
    // would say nothing the pattern does not say better.
    expect(agentInitials({ ordinal: 4 })).toBe("");
  });

  it.each([
    ["Prompt & tool polish", "PT"],
    ["Rail - scroll", "RS"],
    ["(draft) \"plan\"", "DP"],
    ["& tools", "T"],
    ["\u{1F680} Launch pad", "LP"],
  ])("skips punctuation and symbols around the words of %s", (name, initials) => {
    expect(agentInitials({ name })).toBe(initials);
  });

  it.each([
    ["Agent 2", "A2"],
    ["3 bears", "3B"],
    ["#42", "4"],
  ])("counts a digit as an initial in %s", (name, initials) => {
    expect(agentInitials({ name })).toBe(initials);
  });

  it.each([
    ["\u00e9lan vital", "\u00c9V"],
    ["e\u0301lan vital", "E\u0301V"],
    ["\u0436\u0443\u043a \u0438 \u043a\u043e\u0442", "\u0416\u0418"],
    ["\u65e5\u672c \u8a9e", "\u65e5\u8a9e"],
    ["\u65e5\u672c\u3000\u8a9e", "\u65e5\u8a9e"],
    ["\u0639\u0631\u0628\u064a", "\u0639"],
    ["\u0915\u093f\u0924\u093e\u092c", "\u0915\u093f"],
  ])("keeps whole characters of any script in %s", (name, initials) => {
    expect(agentInitials({ name })).toBe(initials);
  });

  it.each([
    ["\u{1F680} \u{1F525}", "\u{1F680}"],
    ["- \u{1F469}\u200d\u{1F4BB}", "\u{1F469}\u200d\u{1F4BB}"],
    ["\u{1F1EF}\u{1F1F5}", "\u{1F1EF}\u{1F1F5}"],
    ["&& !!", "&"],
  ])("falls back to one whole symbol, then one mark, for %s", (name, initials) => {
    expect(agentInitials({ name })).toBe(initials);
  });

  it("still finds initials without Intl.Segmenter, and leaves the name alone", () => {
    vi.stubGlobal("Intl", { ...Intl, Segmenter: undefined });
    onTestFinished(() => vi.unstubAllGlobals());
    const agent = Object.freeze({ name: "Prompt & tool polish" });
    expect(agentInitials(agent)).toBe("PT");
    expect(agentName(agent)).toBe("Prompt & tool polish");
  });
});

describe("the renderers that used to print an ordinal", () => {
  it("names an agent in the rail, and keeps the topic after it", async () => {
    const { railHeaderName, bubbleTip } = await import("../src/core/agentRailModel.js");
    const named = { name: "Rail scroll", topic: "Fix the jump", ordinal: 2, provider: "claude" };
    expect(railHeaderName(named)).toBe("Rail scroll");
    expect(bubbleTip(named)).toContain("Rail scroll");
    expect(bubbleTip(named)).toContain("Fix the jump");

    // The header stays on identity while the work topic moves.
    expect(railHeaderName({ topic: "Fix the jump", ordinal: 2 })).toBe("Agent 2");
    expect(bubbleTip({ topic: "Fix the jump", ordinal: 2 })).toBe("Fix the jump");
  });

  it("names an agent on the project's board, and falls back to its place", async () => {
    const { workspaceAgents } = await import("../src/core/trackerAssignee.js");
    const projectKey = "dev-1|proj-1";
    const feed = {
      workspaces: [
        {
          id: "ws-1",
          workspace_id: "ws-1",
          name: "wire-facade",
          project_id: "proj-1",
          projectKey,
          entity_id: "run-ws-1",
        },
      ],
      items: [
        {
          kind: "branch",
          project_id: "proj-1",
          projectKey,
          run_id: "run-ws-1",
          agents: [
            { id: "agent-1", ordinal: 1, name: "Rail scroll" },
            { id: "agent-2", ordinal: 2 },
          ],
        },
      ],
    };
    const labels = workspaceAgents(feed, projectKey)[0].agents.map((agent) => agent.label);
    expect(labels).toEqual(["wire-facade · Rail scroll", "wire-facade · Agent 2"]);
  });

});

it("derives an unnamed Project Builder from the full project name", () => {
  expect(projectAgentName("   ")).toBe("Project Builder");
  expect(projectAgentName("Trailhead", { id: "project-old", name: null })).toBe("Trailhead Builder");
  expect(projectAgentName("Site Builder")).toBe("Site Builder");
  expect(projectAgentName("Site   bUiLdEr")).toBe("Site bUiLdEr");
  expect(projectAgentName("News Bot")).toBe("News Bot Builder");
  expect(projectAgentName("Rebuilder")).toBe("Rebuilder Builder");
  const prefix = "Release engineering for the northern region";
  expect(projectAgentName(prefix + " East")).toBe(prefix + " East Builder");
  expect(projectAgentName(prefix + " West")).toBe(prefix + " West Builder");
});

it("keeps a Project Builder's chosen name, even one ending in Bot", () => {
  expect(projectAgentName("Build", { name: "Build Bot" })).toBe("Build Bot");
});
