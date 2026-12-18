// @vitest-environment jsdom

import { beforeEach, describe, expect, it } from "vitest";
import { contextGateHtml, contextGateOf } from "../src/core/chatContextGate.js";
import { composerHtml } from "../src/core/composer.js";
import { wireThreadComposer } from "../src/core/thread.js";
import { createViewingContext } from "../src/core/viewingContext.js";

const HERE = { deviceId: "device-1", projectId: "project-1" };
const shared = { shared: true, conversation: HERE, standing: HERE };
const closed = (standing) => ({ shared: false, conversation: HERE, standing });

describe("what the composer says about the reader's place", () => {
  it("says nothing where no surface tells it whose page this is", () => {
    expect(contextGateOf(undefined)).toBeNull();
    expect(contextGateHtml(undefined, true)).toBe("");
  });

  it("names the context that goes with the message", () => {
    expect(contextGateOf(shared)).toEqual({ shared: true, label: "Context", reason: "" });
    const line = contextGateHtml(shared, true);
    expect(line).toContain('data-context-gate="open"');
    expect(line).toContain("Context");
  });

  it("says nothing when the place is shared and there is nothing to share", () => {
    expect(contextGateHtml(shared, false)).toBe("");
  });

  it.each([
    [{ deviceId: "device-1", projectId: "project-2" }, "Different project"],
    [{ deviceId: "device-2", projectId: "project-1" }, "Different device"],
    [{ deviceId: "device-2", projectId: "project-2" }, "Different device"],
    [null, ""],
  ])("says why a page that is not the conversation's goes unshared: %j", (standing, reason) => {
    expect(contextGateOf(closed(standing))).toEqual({ shared: false, label: "No context shared", reason });
  });

  it("says so whether or not anything is on the page", () => {
    const line = contextGateHtml(closed({ deviceId: "device-1", projectId: "project-2" }), false);
    expect(line).toContain('data-context-gate="closed"');
    expect(line).toContain("No context shared");
    expect(line).toContain("Different project");
    expect(line).toContain("<svg");
  });
});

describe("the composer's context line", () => {
  beforeEach(() => {
    document.body.innerHTML = composerHtml({ inputId: "ci", sendId: "cs", hintId: "ch", placeholder: "Message" });
  });
  const tray = () => document.querySelector(".composer-context");
  const wired = (viewingContext) => wireThreadComposer(document.body, {
    ids: { input: "ci", send: "cs", hint: "ch" },
    readDraft: () => "",
    writeDraft: () => {},
    onSubmit: async () => {},
    viewingContext,
  });
  const store = (share) => {
    const context = createViewingContext();
    let repaint = () => {};
    return {
      context,
      viewingContext: {
        ...context,
        share,
        subscribe: (listener) => { repaint = listener; return () => {}; },
      },
      announce: () => repaint(context.snapshot()),
    };
  };

  it("is unchanged where no surface gates it", () => {
    const { context, viewingContext } = store(undefined);
    context.set({ kind: "commit", sha: "a".repeat(40) });
    wired(viewingContext);
    expect(tray().querySelector("[data-context-gate]")).toBeNull();
    expect(tray().querySelector('[data-context-kind="commit"]')).not.toBeNull();
  });

  it("leads what is shared with the word for it", () => {
    const { context, viewingContext } = store(() => shared);
    context.set({ kind: "commit", sha: "a".repeat(40) });
    wired(viewingContext);
    expect(tray().hidden).toBe(false);
    expect(tray().firstElementChild.dataset.contextGate).toBe("open");
    expect(tray().querySelector('[data-context-kind="commit"]')).not.toBeNull();
  });

  it("says that nothing is shared from another project's page", () => {
    const { viewingContext } = store(() => closed({ deviceId: "device-1", projectId: "project-2" }));
    wired(viewingContext);
    expect(tray().hidden).toBe(false);
    expect(tray().textContent.replace(/\s+/g, " ").trim()).toBe("No context shared · Different project");
  });

  it("follows the reader from one page to the next", () => {
    let standing = { deviceId: "device-1", projectId: "project-2" };
    const { context, viewingContext, announce } = store(() => (
      standing.projectId === HERE.projectId ? { ...shared, standing } : closed(standing)
    ));
    wired(viewingContext);
    expect(tray().querySelector('[data-context-gate="closed"]')).not.toBeNull();

    standing = HERE;
    context.set({ kind: "commit", sha: "a".repeat(40) });
    announce();
    expect(tray().querySelector('[data-context-gate="closed"]')).toBeNull();
    expect(tray().querySelector('[data-context-gate="open"]')).not.toBeNull();
  });

  it("keeps the line it painted when the same place is announced again", () => {
    const { viewingContext, announce } = store(() => closed(null));
    wired(viewingContext);
    const line = tray().querySelector("[data-context-gate]");
    announce();
    expect(tray().querySelector("[data-context-gate]")).toBe(line);
  });
});
