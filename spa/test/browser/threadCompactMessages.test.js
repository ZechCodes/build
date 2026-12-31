import { expect, it } from "vitest";
import { loadBrowserModules, mountLayout, useLayoutSession } from "./layoutHarness.mjs";

const modules = { thread: "src/core/thread.js" };
const { withPage } = await useLayoutSession([], [Object.values(modules)]);

function seedCompactRun() {
  const {
    createThreadState, goToMessage, paintThreadEntries, readThroughSequence, revealThreadSequence, timelineEntries, wireThreadAttachments,
  } = window.__layoutModules.thread;
  const body = document.querySelector("#rail-body");
  const threadState = createThreadState();
  const detail = { activity: true, otherAgents: false };
  const attachmentReads = [];
  const other = { id: "other", name: "Review agent", owner: { kind: "project", id: "project", name: "Build" } };
  const incoming = {
    sequence: 5, id: "report", role: "user", from_agent: other,
    body: "Review ready.\n\n[Open the findings](https://example.test/findings)\n\n"
      + "The changes are ready for inspection. ".repeat(19) + "\n\nLast paragraph.",
    attachments: [{ name: "findings.png", path: "/store/findings.png", mime: "image/png", size: 68 }],
  };
  const message = (data) => ({ type: "message", data });
  const call = (sequence) => ({
    type: "event", data: { sequence, event: "tool_use", summary: "Inspect the changes" },
  });
  const items = [
    call(4), message(incoming), call(6),
    message({ sequence: 7, id: "send", role: "agent", sent_to: other, body: "I will read it.\n\nTake another look." }),
    call(8),
  ];
  const paint = (openKeys = []) => {
    const built = timelineEntries(items, "Claude Code", "thread", [], {
      detail, threadState, openRuns: new Set(openKeys),
    });
    paintThreadEntries(body, built);
    wireThreadAttachments(body, async (path) => {
      attachmentReads.push(path);
      return {
        mime: "image/png",
        content_b64: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR4nGP4/x8AAwAB//wl3FEAAAAASUVORK5CYII=",
      };
    }, threadState);
    return built.entryKeyOf(5);
  };
  paint();
  window.__compactRun = {
    paint,
    prepend() { items.unshift(call(3)); return paint(["4"]); },
    next() { items.push(message({ sequence: 9, id: "reply", role: "agent", body: "I read the review." })); paint(); },
    read() { body.scrollTop = body.scrollHeight; return readThroughSequence(body); },
    goTo(sequence) { return Boolean(goToMessage(body, sequence)); },
    reveal(sequence) { return revealThreadSequence(body, sequence); },
    attachmentReads: () => attachmentReads,
  };
}

it("keeps each message's disclosure in a mixed run through paging, collapse and jumps", async () => {
  await withPage(async ({ page, basePath }) => {
    await mountLayout(page, '<main id="rail-body" class="rail-body"></main>', {
      basePath, styles: "#rail-body { height:500px; overflow:auto; }",
    });
    await loadBrowserModules(page, modules, basePath);
    await page.evaluate(seedCompactRun);

    const incoming = page.locator('details.thread-compact-message[data-sequence="5"]');
    const outgoing = page.locator('details.thread-compact-message[data-sequence="7"]');
    const incomingLine = incoming.locator("summary");
    const outgoingLine = outgoing.locator("summary");
    const lastParagraph = incoming.getByText("Last paragraph.");
    expect(await incomingLine.locator(".thread-activity-text").allTextContents()).toEqual(["From Review agent · Review ready."]);
    expect(await outgoingLine.locator(".thread-activity-text").allTextContents()).toEqual(["To Review agent · I will read it."]);
    expect(await lastParagraph.isVisible()).toBe(false);
    expect(await page.evaluate(() => window.__compactRun.read())).toBe(8);
    const attachmentReads = () => page.evaluate(() => window.__compactRun.attachmentReads());
    expect(await attachmentReads()).toEqual([]);

    await incomingLine.focus();
    await incomingLine.press("Enter");
    expect(await lastParagraph.isVisible()).toBe(true);
    expect(await incoming.getByRole("link", { name: "Open the findings" }).getAttribute("href")).toBe("https://example.test/findings");
    await expect.poll(attachmentReads).toEqual(["/store/findings.png"]);
    await expect.poll(() => incoming.locator("img[alt='findings.png']").evaluate((image) => image.naturalWidth)).toBe(1);
    expect(await page.evaluate(() => window.__compactRun.prepend())).toBe("3");
    expect(await lastParagraph.isVisible()).toBe(true);
    expect(await outgoing.locator(".thread-body").isVisible()).toBe(false);

    await page.evaluate(() => window.__compactRun.next());
    expect(await incoming.count()).toBe(0);
    await page.evaluate(() => window.__compactRun.paint(["3"]));
    expect(await lastParagraph.isVisible()).toBe(true);
    await incomingLine.click();
    expect(await lastParagraph.isVisible()).toBe(false);
    expect(await page.evaluate(() => window.__compactRun.goTo(5))).toBe(true);
    expect(await lastParagraph.isVisible()).toBe(true);
    expect(await page.evaluate(() => window.__compactRun.reveal(7))).toBe(true);
    expect(await outgoing.getByText("Take another look.").isVisible()).toBe(true);

    await outgoingLine.click();
    await page.evaluate(() => window.__compactRun.paint());
    await page.evaluate(() => window.__compactRun.paint(["3"]));
    expect(await lastParagraph.isVisible()).toBe(true);
    expect(await outgoing.getByText("Take another look.").isVisible()).toBe(false);
    expect(await attachmentReads()).toEqual(["/store/findings.png"]);
  }, { width: 390, height: 844, hasTouch: true });
}, 30_000);
