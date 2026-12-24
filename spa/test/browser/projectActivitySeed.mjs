import { readFileSync } from "node:fs";
import { loadBrowserModules, mountLayout } from "./layoutHarness.mjs";

export const TODAY = "2026-10-14";
const modules = {
  view: "src/views/deviceDashboard/projectActivity.js", cache: "src/core/localCache.js",
  records: "src/core/projectDetails/records.js", days: "src/core/projectDetails/days.js",
  support: "src/core/deviceMethodSupport.js", theme: "src/core/theme.js",
  app: "src/appState.js", feed: "src/core/taskFeed.js",
};

/** The feed's records: one project with two open workspaces, one agent at work. */
async function seedWork(page) {
  await page.evaluate(async () => {
    const { app, cache, feed } = window.__layoutModules;
    const deviceId = "device";
    const projectKey = `${deviceId}/project`;
    const now = Date.now();
    app.App.devices = [{ id: deviceId, name: "This computer", fingerprint: "AABBCCDD", status: "offline" }];
    const projects = [{ id: "project", project_id: "project", name: "Bookshop", entity_id: "project-run", projectKey, deviceId }];
    const workspaces = ["Shelf search", "Checkout redesign"].map((name, index) => ({
      id: `w${index}`, name, project_id: "project", deviceId, projectKey, workspaceKey: `${deviceId}/w${index}`, entity_id: `w${index}-run`,
      status: "ready", managed: true, directories: [{ id: "source", source_id: "source", is_git: true }],
      session_started_ms: now - 3_600_000, last_activity_ms: now - 60_000,
    }));
    const items = workspaces.map((workspace, index) => ({
      kind: "branch", project_id: "project", projectKey, deviceId, run_id: workspace.entity_id,
      session_started_ms: now - 3_600_000, last_activity_ms: now - 60_000,
      agents: [{ id: `agent-${index}`, watched: true, working: index === 0, unread_count: 0 }],
    }));
    const address = (kind) => ({ deviceId, entityId: "", kind });
    await cache.writeCached(cache.DEVICES_ADDRESS, app.App.devices);
    await cache.writeCached(address("projects"), projects);
    await cache.writeCached(address("workspaces"), workspaces);
    await cache.writeCached(address("feed"), { items, runs: items, projects, workspaces });
    await feed.startFeed();
  });
}

const APP = readFileSync(new URL("../../index.html", import.meta.url), "utf8")
  .match(/<body>([\s\S]*)<\/body>/)[1].replace(/<script\b[^>]*>[\s\S]*?<\/script>/g, "");
/** The width and gutters the device dashboard gives a feature. */
const PAGE = '<div style="max-width:60rem;padding:16px"><section id="page"></section></div>';

/** `markup` with the project's records in the cache: a year of commits, one
 *  day's list and a partial disk measurement. No device is involved. */
