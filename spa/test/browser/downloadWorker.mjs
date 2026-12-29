import { readFileSync } from "node:fs";

export const downloadWorker = {
  name: "test-download-worker",
  configureServer(server) {
    server.middlewares.use("/app/sw.js", (_request, response) => {
      response.setHeader("Content-Type", "text/javascript");
      response.end(readFileSync("public/sw.js"));
    });
  },
};

// The layout harness normally handles every script request in Playwright.
// Let Chromium fetch and register the actual worker through the HTTP server.
export async function useDownloadWorker(page) {
  await page.context().unrouteAll({ behavior: "wait" });
  await page.evaluate(async () => {
    await navigator.serviceWorker.register("/app/sw.js", { scope: "/app/" });
    await navigator.serviceWorker.ready;
    window.showSaveFilePicker = undefined;
  });
  await page.waitForFunction(() => Boolean(navigator.serviceWorker.controller));
}
