// From an alert's card to the message it was raised with (#538), in the
// production chat: loaded, not loaded, missing, and opened from a link.
// The rules behind it are in test/alertJump.test.js and test/messageJump.test.js.
import { afterAll, beforeAll, expect, it } from "vitest";
import { alertOf } from "../alertsFixture.js";
import { captureLayout, openLayoutSession } from "./layoutHarness.mjs";
import { LAYOUTS, mountLongChat, readsIn } from "./longChatSeed.mjs";

let session;
beforeAll(async () => { session = await openLayoutSession(); }, 60_000);
afterAll(() => session?.close());

const DEVICE = "mark-device";
const raisedAt = (sequence, fields = {}) => alertOf({
  id: `al-${sequence}`, place: { project_id: "mark-project", agent_id: "mark-agent" },
  source: { kind: "agent", entity_id: "mark-run", agent_id: "mark-agent", message_id: `message-${sequence}` },
  text: `Should the change in message ${sequence} go ahead?`, ...fields,
});
const ask = (sequence) => raisedAt(sequence, { created_at: "2026-12-23T10:00:00Z", selection: "single",
  options: [{ id: "o1", label: "Yes, go ahead" }, { id: "o2", label: "Not yet" }] });
const CHAT = { total: 401, every: 20 };

const inChat = ({ size }, seed, check, before) => session.withPage(async ({ page, basePath }) => {
  await mountLongChat(page, basePath, { ...CHAT, ...seed }, { before: () => before?.(page) });
  await page.locator(".alert-panel:not([hidden])").waitFor();
  await check(page);
}, size);
const go = (page) => page.getByRole("button", { name: "Go to message" });

/** Marked, whole or from its top, and between the chat's top and the card. */
async function landedOn(page, sequence) {
  await page.waitForFunction((wanted) => {
    const row = document.querySelector(`#rail-body .thread-message[data-sequence="${wanted}"]`);
    if (!row?.classList.contains("thread-message-target")) return false;
    const box = row.getBoundingClientRect(), body = document.querySelector("#rail-body").getBoundingClientRect();
    const floor = document.querySelector(".alert-panel").getBoundingClientRect().top;
    const composer = [...document.querySelectorAll("#agent-rail textarea")].at(-1).getBoundingClientRect().top;
    return box.top >= body.top && box.bottom <= Math.min(floor, composer);
  }, sequence, { timeout: 15_000 });
}
const topOf = (page, sequence) => page.locator(`#rail-body .thread-message[data-sequence="${sequence}"]`)
  .evaluate((row) => row.getBoundingClientRect().top);

it.each(LAYOUTS)("goes to a loaded message on $layout and leaves the card and the draft alone", async (at) => {
  await inChat(at, { alerts: [ask(388), raisedAt(40, { kind: "update", created_at: "2026-12-23T11:00:00Z" })] }, async (page) => {
    const [jump, text] = await Promise.all([go(page).boundingBox(), page.locator("[data-alert-text]").boundingBox()]);
    expect(jump.x + jump.width).toBeCloseTo(text.x + text.width, 0);
    await captureLayout(page, `alert-jump-card-${at.layout}.png`);
    const reply = page.locator("#agent-rail textarea").last();
    await page.getByRole("radio", { name: "Not yet" }).click();
    await reply.fill("A reply in progress");
    await go(page).click();
    await landedOn(page, 388);
    await captureLayout(page, `alert-jump-landed-${at.layout}.png`);
    expect(await readsIn(page, "thread.page")).toEqual([]);
    expect(await page.locator("[data-alert-position]").innerText()).toBe("1 of 2");
    expect(await page.getByRole("radio", { name: "Not yet" }).isChecked()).toBe(true);
    expect(await reply.inputValue()).toBe("A reply in progress");
    expect(await reply.evaluate((field) => document.activeElement === field)).toBe(true);
    await page.waitForFunction(() => !document.querySelector(".thread-message-target"));
  });
}, 60_000);

it.each(LAYOUTS)("loads the history to a message on $layout, showing that it does", async (at) => {
  await inChat(at, { slow: 1500, alerts: [raisedAt(40, { kind: "update" })] }, async (page) => {
    await go(page).click();
    await page.locator('[data-alert-go][aria-busy="true"]').waitFor();
    await captureLayout(page, `alert-jump-loading-${at.layout}.png`);
    await landedOn(page, 40);
    await captureLayout(page, `alert-jump-older-${at.layout}.png`);
    await page.locator("[data-alert-go]:not([aria-busy])").waitFor();
  });
}, 60_000);

it.each(LAYOUTS)("keeps the newest message clear of the card on $layout", async (at) => {
  await inChat(at, { alerts: [ask(401)] }, async (page) => {
    await page.locator("#rail-body").evaluate((body) => { body.scrollTop = 0; });
    await go(page).click();
    await landedOn(page, 401);
  });
}, 60_000);

it("says when the load failed, and goes there on the next press", async () => {
  await inChat(LAYOUTS[0], { failing: 1, alerts: [ask(40)] }, async (page) => {
    await go(page).click();
    await page.getByText("Could not load that message").first().waitFor();
    await captureLayout(page, "alert-jump-failed-phone.png");
    await page.locator("[data-alert-go]:not([aria-busy])").waitFor();
    await go(page).click();
    await landedOn(page, 40);
  });
}, 60_000);

it("says when the message is gone", async () => {
  await inChat(LAYOUTS[0], { start: 200, alerts: [ask(40)] }, async (page) => {
    await go(page).click();
    await page.getByText("That message is no longer in this conversation").first().waitFor();
  });
}, 60_000);

/** Presses a Needs you row's link, as before the chat it opens is mounted. */
const pressLink = (page, alert) => page.evaluate(({ DEVICE, alert }) => {
  const { source, wanted } = window.__layoutModules;
  wanted.installAlertLinks(document);
  const { attributes } = source.alertLink(DEVICE, alert);
  document.body.insertAdjacentHTML("beforeend", `<a id="needs-row" href="#"${attributes}></a>`);
  const link = document.querySelector("#needs-row");
  link.addEventListener("click", (event) => event.preventDefault());
  link.click();
  link.remove();
}, { DEVICE, alert });

it.each(LAYOUTS.flatMap((at) => [[at, 388], [at, 40]]))("lands on the message from a link, $layout, message %s", async (at, sequence) => {
  const alert = ask(sequence);
  await inChat(at, { slow: 100, alerts: [alert] }, async (page) => {
    await landedOn(page, sequence);
    const top = await topOf(page, sequence);
    // Opening the chat places the reader too, and must not take them back.
    await page.waitForTimeout(2500);
    expect(Math.abs(await topOf(page, sequence) - top)).toBeLessThan(2);
  }, (page) => pressLink(page, alert));
}, 60_000);
