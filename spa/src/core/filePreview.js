// Pure file preview classification and HTML shared by live Files and reviews.
import { langForPath } from "./highlight.js";
import { sourceRowsHtml } from "./pagedFileView.js";
import { esc } from "./text.js";

const exactModes = new Map([
  ["text/markdown", "markdown"], ["text/html", "html"], ["image/svg+xml", "svg"],
  ["application/octet-stream", "binary"], ["application/pdf", "binary"],
]);
const prefixModes = [["image/", "image"], ["audio/", "audio"], ["video/", "video"]];
const wholeOnlyModes = new Set(["html", "svg", "image", "audio", "video"]);

/** The preview mode for a MIME hint and whether the answer was cut. */
export function previewModeFor(mime, truncated) {
  const base = exactModes.get(mime) || prefixModes.find(([prefix]) => (mime || "").startsWith(prefix))?.[1] || "source";
  return truncated && wholeOnlyModes.has(base) ? "toolarge" : base;
}

export const previewHasSourceToggle = (mode) => ["markdown", "html", "svg"].includes(mode);

export function decodeBase64Text(contentB64) {
  const bytes = Uint8Array.from(atob(contentB64 || ""), (character) => character.charCodeAt(0));
  return new TextDecoder().decode(bytes);
}

export function htmlPreviewHtml(contentB64) {
  return `<iframe class="fhtml" title="HTML preview" sandbox="allow-scripts" referrerpolicy="no-referrer" src="/app/static/html-preview-shell-v1.html" data-preview-html="${esc(contentB64)}"></iframe>`;
}

export function bindHtmlPreviews(host) {
  const window = host.ownerDocument.defaultView;
  const receive = ({ data, origin, ports, source }) => {
    if (data !== "build.html-preview-ready" || origin !== "null" || ports.length !== 1) return;
    const frame = [...host.querySelectorAll("iframe.fhtml[data-preview-html]")]
      .find((candidate) => candidate.contentWindow === source);
    if (!frame) return;
    const html = decodeBase64Text(frame.dataset.previewHtml);
    delete frame.dataset.previewHtml;
    ports[0].postMessage(html);
    ports[0].close();
  };
  window.addEventListener("message", receive);
  return () => window.removeEventListener("message", receive);
}

export function sourcePreviewHtml(path, text) {
  return `<div class="fsrc"><table>${sourceRowsHtml(text.split("\n"), langForPath(path))}</table></div>`;
}

export function mediaPreviewHtml(mode) {
  const tag = mode === "audio" ? "audio" : "video";
  const className = mode === "audio" ? "faudio" : "fvideo";
  return `<${tag} class="fmedia ${className}" controls preload="metadata"></${tag}>`;
}
