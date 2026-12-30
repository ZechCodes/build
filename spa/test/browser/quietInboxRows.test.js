// The Inbox's row and project buttons as a reader meets them (#639): hover,
// a held finger and the keyboard, at each width the Inbox is used at.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { actionsAreReachable, revealActions, touchAt } from "./inboxRowPress.mjs";
import { openLayoutSession } from "./layoutHarness.mjs";
import { mountQuietInbox, projectNamed, pushAgent, QUIET_VIEWPORTS, quietInboxModules, rowNamed, verbsSent } from "./quietInboxSeed.mjs";

const TASK = "Admin financial dashboard";
const AGENT = "Quieter Inbox rows";
const WORKING = "File previews";

let session;
beforeAll(async () => { session = await openLayoutSession({ moduleGroups: [Object.values(quietInboxModules)] }); }, 60_000);
afterAll(async () => { await session?.close(); });

const TOUCH = QUIET_VIEWPORTS.filter(({ hasTouch }) => hasTouch);
const DESKTOP = QUIET_VIEWPORTS.find(({ hasTouch }) => !hasTouch);

const inInbox = (viewport, run, options = {}) => session.withPage(async ({ page, basePath }) => {
  await mountQuietInbox(page, basePath, { ...viewport, ...options });
  await run(page);
}, viewport);

const reveal = revealActions;
const heading = (page, name) => projectNamed(page, name).locator(".conversation-heading");
const action = (page, id) => page.locator(`[data-actions-shown] [data-row-action="${id}"]`);
const shownNames = (page) => page.evaluate(() => [...document.querySelectorAll("#inbox-list [data-actions-shown] > .row-actions")]
  .map((strip) => strip.getAttribute("aria-label")));
const names = (host) => host.locator(":scope > .row-actions button").evaluateAll((buttons) => buttons.map((one) => one.getAttribute("aria-label")));
const opened = (page) => page.evaluate(() => document.querySelector("#inbox-list [data-conversation-key][aria-current]")?.dataset.conversationKey ?? null);
const boxes = (page) => page.evaluate(() => [...document.querySelectorAll(
  "#inbox-list :is(.conversation-row, .conversation-heading, .conversation-name, .conversation-count, .conversation-context, .conversation-heading-bubble, .conversation-group-count)")]
  .map((node) => { const { x, y, width, height } = node.getBoundingClientRect(); return [node.className, x, y, width, height]; }));

