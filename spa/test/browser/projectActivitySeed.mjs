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
    app.App.devices = [{ id: deviceId, name: "This computer" }];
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

/** The width and gutters the device dashboard gives a feature. */
const PAGE = '<div style="max-width:60rem;padding:16px"><section id="page"></section></div>';

/** The project page painted from the cache alone, with a year of commits, one
 *  open day and a partial disk measurement. No device is involved. */
export async function mountProjectActivityPage(page, basePath, { theme = "light", day = null } = {}) {
  await page.clock.setFixedTime(new Date(`${TODAY}T15:00:00`));
  await page.emulateMedia({ reducedMotion: "reduce" });
  await mountLayout(page, PAGE, { basePath, styles: "body{display:block;overflow:auto}" });
  await loadBrowserModules(page, modules, basePath);
  await seedWork(page);
  await page.evaluate(async ({ TODAY, theme, day }) => {
    const { view, cache, records, days, support, theme: themes } = window.__layoutModules;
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
    window.changes = [];
    window.projectView = view.mountProjectActivity(document.querySelector("#page"), {
      ...place, day, onDayChange: (next) => window.changes.push(next ?? null),
    });
  }, { TODAY, theme, day });
  await page.locator(".pa-total").waitFor();
  await page.locator('.pa-cell button[data-shade="4"]').first().waitFor();
  if (day) await page.locator(".pa-commit").first().waitFor();
}
