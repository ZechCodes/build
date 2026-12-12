import { writeBodyPages } from "../../../src/core/bodyPages.js";
import { scopeFor } from "../../../src/core/cacheScope.js";
import { writeCached } from "../../../src/core/localCache.js";
import { mountTaskReviewFiles, taskReviewFileAddress } from "../../../src/core/taskReviewFiles.js";
import { renderFilesTab } from "../../../src/views/files.js";

const deviceId = "fixture-device";
const path = "preview.html";
const { size, pageEnd, content_b64 } = await (await fetch("/html-preview-file")).json();
const file = {
  path, mime: "text/html", size, content_b64, editable: false, truncated: false,
};
const tree = { path: "", entries: [{ name: path, kind: "file", size: file.size }] };
const callRpc = async () => { throw new Error("The fixture reads cached files"); };

async function mountFiles() {
  const entityId = "fixture-run";
  await writeCached({ deviceId, entityId, kind: "tree", sub: "" }, tree);
  await writeCached({ deviceId, entityId, kind: "file", sub: path }, { file });
  renderFilesTab(document.querySelector("#files"), {
    scope: { run_id: entityId }, cacheScope: scopeFor(deviceId), openAt: { path }, callRpc,
  });
}

async function mountReview(id, paged) {
  const options = {
    deviceId, projectId: "fixture-project", taskId: "fixture-task", snapshot: { id: "fixture-snapshot" },
    directory: { id, is_git: true, status: "git", head: "abc" }, path, callRpc,
  };
  const head = taskReviewFileAddress(options, "task-review-file", path);
  await writeCached(taskReviewFileAddress(options, "task-review-tree"), tree);
  if (paged) {
    const of = "fixture-version";
    const bytes = atob(file.content_b64);
    await writeBodyPages(head, [[0, pageEnd], [pageEnd, file.size]].map(([offset, end]) => ({
      of, offset, end, total: file.size, body: btoa(bytes.slice(offset, end)),
    })));
    const { content_b64, ...metadata } = file;
    await writeCached(head, { file: { ...metadata, of, paged: true } });
  } else {
    await writeCached(head, { file });
  }
  mountTaskReviewFiles(document.getElementById(id), options);
}

await Promise.all([mountFiles(), mountReview("review", false), mountReview("review-paged", true)]);