describe.each(QUIET_VIEWPORTS)("$label", (viewport) => {
  it("shows a row's own buttons, moves nothing and opens nothing", () => inInbox(viewport, async (page) => {
    const before = await boxes(page);
    const current = await opened(page);
    expect(await shownNames(page)).toEqual([]);

    await reveal(page, rowNamed(page, AGENT), viewport);
    expect(await shownNames(page)).toEqual([`Actions for ${AGENT}`]);
    expect(await names(rowNamed(page, AGENT))).toEqual([`Notifications for ${AGENT}`, `Snooze ${AGENT}`, `Mark ${AGENT} done`]);

    await reveal(page, rowNamed(page, TASK), viewport);
    expect(await shownNames(page)).toEqual([`Actions for ${TASK}`]);
    expect(await names(rowNamed(page, TASK))).toEqual([`Notifications for ${TASK}`, `Snooze ${TASK}`, `Mark ${TASK} done`, `Close ${TASK}`]);

    expect(await boxes(page)).toEqual(before);
    expect(await opened(page)).toBe(current);
    expect(await page.evaluate(() => String(getSelection()))).toBe("");
  }));

  it("keeps the buttons inside their row, large enough to press, with some of the name in view", () => inInbox(viewport, async (page) => {
    await reveal(page, rowNamed(page, TASK), viewport);
    const measured = await rowNamed(page, TASK).evaluate((row) => {
      const box = (node) => node.getBoundingClientRect().toJSON();
      return { row: box(row), title: box(row.querySelector(".conversation-name")),
        buttons: [...row.querySelectorAll(".row-action")].map(box) };
    });
    const size = viewport.hasTouch ? 40 : 28;
    for (const button of measured.buttons) {
      expect(button.width).toBeGreaterThanOrEqual(size);
      if (viewport.hasTouch) expect(button.height).toBeGreaterThanOrEqual(40);
      else {
        expect(button.top).toBeGreaterThanOrEqual(measured.title.bottom);
        expect(Math.abs(button.height - (measured.row.bottom - measured.title.bottom))).toBeLessThanOrEqual(1);
      }
      expect(button.top).toBeGreaterThanOrEqual(measured.row.top);
      expect(button.bottom).toBeLessThanOrEqual(measured.row.bottom);
      expect(button.right).toBeLessThanOrEqual(measured.row.right);
    }
    if (viewport.hasTouch) expect(measured.buttons[0].left - measured.title.left).toBeGreaterThan(70);
  }));

  it("asks on the row before Done and Close, and a double press does nothing", () => inInbox(viewport, async (page) => {
    for (const [id, answer] of [["done", "Mark done"], ["close", "Close task"]]) {
      await reveal(page, rowNamed(page, TASK), viewport);
      const { x, y, width, height } = await action(page, id).boundingBox();
      await action(page, id).click();
      expect(await action(page, "confirm").textContent()).toBe(answer);
      const cancel = await action(page, "cancel").boundingBox();
      expect(x + width / 2).toBeGreaterThanOrEqual(cancel.x);
      expect(x + width / 2).toBeLessThanOrEqual(cancel.x + cancel.width);
      await page.mouse.click(x + width / 2, y + height / 2);
      await action(page, id).waitFor();
      expect(await action(page, "confirm").count()).toBe(0);
    }
    expect(await verbsSent(page, "conversation.complete")).toEqual([]);
    expect(await page.evaluate(() => window.__verbs.filter(({ method }) => method.startsWith("tasks.")))).toEqual([]);
    expect(await page.locator("dialog[open], [role=dialog]:not([hidden]) >> visible=true").count()).toBe(0);

    await action(page, "done").click();
    await action(page, "confirm").click();
    await expect.poll(() => page.evaluate(() => window.__verbs.some(({ params }) => params?.task_id === "task-21"))).toBe(true);
  }));

  it("lists only the choices of the pressed button", () => inInbox(viewport, async (page) => {
    await reveal(page, rowNamed(page, AGENT), viewport);
    await action(page, "notifications").click();
    const menu = page.locator(".inbox-row-menu");
    await menu.waitFor();
    expect(await menu.locator(".mi").count()).toBe(3);
    await action(page, "snooze").click({ force: true });
    await expect.poll(() => menu.textContent()).toMatch(/hour|tomorrow/i);
    const box = await menu.boundingBox();
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(viewport.width);
    await menu.locator(".mi").first().click();
    await expect.poll(async () => (await verbsSent(page, "conversation.snooze")).length).toBe(1);
    expect((await verbsSent(page, "conversation.snooze"))[0].params.agent_id).toBe("build-inbox");
  }));

  it("gives a project New agent and Open project, and its row count or, while folded, one bubble", () => inInbox(viewport, async (page) => {
    const bubble = (name) => heading(page, name).locator(".conversation-heading-bubble");
    const count = (name) => heading(page, name).locator(".conversation-group-count");
    for (const [name, rows] of [["Finance", "3"], ["Build", "4"], ["Home media", "1"], ["Notes", "1"]]) {
      expect([name, await count(name).isVisible(), await count(name).textContent(), await bubble(name).isVisible()]).toEqual([name, true, rows, false]);
    }
    for (const name of ["Finance", "Build", "Home media", "Notes"]) await heading(page, name).click();
    await page.mouse.move(0, 0);
    for (const [name, says] of [["Finance", "?"], ["Build", "!"], ["Home media", "4"]]) {
      expect(await bubble(name).isVisible()).toBe(true);
      expect(await count(name).isVisible()).toBe(false);
      expect((await bubble(name).textContent()).trim() || await bubble(name).innerHTML()).toContain(says);
    }
    expect([await bubble("Notes").isVisible(), await count("Notes").isVisible()]).toEqual([false, true]);
    expect(await heading(page, "Notes").getAttribute("aria-label")).toBe("Notes, 1 conversation");
    expect(await heading(page, "Finance").getAttribute("aria-label")).toBe("Finance, 3 conversations, 1 question, 2 unread");
    expect(await projectNamed(page, "Finance").locator(".inbox-status-dot, .conversation-project-tile").count()).toBe(0);

    await reveal(page, heading(page, "Finance"), viewport);
    expect(await shownNames(page)).toEqual(["Actions for Finance"]);
    expect(await names(projectNamed(page, "Finance"))).toEqual(["New agent in Finance", "Open project Finance"]);
    expect(await heading(page, "Finance").getAttribute("aria-expanded")).toBe("false");
    await projectNamed(page, "Finance").locator('[data-project-action="open"]').click();
    await expect.poll(() => page.evaluate(() => location.hash)).toMatch(/project\/Finance(?!.*(settings|workspaces))/);
  }));

  it("covers a project's count with its buttons", () => inInbox(viewport, async (page) => {
    await reveal(page, heading(page, "Build"), viewport);
    const measured = await projectNamed(page, "Build").evaluate((section) => {
      const [count, strip] = [".conversation-group-count", ".row-actions"].map((one) => section.querySelector(one).getBoundingClientRect());
      // The strip fades in over its first 14px.
      return { left: count.left - (strip.left + 14), right: strip.right - count.right };
    });
    expect(measured.left).toBeGreaterThanOrEqual(0);
    expect(measured.right).toBeGreaterThanOrEqual(0);
  }));

  it("lists the levels by name alone, evenly spaced", () => inInbox(viewport, async (page) => {
    await reveal(page, rowNamed(page, AGENT), viewport);
    await action(page, "notifications").click();
    const rows = page.locator(".inbox-row-menu .mi");
    expect(await rows.evaluateAll((all) => all.map((one) => one.innerText.trim()))).toEqual(["Messages & Alerts", "Alerts Only", "Escalations Only"]);
    const heights = await rows.evaluateAll((all) => all.map((one) => one.getBoundingClientRect().height));
    expect(Math.max(...heights) - Math.min(...heights)).toBeLessThanOrEqual(1);
    expect(Math.max(...heights)).toBeLessThanOrEqual(viewport.hasTouch ? 46 : 40);
    // Each dot is centred on its name.
    const drift = await rows.evaluateAll((all) => all.map((one) => {
      const dot = getComputedStyle(one, "::before");
      const label = one.querySelector(".mt").getBoundingClientRect();
      const middle = one.getBoundingClientRect().top + parseFloat(dot.top) + parseFloat(dot.height) / 2;
      return Math.abs(middle - (label.top + label.height / 2));
    }));
    expect(Math.max(...drift)).toBeLessThanOrEqual(1.5);
  }));

  it("lines a folded project's bubble up with its rows' bubbles", () => inInbox(viewport, async (page) => {
    await heading(page, "Home media").click();
    const right = (node) => node.getBoundingClientRect().right;
    const row = await page.locator("#inbox-list .conversation-row .conversation-count:visible").first().evaluate(right);
    const project = await heading(page, "Home media").locator(".conversation-heading-bubble").evaluate(right);
    expect(Math.abs(row - project)).toBeLessThanOrEqual(1);
    for (const name of ["Notes", "Build"]) {
      const count = await heading(page, name).locator(".conversation-group-count").evaluate(right);
      expect(Math.abs(row - count)).toBeLessThanOrEqual(1);
    }
  }));

  it("offers rows the same buttons under status headings, which keep their counts", () => inInbox(viewport, async (page) => {
    await reveal(page, rowNamed(page, TASK), viewport);
    expect(await names(rowNamed(page, TASK))).toHaveLength(4);
    const unread = page.locator('#inbox-list [data-inbox-group="unread"]');
    expect(await unread.locator(".conversation-group-count").textContent()).toMatch(/^\d+$/);
    expect(await unread.locator(".conversation-mark-read").count()).toBe(1);
    expect(await unread.locator(":scope > .row-actions").count()).toBe(0);
  }, { grouping: "inbox" }));
});

