import { loadBrowserModules, mountLayout } from "./layoutHarness.mjs";

const MODULES = {
  thread: "src/core/thread.js",
  pages: "src/core/threadAttachmentPages.js",
  bodies: "src/core/taskAttachmentBodies.js",
  taskRender: "src/core/trackerTaskRender.js",
  timeline: "src/core/trackerTimeline.js",
  copy: "src/core/copyControls.js",
};
export const ATTACHMENT_DOWNLOAD_MODULES = Object.values(MODULES);

const styles = (basePath) => `@import url("${basePath}src/styles/tasks.css");
  body{display:block;margin:0;overflow:auto}
  #surface{height:100vh;width:100vw;max-width:none;overflow:auto;box-sizing:border-box}`;

/**
 * Post `files` as one chat message or one task comment, drawn and wired by the
 * production modules over a stand-in bridge that answers in byte ranges.
 * `window.__reads` lists every read. A path in `window.__held` is not answered
 * until `window.__release(path)`, and one in `window.__failing` is refused, in
 * the words `window.__refusals[path]` gives. `preserveDocument` keeps the page
 * as it was served, with its policy.
 */
export async function mountPostedAttachments(page, basePath, surface, files, { theme = "dark", preserveDocument = false } = {}) {
  await mountLayout(page, '<main class="task-surface" id="surface"></main>', { basePath, styles: styles(basePath), preserveDocument });
  await loadBrowserModules(page, MODULES, basePath, { strictPolicy: preserveDocument });
  await page.evaluate(({ surface, files, theme }) => {
    document.documentElement.dataset.theme = theme;
    const { thread, pages, bodies, taskRender, timeline, copy } = window.__layoutModules;
    const host = document.querySelector("#surface");
    const attachments = files.map(({ content, ...descriptor }) => descriptor);
    const waiting = new Map();
    window.__reads = [];
    window.__held = new Set();
    window.__failing = new Set();
    window.__refusals = {};
    window.__release = (path) => {
      window.__held.delete(path);
      waiting.get(path)?.forEach((answer) => answer());
      waiting.delete(path);
    };
    const call = async (_method, { path, offset = 0, length }) => {
      window.__reads.push({ path, offset });
      if (window.__held.has(path)) {
        await new Promise((answer) => waiting.set(path, [...(waiting.get(path) || []), answer]));
      }
      if (window.__failing.has(path)) throw new Error(window.__refusals[path] || "The file could not be read");
      const file = files.find((one) => one.path === path);
      const bytes = Uint8Array.fromBase64
        ? Uint8Array.fromBase64(file.content)
        : Uint8Array.from(atob(file.content), (char) => char.charCodeAt(0));
      let binary = "";
      const range = bytes.subarray(offset, length ? offset + length : undefined);
      for (let at = 0; at < range.length; at += 32768) binary += String.fromCharCode(...range.subarray(at, at + 32768));
      return { path, offset, mime: file.mime, size: bytes.length, content_b64: btoa(binary) };
    };
    const state = thread.createThreadState();

    const surfaces = {
      chat() {
        host.innerHTML = thread.threadHtml({ items: [{
          type: "message",
          data: { role: "agent", sequence: 1, body: "Before, after and a voice note.", created_at: "2026-12-20T12:00:00Z", attachments },
        }] }, { threadState: state });
        return (path, how) => pages.fetchThreadAttachment(call, "entity-1", path, true, {}, how);
      },
      "task comment"() {
        host.innerHTML = taskRender.taskPageHtml({
          id: "task-353", project_id: "p", number: 353, title: "Add Download to attachment previews", body: "",
          state: "open", status: "in_review", labels: [], priority: "medium", assignee: null,
          links: { workspace_ids: [], branches: [], commits: [], conversation_ids: [], parent_task_id: null },
          created_by: { kind: "user" }, created_at: "2026-12-20T12:00:00Z", updated_at: "2026-12-20T12:00:00Z", attachments: [],
        }, {
          rows: timeline.timelineRows([{
            type: "comment", id: "tc-1", task_id: "task-353", author: { kind: "user" },
            body: "Before, after and a voice note.", refs: [], created_at: "2026-12-20T12:00:00Z", attachments,
          }]),
          unreadFrom: null, columns: [{ id: "in_review", name: "In review" }], agentLabels: {}, agentProviders: {},
          projectName: "Build", links: [], watch: null, draft: "", labelsDraft: "", busy: false, sending: false,
          attachable: false, hasFiles: false,
        });
        return bodies.createTaskAttachmentBodies({ deviceId: "download-device", taskId: "task-353", call }).load;
      },
    };
    const load = surfaces[surface]();
    copy.installCopyControls();
    window.__wire = () => thread.wireThreadAttachments(host, load, state);
  }, { surface, files, theme });
}

/** Wire the tiles, which starts their thumbnails loading. */
export const wirePosted = (page, { held = [] } = {}) => page.evaluate((held) => {
  held.forEach((path) => window.__held.add(path));
  window.__wire();
}, held);
