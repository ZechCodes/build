// A request a page opened (#410): the tracker's own composer over the page,
// starting on what the page suggested. The app writes the line that names the
// asset version, and the reader files the task. Each asset version, and each
// page's fresh request, has a draft of its own, so opening one never writes
// over another or over the project's ordinary New task draft.

import "../../styles/inboxCreate.css";
import { mountTaskPanel } from "../inboxCreateTaskPanel.js";
import { modalDialogHtml, openModal } from "../modal.js";
import { esc } from "../text.js";

const TITLE_ID = "page-request-title";

/** A name on one line of Markdown, with nothing in it read as markup. */
const plain = (name) => name.replace(/\s+/g, " ").replace(/[\\`*_[\]<>#@|~]/g, "\\$&");

const referenceTo = ({ asset, version }) => [
  `Asset: ${plain(asset.name)} (\`${asset.id}\`), version ${version.version}.`,
  `Publish the result with \`publish_asset\` and \`asset_id\` \`${asset.id}\`, so it becomes the next version.`,
].join("\n");

const NEW_ASSET = "Publish the result with `publish_asset`, so it is kept with the project's assets.";

/** The draft a request opens on, and the words that go in it while it is empty. */
export function requestStart({ pageId, about, asked }) {
  const reference = about ? referenceTo(about) : NEW_ASSET;
  return {
    sub: about ? `request:${about.asset.id}:v${about.version.version}` : `request:new:${pageId}`,
    title: asked.title || (about ? `Change ${about.asset.name}` : ""),
    body: `${asked.body}\n\n${reference}`,
  };
}

/** Task secrets are staged per project, for its one New task form. A request
 *  has a draft of its own beside that one, so it takes none. */
const NO_SECRETS = Object.freeze({
  attachable: () => false, open() {}, chipsHtml: () => "", wireChips() {}, wireStatus() {},
  pending: () => null, refused: () => null, busy: () => false, hasContent: () => false,
  submit: async () => null, discard: async () => {}, closeModal() {}, dispose() {},
});

let open = null;

/** Show the request over the page. A page that asks again while one is open
 *  gets that one. */
export function openRequestDialog({ project, feed, pageId, about, asked, go, anchor }) {
  if (open) return;
  const heading = about ? `Request changes to ${about.asset.name}` : "New request";
  let panel = null;
  const modal = openModal({
    dialogHtml: modalDialogHtml(`<h2 id="${TITLE_ID}" class="inbox-create-heading">${esc(heading)}</h2>
      <div data-request-panel></div>`, { className: "inbox-create", labelledBy: TITLE_ID }),
    trap: true,
    onClose() {
      open = null;
      panel.dispose();
    },
    restoreFocus: anchor,
  });
  open = modal;
  panel = mountTaskPanel(modal.body.querySelector("[data-request-panel]"), {
    project, options: feed, secretForm: NO_SECRETS, starting: requestStart({ pageId, about, asked }),
    finish: (route) => void modal.close().then(() => { if (route) go(route); }),
  });
}
