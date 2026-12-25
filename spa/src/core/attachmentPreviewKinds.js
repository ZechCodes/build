// What an attachment opens as in the preview, or null for one that only
// downloads (#582).
//
// The bridge sends HTML, and any file it could not vouch for, as
// `application/octet-stream`, so the name decides where the type says nothing.
// A type that is sure of itself wins: a zip named `notes.txt` is a zip. A name
// is only a claim, and the view that opens the file checks it against the bytes.
//
// Pure: no DOM.

import { attachmentKind, extensionOf } from "./composer.js";
import { isDotenvPath } from "./secrets.js";

const MEDIA = /^(image|video)\//;
const PDF = "application/pdf";

/** Types that say no more than "text" or "bytes". */
const OPEN_TO_ITS_NAME = /^$|^text\/|^application\/(octet-stream|json|xml|javascript|x-javascript|ecmascript|typescript|x-sh|x-shellscript|yaml|x-yaml|toml|sql)$/;

const BY_EXTENSION = new Map([
  ["md", "markdown"], ["markdown", "markdown"],
  ["html", "html"], ["htm", "html"],
  ["csv", "text"], ["tsv", "text"],
  ["pdf", "pdf"],
  // Left as the download they are: a drawing the bridge did not vouch for, and
  // documents nothing here can read whatever a text icon suggests.
  ...["svg", "doc", "docx", "rtf", "odt", "xls", "xlsx", "ods", "numbers"].map((extension) => [extension, null]),
]);

const BY_TYPE = new Map([["text/markdown", "markdown"], ["text/html", "html"]]);

const CODE_NAMES = new Set(["dockerfile", "makefile", "containerfile", "justfile", "gemfile", "rakefile", "procfile", "jenkinsfile"]);

const READ_AS = { code: "code", text: "text" };

const typeOf = (mime) => String(mime || "").split(";")[0].trim().toLowerCase();
const lastSegment = (path) => String(path || "").split(/[\\/]/).at(-1);

/** One of pdf, markdown, html, code and text, or null. */
function documentKind(name, type) {
  if (type === PDF) return "pdf";
  if (!OPEN_TO_ITS_NAME.test(type) || isDotenvPath(name)) return null;
  const extension = extensionOf(name);
  if (BY_EXTENSION.has(extension)) return BY_EXTENSION.get(extension);
  if (BY_TYPE.has(type)) return BY_TYPE.get(type);
  if (CODE_NAMES.has(name.toLowerCase())) return "code";
  return READ_AS[attachmentKind(name, type)] || null;
}

/** What the preview shows this attachment as, or null. */
export function previewKind({ name, path, mime }) {
  const type = typeOf(mime);
  const media = MEDIA.exec(type);
  return media ? media[1] : documentKind(lastSegment(name || path), type);
}
