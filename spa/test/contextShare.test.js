// Whether a conversation is told what the reader is looking at (#1661).
//
// The page's files, diffs and selections mean something only to an agent
// working in the same project on the same machine. The conversation host can
// show a conversation over any page, so every send asks first.

import { describe, expect, it } from "vitest";
import { contextShareOf } from "../src/core/contextShare.js";

const here = { deviceId: "dev-1", projectId: "p-1" };

describe("sharing what the reader is looking at", () => {
  it("shares with a conversation of the page's own project and machine", () => {
    expect(contextShareOf(here, { ...here })).toEqual({ shared: true, conversation: here, standing: here });
  });

  it("does not share with another project's conversation", () => {
    const standing = { deviceId: "dev-1", projectId: "p-2" };
    expect(contextShareOf(here, standing)).toEqual({ shared: false, conversation: here, standing });
  });

  it("does not share with the same project on another machine", () => {
    expect(contextShareOf(here, { deviceId: "dev-2", projectId: "p-1" }).shared).toBe(false);
  });

  it("does not share from a page that stands on no project", () => {
    expect(contextShareOf(here, null)).toEqual({ shared: false, conversation: here, standing: null });
  });

  it("does not take two unknown projects for the same one", () => {
    const unknown = { deviceId: "dev-1", projectId: null };
    expect(contextShareOf(unknown, { ...unknown }).shared).toBe(false);
  });

  it("shares with the page's own conversation, whatever the route could name", () => {
    const legacy = { deviceId: "dev-1", projectId: null };
    expect(contextShareOf(legacy, null, { onOwnPage: true })).toEqual({ shared: true, conversation: legacy, standing: legacy });
  });
});