describe.each(TOUCH)("a finger at $label", (viewport) => {
  it("neither a tap nor a scroll shows the buttons", () => inInbox(viewport, async (page) => {
    await touchAt(page, rowNamed(page, AGENT), { move: 30 });
    expect(await shownNames(page)).toEqual([]);
    await touchAt(page, rowNamed(page, AGENT), { held: 60 });
    expect(await shownNames(page)).toEqual([]);
  }));

  it("puts them away on a press elsewhere, which leaves that row closed to view", () => inInbox(viewport, async (page) => {
    const current = await opened(page);
    await touchAt(page, rowNamed(page, AGENT));
    expect(await shownNames(page)).toEqual([`Actions for ${AGENT}`]);
    const grouping = page.locator("#inbox-header").getByRole("button", { name: "Projects", exact: true });
    await grouping.tap();
    expect(await shownNames(page)).toEqual([]);
    expect(await grouping.getAttribute("aria-expanded")).toBe("true");
    await page.keyboard.press("Escape");
    expect(await page.locator("#inbox-list").getAttribute("data-view")).toBe("projects");
    expect(await opened(page)).toBe(current);
    await touchAt(page, rowNamed(page, AGENT));
    expect(await shownNames(page)).toEqual([`Actions for ${AGENT}`]);
    await page.keyboard.press("Escape");
    expect(await shownNames(page)).toEqual([]);
  }));

  it("shades a held project's heading like the buttons over it", () => inInbox(viewport, async (page) => {
    await touchAt(page, heading(page, "Build"));
    expect(await shownNames(page)).toEqual(["Actions for Build"]);
    expect(await projectNamed(page, "Build").evaluate((section) => getComputedStyle(section, "::before").boxShadow)).toBe("none");
  }));

  it("keeps the browser's own menu and text selection off the rows", () => inInbox(viewport, async (page) => {
    const styles = await rowNamed(page, AGENT).locator("[data-conversation-key]").evaluate((row) => getComputedStyle(row).userSelect);
    expect(styles).toBe("none");
    const prevented = await rowNamed(page, AGENT).locator("[data-conversation-key]").evaluate(async (row) => {
      const box = row.getBoundingClientRect();
      const at = { bubbles: true, cancelable: true, pointerId: 7, pointerType: "touch", isPrimary: true, clientX: box.x + 40, clientY: box.y + 10 };
      row.dispatchEvent(new PointerEvent("pointerdown", at));
      return !row.dispatchEvent(new PointerEvent("contextmenu", at));
    });
    expect(prevented).toBe(true);
  }));
});

