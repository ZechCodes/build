// Loads the app and the rail's modules for the chat fixtures.

import { loadBrowserModules } from "./layoutHarness.mjs";

export function chatOverviewModuleGroups(extra = {}) {
  return [{ app: "src/app.js" }, {
    rail: "src/core/agentRail.js",
    cache: "src/core/localCache.js",
    feed: "src/core/taskFeed.js",
    merge: "src/core/feedMerge.js",
    ...extra,
  }];
}

/** The app first, and alone: its module graph has a cycle that only resolves
 *  when the app is the entry, and a parallel import that reaches the cycle
 *  from the rail's side first fails on a binding still in its dead zone. */
export async function loadChatOverviewModules(page, basePath, extra = {}) {
  const [app, overview] = chatOverviewModuleGroups(extra);
  await loadBrowserModules(page, app, basePath);
  await page.evaluate(() => { window.__appModule = window.__layoutModules.app; delete window.__layoutModules; });
  await loadBrowserModules(page, overview, basePath);
  await page.evaluate(() => { window.__layoutModules.app = window.__appModule; });
}
