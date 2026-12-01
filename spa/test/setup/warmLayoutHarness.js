// Pay Chromium's cold start and the first Vite request outside test budgets.
import { withLayoutPage } from "../browser/layoutHarness.mjs";

const WARM_UP_BUDGET_MS = 120_000;

export default async function warmLayoutHarness() {
  let timer;
  const hung = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`the layout harness did not start in ${WARM_UP_BUDGET_MS} ms`)), WARM_UP_BUDGET_MS);
  });
  try {
    await Promise.race([
      withLayoutPage(({ page }) => page.evaluate(() => document.readyState)),
      hung,
    ]);
  } finally {
    clearTimeout(timer);
  }
}
