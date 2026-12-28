import { afterAll, beforeAll, expect, it } from "vitest";
import { alertOf } from "../alertsFixture.js";
import { openCenteredSearch, searchTab } from "./globalSearchPage.mjs";
import { AWAY, globalSearchModuleGroups, HERE, mountGlobalSearch } from "./globalSearchSeed.mjs";
import { groupInboxBy } from "./inboxGrouping.mjs";
import { captureLayout, loadBrowserModules, openLayoutSession } from "./layoutHarness.mjs";
import { navigationAppShim } from "./navigationBreadcrumbSeed.mjs";
import { seedNavigationAgents } from "./navigationPickerSeed.mjs";

// The device after every project name (#482) in real Chromium: the Inbox, the
// Agents menu and the search over two devices' cached records.
const alertModules = { alertCache: "src/core/alertCache.js" };
let session;
beforeAll(async () => {
  session = await openLayoutSession({ plugins: [navigationAppShim], moduleGroups: [...globalSearchModuleGroups, Object.values(alertModules)] });
}, 30_000);
afterAll(async () => { await session?.close(); });

const LAPTOP = { label: "laptop", width: 1280, height: 800 };
const PHONE = { label: "phone", width: 390, height: 844, hasTouch: true };
const LONG = "A project with a name far too long for any phone to show whole";
const CHIP = ".chat-head-device:not([hidden])";

/** Laptop's agent in Build tells the user something; the one in the long name asks. */
const ALERTS = [["build", "away-0", "update"], ["docs", "away-1", "ask"]].map(([project_id, agent_id, kind]) => alertOf({
  kind, source: { kind: "agent", agent_id, message_id: `message-${agent_id}` }, place: { project_id, agent_id } }));

async function raiseAlerts(page, basePath) {
  const held = await page.evaluateHandle(() => window.__layoutModules);
  await loadBrowserModules(page, alertModules, basePath);
  await page.evaluate(async ({ held, away, alerts }) => {
    window.__layoutModules = { ...held, ...window.__layoutModules };
    const { alertCache } = window.__layoutModules;
    await alertCache.rememberAlertSupport(away, { alerts: { v1: true } });
    await alertCache.writeOpenAlerts(away, { alerts, revision: 1 });
  }, { held, away: AWAY, alerts: ALERTS });
}

/** Both devices hold a Build; only Laptop holds the long name. Every project
 *  has one watched agent, so each is named in the Inbox. */
async function standTwoDevices(page, basePath, { theme, size }) {
  await mountGlobalSearch(page, basePath, { theme, layout: size === PHONE ? "workspace" : "one" });
  await seedNavigationAgents(page);
  await page.evaluate(async ({ away, long }) => {
    const { app, cache } = window.__layoutModules;
    app.App.deviceFilter = null;
    const address = (kind) => ({ deviceId: away, entityId: "", kind });
    const projects = (await cache.readCached(address("projects"))).value
      .map((project) => project.id === "docs" ? { ...project, name: long } : project);
    const runs = projects.map((project, index) => ({ kind: "project", entity_id: project.entity_id, run_id: project.entity_id,
      project_id: project.id, projectKey: project.projectKey, deviceId: away,
      agents: [{ id: `away-${index}`, name: ["Release notes", "Print shop"][index], provider: "codex", state: "idle", watched: true,
        unread_count: index, last_message_at: new Date(Date.now() - 600_000).toISOString() }] }));
    await cache.writeCached(address("projects"), projects);
    await cache.writeCached(address("feed"), { projects, workspaces: [], items: runs, runs });
    await cache.writeCached(cache.DEVICES_ADDRESS, app.App.devices);
  }, { away: AWAY, long: LONG });
}

const nameDevices = (page, devices) => page.evaluate(async (devices) => {
  const { cache } = window.__layoutModules;
  await cache.writeCached(cache.DEVICES_ADDRESS, devices);
}, devices);

async function showInbox(page, size) {
  if (size === PHONE && !await page.locator("#inbox-list").isVisible()) await page.locator("#inbox-open").click();
  await page.locator(".conversation-row").first().waitFor();
}

const meet = (one, other) => one.x < other.x + other.width && other.x < one.x + one.width
  && one.y < other.y + other.height && other.y < one.y + one.height;

/** The question mark and unread count fit together, clear of the device chip. */
async function expectBubbleClearOfChip(page, size) {
  const row = page.locator(".conversation-row", { hasText: LONG });
  const bubble = row.locator(".conversation-count");
  await expect.poll(() => bubble.textContent()).toBe("?1");
  expect(await bubble.getAttribute("aria-label")).toBe("1 question, 1 unread");
  const [chip, mark, edge] = await Promise.all([row.locator(CHIP), bubble, row].map((part) => part.boundingBox()));
  expect(meet(chip, mark), JSON.stringify({ chip, mark })).toBe(false);
  expect(chip.x + chip.width).toBeLessThanOrEqual(edge.x + edge.width);
  expect(mark.x + mark.width).toBeLessThanOrEqual(edge.x + edge.width);
  expect(mark.width).toBeGreaterThanOrEqual(17);
  if (size === PHONE) expect(edge.x + edge.width).toBeLessThanOrEqual(size.width);
}

