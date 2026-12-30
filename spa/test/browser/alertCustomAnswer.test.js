import { afterAll, beforeAll, expect, it } from "vitest";
import { alertOf } from "../alertsFixture.js";
import { loadBrowserModules, mountLayout, openLayoutSession } from "./layoutHarness.mjs";

const modules = { card: "src/core/alertCard.js", drafts: "src/core/alertDrafts.js" };
const choice = alertOf({ selection: "single", options: [{ id: "yes", label: "Yes" }, { id: "no", label: "No" }] });
const multi = alertOf({ selection: "multi", options: choice.options });
const written = alertOf();
const update = alertOf({ kind: "update", text: "The preview is ready." });

let session;
beforeAll(async () => {
  session = await openLayoutSession({ moduleGroups: [Object.values(modules)] });
}, 60_000);
afterAll(() => session?.close());

async function open(page, basePath, alert, text) {
  await mountLayout(page, '<div id="card"></div><button type="button">Outside the card</button>', { basePath });
  await loadBrowserModules(page, modules, basePath);
  await page.evaluate(async ({ alert, text }) => {
    const { card, drafts } = window.__layoutModules;
    const deviceId = "custom-answer-device";
    if (text) await drafts.editAlertDraft(deviceId, alert.id, { text, optionIds: [] });
    const reader = card.mountAlertCard(document.querySelector("#card"), { deviceId });
    window.showAlert = (next) => reader.show(next);
    window.showAlert(alert);
  }, { alert, text });
}

const pill = (page) => page.getByRole("button", { name: "Say something", exact: true });
const words = (page) => page.locator("[data-alert-words]");
const focused = (locator) => locator.evaluate((element) => element === document.activeElement);

it("adds Say something after the choices and opens it by click, Enter and Space", () => session.withPage(async ({ page, basePath }) => {
  await open(page, basePath, choice);
  expect(await words(page).isVisible()).toBe(false);
  expect(await page.locator("[data-alert-options] .alert-option").allInnerTexts()).toEqual(["Yes", "No", "Say something"]);
  await pill(page).hover();
  expect(await pill(page).evaluate((button) => getComputedStyle(button).cursor)).toBe("text");
  expect(await pill(page).locator('[aria-hidden="true"] .lucide-pencil').isVisible()).toBe(true);
  await page.getByRole("radio", { name: "Yes" }).click();
  await pill(page).click();
  expect(await words(page).getAttribute("placeholder")).toBe("Say something");
  expect(await focused(page.getByRole("textbox", { name: /Say something/ }))).toBe(true);
  await page.getByRole("button", { name: "Outside the card" }).click();
  expect(await words(page).isVisible()).toBe(false);
  for (const key of ["Enter", "Space"]) {
    await pill(page).press(key);
    expect(await focused(words(page))).toBe(true);
    await words(page).press("Escape");
    expect(await words(page).isVisible()).toBe(false);
    expect(await focused(pill(page))).toBe(true);
  }
  expect(await page.getByRole("radio", { name: "Yes" }).isChecked()).toBe(true);
  await pill(page).click();
  await words(page).fill("Use a different database");
  expect(await page.getByRole("radio", { name: "Yes" }).isChecked()).toBe(false);
  await page.evaluate((alert) => window.showAlert(alert), choice);
  expect(await focused(words(page))).toBe(true);
  await words(page).press("Escape");
  await page.getByRole("button", { name: "Outside the card" }).click();
  expect(await words(page).isVisible()).toBe(true);
  expect(await words(page).inputValue()).toBe("Use a different database");
}), 60_000);

it("keeps a multi-select choice checked alongside custom text", () => session.withPage(async ({ page, basePath }) => {
  await open(page, basePath, multi);
  const yes = page.getByRole("checkbox", { name: "Yes" });
  const no = page.getByRole("checkbox", { name: "No" });
  await yes.check();
  await pill(page).click();
  await words(page).fill("Also use the preview database");
  await no.check();
  expect(await yes.isChecked()).toBe(true);
  expect(await no.isChecked()).toBe(true);
  expect(await words(page).inputValue()).toBe("Also use the preview database");
}), 60_000);

it("shows only the custom pill for a text ask and keeps a stored draft unfocused when switching cards", () => session.withPage(async ({ page, basePath }) => {
  await open(page, basePath, choice, "Keep it local");
  expect(await words(page).inputValue()).toBe("Keep it local");
  expect(await words(page).isVisible()).toBe(true);
  expect(await focused(words(page))).toBe(false);
  await words(page).focus();
  await page.evaluate((alert) => window.showAlert(alert), written);
  expect(await words(page).isVisible()).toBe(false);
  expect(await page.locator("[data-alert-options] .alert-option").allInnerTexts()).toEqual(["Say something"]);
  await pill(page).click();
  expect(await words(page).getAttribute("placeholder")).toBe("Say something");
  expect(await focused(page.getByRole("textbox", { name: /Say something/ }))).toBe(true);
  await page.evaluate((alert) => window.showAlert(alert), choice);
  expect(await words(page).inputValue()).toBe("Keep it local");
  expect(await focused(words(page))).toBe(false);
  await words(page).fill("");
  expect(await focused(words(page))).toBe(true);
  await words(page).press("Escape");
  expect(await focused(pill(page))).toBe(true);
  await page.evaluate((alert) => window.showAlert(alert), update);
  expect(await words(page).isVisible()).toBe(false);
  expect(await pill(page).count()).toBe(0);
}), 60_000);