async function openSeeded(page, basePath, { theme, markup, styles, added }) {
  await page.clock.setFixedTime(new Date(`${TODAY}T15:00:00`));
  await page.emulateMedia({ reducedMotion: "reduce" });
  await mountLayout(page, markup, { basePath, styles });
  await loadBrowserModules(page, { ...modules, ...added }, basePath);
  await seedWork(page);
  await page.evaluate(async ({ TODAY, theme }) => {
    const { cache, records, days, support, theme: themes } = window.__layoutModules;
    themes.applyTheme(theme);
    const place = { deviceId: "device", projectId: "project" };
    await support.rememberDeviceMethodSupport("device", ["project.activity", "project.activity_commits", "project.disk", "project.measure_disk"]);
    const now = Date.now();
    const at = (hoursAgo) => new Date(now - hoursAgo * 3_600_000).toISOString();
    const range = days.pageRange(TODAY, 0);
    const commitsOn = (date, index) => {
      if (date === TODAY) return 3; // the three the open day lists
      return (index * 7919) % 13 > 5 ? (index * 31) % 17 : 0;
    };
    const buckets = days.windowDays(TODAY, 52, 0).filter((date) => date <= TODAY)
      .map((date, index) => ({ at: new Date(`${date}T12:00:00`).toISOString(), commits: commitsOn(date, index) }))
      .filter((bucket) => bucket.commits);
    const total = buckets.reduce((sum, bucket) => sum + bucket.commits, 0);
    await cache.writeCached(records.activityAddress(place, 0), {
      ...range, now: at(0.1), revision: "r", bucket_minutes: 15, partial: true, buckets,
      total,
      sources: [
        { id: "a", name: "bookshop", path: "/a", status: "ok", commits: total, branches: 9 },
        { id: "b", name: "design-notes", path: "/b", status: "not_tracked", commits: 0, branches: 0 },
        { id: "c", name: "shared-tools", path: "/c", status: "unavailable", commits: 0, branches: 0 },
      ],
    });
    await cache.writeCached(records.dayAddress(place, TODAY), {
      ...days.daysRange(TODAY), revision: "r", partial: false, next_cursor: null,
      commits: ["Keep the last size when a drive is away", "Name shared storage apart from the total",
        "Use_one_very_long_unbroken_subject_that_has_to_wrap_somewhere_on_a_narrow_phone_screen_without_overflow"].map((subject, index) => ({
        hash: `${index}`.repeat(40), short: `${index}`.repeat(7), subject, author: "Ada Lovelace", authored_at: at(index + 1), source_id: "a", source_path: "/a",
      })),
    });
    const item = (id, kind, name, gib, over) => ({
      id, kind, name, status: "ok", bytes: gib === null ? null : Math.round(gib * 1024 ** 3), measured_at: at(2), unreadable: 0, ...over,
    });
    await cache.writeCached(records.diskAddress(place), {
      state: "idle", read_at: now, measurement: {
        measured_at: at(2), partial: true, drive_unavailable: true, total_bytes: Math.round(18.7 * 1024 ** 3),
        items: [
          item("source:a", "source", "bookshop", 4.1), item("workspace:1", "workspace", "Shelf search", 11.4),
          item("workspace:2", "workspace", "Checkout redesign", 3.2, { status: "drive_unavailable", measured_at: at(24 * 9) }),
          item("source:c", "source", "shared-tools", null, { status: "unavailable", measured_at: null }),
        ],
        shared: [{ ...item("git", "git_data", "bookshop history", 1.3), projects: [{ id: "project", name: "Bookshop" }, { id: "p2", name: "Bookshop admin" }] }],
      },
    });
  }, { TODAY, theme });
}

/** The project's part of the page on its own, telling `window.changes` its days. */
export async function mountProjectActivityPage(page, basePath, { theme = "light", day = null } = {}) {
  await openSeeded(page, basePath, { theme, markup: PAGE, styles: "body{display:block;overflow:auto}" });
  await page.evaluate((day) => {
    window.changes = [];
    window.projectView = window.__layoutModules.view.mountProjectActivity(document.querySelector("#page"), {
      deviceId: "device", projectId: "project", day, onDayChange: (next) => window.changes.push(next ?? null),
    });
  }, day);
  await page.locator(".pa-total").waitFor();
  await page.locator('.pa-cell button[data-shade="4"]').first().waitFor();
  if (day) await page.locator(".pa-commit").first().waitFor();
}

/** The app itself at `hash`, its device away unless `beforeApp` connects one.
 *  `added` is the modules that takes. */
export async function openProjectDashboard(page, basePath, { theme = "light", hash, added = {}, beforeApp = null }) {
  page.setDefaultTimeout(15_000);
  await page.route("**/api/devices", (route) => route.fulfill({ json: { devices: [] } }));
  await openSeeded(page, basePath, {
    theme, markup: APP, styles: "",
    added: { router: "src/app.js", rail: "src/core/inboxShell.js", toolbar: "src/core/toolbar.js", settings: "src/core/settingsRecords.js", ...added },
  });
  await beforeApp?.();
  await page.evaluate(async (hash) => {
    const { app, cache, rail, router, settings, toolbar } = window.__layoutModules;
    await cache.writeCached(settings.deviceProjectsAddress("device"), [
      { project_id: "project", name: "Bookshop", path: "/home/dev/bookshop", base_branch: "main", isolation_effective: "worktree", is_git: true },
    ]);
    history.replaceState(null, "", hash);
    router.initRouter();
    app.App.gated = false;
    rail.initInboxRail();
    toolbar.initToolbar();
    router.render();
  }, hash);
}