/** Every shown chip under `scope`: whole, inside its row, after its name. */
async function expectChips(page, scope, names) {
  const chips = await page.locator(`${scope} ${CHIP}`).evaluateAll((nodes) => nodes.filter((node) => node.checkVisibility()).map((node) => {
    const box = node.getBoundingClientRect();
    const row = node.closest("button, a").getBoundingClientRect();
    return { name: node.textContent, whole: node.scrollWidth <= node.clientWidth + 1, inside: box.left >= row.left && box.right <= row.right + 1 };
  }));
  expect(new Set(chips.map(({ name }) => name))).toEqual(new Set(names));
  expect(chips.filter(({ whole, inside }) => !whole || !inside)).toEqual([]);
}

const cases = [LAPTOP, PHONE].flatMap((size) => ["light", "dark"].map((theme) => [size.label, theme, size]));

it.each(cases)("follows each project with its device on a %s in %s", async (label, theme, size) => {
  await session.withPage(async ({ page, basePath }) => {
    page.setDefaultTimeout(6000);
    const shot = (name) => captureLayout(page, `device-chip-${name}-${label}-${theme}.png`);
    await standTwoDevices(page, basePath, { theme, size });
    await raiseAlerts(page, basePath);
    await showInbox(page, size);
    await groupInboxBy(page, "inbox");
    await expectBubbleClearOfChip(page, size);
    await shot("inbox-status");
    await groupInboxBy(page, "projects");
    await shot("inbox-project");
    const devices = await page.evaluate(() => window.__layoutModules.app.App.devices.map(({ id, name }) => ({ id, name })));
    const names = devices.map(({ name }) => name);
    await expectChips(page, ".conversation-heading", names);

    const heading = page.locator(`[data-inbox-group="project:${AWAY}/docs"] .conversation-heading`);
    expect(await heading.getAttribute("aria-label")).toBe(`${LONG} · Laptop, 1 conversation`);
    if (size === PHONE) expect(await heading.locator("b").evaluate((name) => name.scrollWidth > name.clientWidth)).toBe(true);

    await nameDevices(page, devices.map((device) => device.id === AWAY ? { ...device, name: "Studio" } : device));
    await expect.poll(() => heading.locator(CHIP).textContent()).toBe("Studio");
    await nameDevices(page, devices.filter(({ id }) => id === HERE));
    await expect.poll(() => page.locator(`#inbox-list ${CHIP}`).count()).toBe(0);
    await nameDevices(page, devices);
    await expect.poll(() => heading.locator(CHIP).textContent()).toBe("Laptop");
    if (size === PHONE) await page.getByRole("button", { name: "Close Inbox" }).click();

    await openCenteredSearch(page);
    await shot("search");
    await searchTab(page, "Projects").click();
    await page.evaluate(() => document.getAnimations().forEach((animation) => animation.finish()));
    await expect.poll(() => searchTab(page, "Projects").getAttribute("aria-selected")).toBe("true");
    await shot("search-projects");
    await expectChips(page, ".global-search-results", names);
    const outline = (selected) => page.locator(`.global-search-results [aria-selected="${selected}"] ${CHIP}`).first()
      .evaluate((chip) => getComputedStyle(chip).borderTopColor);
    expect(await outline(true)).not.toBe(await outline(false));
    await page.keyboard.press("Escape");

    await page.locator('[data-select="agents"]').click();
    await page.locator(".tb-picker").waitFor();
    await shot("agents-menu");
    const hint = page.locator(".tb-picker .tb-filter");
    expect(await hint.getAttribute("aria-label")).toBe("Search agents and workspaces in Build · Workshop");
    const { words, room } = await hint.evaluate((field) => {
      const { font, ...style } = Object.fromEntries(["font", "paddingLeft", "paddingRight", "borderLeftWidth", "borderRightWidth"]
        .map((name) => [name, getComputedStyle(field)[name]]));
      const ruler = document.createElement("span");
      Object.assign(ruler.style, { position: "absolute", whiteSpace: "nowrap", font });
      ruler.textContent = field.placeholder;
      document.body.append(ruler);
      const words = ruler.getBoundingClientRect().width;
      ruler.remove();
      return { words, room: Object.values(style).reduce((left, edge) => left - parseFloat(edge), field.getBoundingClientRect().width) };
    });
    expect(words).toBeLessThanOrEqual(room);
  }, size);
}, 60_000);