describe("a mouse and the keyboard", () => {
  const desktop = (run, options) => inInbox(DESKTOP, run, options);

  it("hides the buttons when the mouse leaves", () => desktop(async (page) => {
    await rowNamed(page, AGENT).hover();
    expect(await shownNames(page)).toHaveLength(1);
    await page.mouse.move(900, 500);
    expect(await shownNames(page)).toEqual([]);
  }));

  // A panel closing over the list puts a row under a mouse nobody moved.
  it("leaves the buttons with the keyboard when a row appears under a resting mouse", () => desktop(async (page) => {
    const under = await rowNamed(page, TASK).boundingBox();
    const at = { x: under.x + 60, y: under.y + 12 };
    await page.evaluate(() => document.body.append(Object.assign(document.createElement("div"),
      { id: "cover", style: "position:fixed;inset:0;z-index:9999" })));
    await page.mouse.move(at.x, at.y);
    await heading(page, "Build").focus();
    await page.keyboard.press("Tab");
    expect(await shownNames(page)).toEqual(["Actions for Build"]);
    await page.evaluate(() => document.querySelector("#cover").remove());
    // What Chromium sends once the layout under the mouse changes.
    await rowNamed(page, TASK).locator("[data-conversation-key]").evaluate((row, { x, y }) => row.dispatchEvent(
      new PointerEvent("pointerover", { bubbles: true, pointerType: "mouse", clientX: x, clientY: y })), at);
    expect(await shownNames(page)).toEqual(["Actions for Build"]);
    await page.mouse.move(at.x + 4, at.y);
    expect(await shownNames(page)).toEqual([`Actions for ${TASK}`]);
  }));

  it("reaches every button with Tab, and Escape steps back out", () => desktop(async (page) => {
    const row = rowNamed(page, AGENT);
    await heading(page, "Build").focus();
    const focused = () => page.evaluate(() => document.activeElement.getAttribute("aria-label"));
    const walked = [];
    for (let step = 0; step < 14 && walked.at(-1) !== `Mark ${AGENT} done`; step += 1) {
      await page.keyboard.press("Tab");
      walked.push(await focused());
      expect((await shownNames(page)).length).toBeLessThanOrEqual(1);
    }
    expect(walked).toEqual(expect.arrayContaining([
      "New agent in Build", "Open project Build", `Notifications for ${AGENT}`, `Snooze ${AGENT}`, `Mark ${AGENT} done`]));
    expect(await shownNames(page)).toEqual([`Actions for ${AGENT}`]);
    await page.keyboard.press("Enter");
    expect(await action(page, "confirm").count()).toBe(1);
    await page.keyboard.press("Escape");
    expect(await focused()).toBe(`Mark ${AGENT} done`);
    await page.keyboard.press("Escape");
    expect(await shownNames(page)).toEqual([]);
    expect(await row.locator("[data-conversation-key]").evaluate((node) => node === document.activeElement)).toBe(true);
  }));

  it("puts Cancel under a second press of a chat's Done button", () => desktop(async (page) => {
    await reveal(page, rowNamed(page, AGENT), DESKTOP);
    const done = action(page, "done");
    const box = await done.boundingBox();
    await done.click();
    expect(await action(page, "confirm").textContent()).toBe("Mark done");
    await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
    await done.waitFor();
    expect(await action(page, "confirm").count()).toBe(0);
    expect(await verbsSent(page, "conversation.complete")).toEqual([]);
  }));

  it("says why a working agent cannot be marked done", () => desktop(async (page) => {
    await rowNamed(page, WORKING).hover();
    expect(await action(page, "done").getAttribute("aria-disabled")).toBe("true");
    expect(await action(page, "done").getAttribute("title")).toContain("when the agent stops working");
    // Playwright waits for aria-disabled buttons to be enabled.
    await action(page, "done").click({ force: true });
    const reason = rowNamed(page, WORKING).locator("[role=status]");
    expect(await reason.textContent()).toContain("when the agent stops working");
    const rendered = await reason.evaluate((node) => node.checkVisibility({ opacityProperty: true, visibilityProperty: true }));
    expect(rendered).toBe(true);
    expect(await actionsAreReachable(rowNamed(page, WORKING))).toBe(true);
    expect(await action(page, "confirm").count()).toBe(0);
    await action(page, "cancel").click();
    expect(await verbsSent(page, "conversation.complete")).toEqual([]);
  }));

  it("keeps a question and a list on their row through feed updates that move it", async () => {
    for (const open of ["done", "notifications"]) {
      await desktop(async (page) => {
        await rowNamed(page, AGENT).hover();
        await action(page, open).click();
        const place = () => rowNamed(page, AGENT).evaluate((row) => [...row.parentElement.children].indexOf(row));
        const before = await place();
        await pushAgent(page, "Build", "build-inbox", { last_message_at: "2026-12-25T09:30:00Z" });
        await pushAgent(page, "Home media", "media", { unread_count: 9 });
        await expect.poll(() => rowNamed(page, "Library scan").locator(".conversation-count").textContent()).toBe("9");
        expect(before).toBeGreaterThan(0);
        expect(await place()).toBeLessThan(before);
        if (open === "done") expect(await rowNamed(page, AGENT).locator('[data-row-action="confirm"]').isVisible()).toBe(true);
        else {
          expect(await page.locator(".inbox-row-menu").isVisible()).toBe(true);
          expect(await rowNamed(page, AGENT).locator('[aria-expanded="true"]').count()).toBe(1);
        }
        expect(await shownNames(page)).toEqual([`Actions for ${AGENT}`]);
      }, { grouping: open === "done" ? "inbox" : "projects" });
    }
  });

  it("opens the new agent form for the project", () => desktop(async (page) => {
    await heading(page, "Finance").hover();
    await projectNamed(page, "Finance").locator('[data-project-action="agent"]').click();
    const dialog = page.locator("[role=dialog]:visible").last();
    await dialog.waitFor();
    expect(await dialog.evaluate((node) => `${node.textContent} ${[...node.querySelectorAll("input,select")].map((one) => one.value).join(" ")}`)).toContain("Finance");
  }));
});
