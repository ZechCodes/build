// Files of each kind the preview reads, and the parts of the preview they are
// looked for in (#582).

export const file = (name, mime, content) => {
  const bytes = Buffer.from(content);
  return { path: `/store/${name}`, name, mime, size: bytes.length, content: bytes.toString("base64") };
};

export const PLAN = file("release-plan.md", "text/markdown", `# Release plan

Ship the previews on **Saturday**, once each check is green.

- [x] Markdown, HTML, code and text
- [ ] PDF

| Step | Owner |
| --- | --- |
| Review | Zech |
| Roll | Build |

\`\`\`js
const ready = checks.every((check) => check.passed);
\`\`\`

See [the notes](./notes.md) and ![the board](./board.png).

${"The preview reads like any other document in Build. ".repeat(40)}
`);
export const PAGE = file("report.html", "application/octet-stream", `<!doctype html><title>Report</title>
<style>body{font:16px sans-serif;margin:24px;background:#fff;color:#222}h1{color:#2456a6}</style>
<h1 id="marker">Coverage report</h1><p>Every module is over the line.</p>
<table border="1" cellpadding="8"><tr><th>Module</th><th>Lines</th></tr><tr><td>Preview</td><td>98%</td></tr></table>`);
export const CODE = file("server.py", "text/plain", `import asyncio\n\n\n${Array.from({ length: 120 }, (_, at) =>
  `async def handler_${at}(request, *, retries=${at}):\n    return await respond(request, "handled by number ${at}", retries)`).join("\n\n")}\n`);
export const LOG = file("verification.log", "text/plain", Array.from({ length: 200 }, (_, at) =>
  `12:00:${String(at % 60).padStart(2, "0")} check ${at} passed after reading the whole of its input from the cache`).join("\n"));
export const FILES = [PLAN, PAGE, CODE, LOG];

export const SCREENS = [
  { screen: "phone", width: 390, height: 844, hasTouch: true },
  { screen: "desktop", width: 1440, height: 900, hasTouch: false },
];

export const parts = (page) => {
  page.setDefaultTimeout(10_000);
  const dialog = page.locator(".thread-lightbox");
  return {
    dialog,
    body: dialog.locator(".attachment-document-body"),
    next: dialog.getByRole("button", { name: "Next attachment" }),
    open: (name) => page.getByRole("button", { name: `Open ${name}` }),
    tab: (name) => dialog.getByRole("tab", { name }),
  };
};

/** Drawn, and past the dialog's reveal. A table's edges animate with its
 *  scroller rather than with time, so they never finish. */
export const settled = async (page) => {
  await page.locator(".attachment-document").waitFor();
  await page.waitForFunction(() => document.getAnimations()
    .every((one) => one.timeline !== document.timeline || one.playState !== "running"));
};
