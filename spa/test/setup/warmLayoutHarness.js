// Pay Chromium's cold start and the first Vite request outside test budgets.
import { openLayoutSession } from "../browser/layoutHarness.mjs";

const WARM_UP_BUDGET_MS = 120_000;

export default async function warmLayoutHarness() {
  let timer;
  let session;
  let expired = false;
  const hung = new Promise((_, reject) => {
    timer = setTimeout(() => {
      expired = true;
      reject(new Error(`the layout harness did not start in ${WARM_UP_BUDGET_MS} ms`));
    }, WARM_UP_BUDGET_MS);
  });
  async function warm() {
    const opened = await openLayoutSession();
    if (expired) return opened.close();
    session = opened;
    await session.withPage(({ page }) => page.evaluate(() => document.readyState));
  }
  try {
    await Promise.race([warm(), hung]);
  } finally {
    clearTimeout(timer);
    await session?.close();
  }
}
