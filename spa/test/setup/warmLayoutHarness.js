// Pay Chromium's cold start and the first Vite request outside test budgets.
// Keep this browser for layout workers, which use fresh contexts per check.
import { launchLayoutBrowserServer, withLayoutPage } from "../browser/layoutHarness.mjs";

const WARM_UP_BUDGET_MS = 120_000;

export default async function warmLayoutHarness(project) {
  const browser = await launchLayoutBrowserServer();
  const browserEndpoint = browser.wsEndpoint();
  let timer;
  const hung = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`the layout harness did not start in ${WARM_UP_BUDGET_MS} ms`)), WARM_UP_BUDGET_MS);
  });
  try {
    await Promise.race([
      withLayoutPage(async ({ page }) => page.evaluate(() => document.readyState), { browserEndpoint }),
      hung,
    ]);
    project.provide("layoutBrowserEndpoint", browserEndpoint);
  } catch (error) {
    await browser.close();
    throw error;
  } finally {
    clearTimeout(timer);
  }
  return () => browser.close();
}
