import "../styles/taskReviewTimeline.css";
import { ICON_GIT_COMMIT, ICON_GIT_MERGE, ICON_FILE_CODE, ICON_HISTORY, ICON_REVIEW } from "./icons.js";
import { esc } from "./text.js";
import { hashFromRoute } from "./router.js";
import { ageHtml } from "./trackerChips.js";
import { actorIdentityHtml } from "./trackerIdentity.js";
import { diffRowsHtml } from "./diffRender.js";
import { isDotenvPath } from "./secrets.js";
import { langForPath } from "./highlight.js";
import { advisoryReviewHtml } from "./taskReviewOpinion.js";

export function reviewAnchorHtml(row, context) {
  const { anchor, key } = row;
  if (!anchor) return "";
  const lines = context.conversation?.snippets.get(key);
  const code = lines?.length ? diffRowsHtml(lines, langForPath(anchor.path), { maskDotenv: isDotenvPath(anchor.path) }) : "";
  const snippet = code ? `<div class="review-snippet"><table class="fsrc"><tbody>${code}</tbody></table></div>` : "";
  return `<div class="review-anchor">
    <button type="button" data-review-anchor="${esc(JSON.stringify(anchor))}" data-review-snippet="${esc(key)}">
      ${ICON_FILE_CODE}<span>${esc(anchor.path)}</span><span>${esc(anchor.side)} line ${esc(anchor.line)}</span>
    </button>${snippet}</div>`;
}

const actor = (who, context) => `<strong>${actorIdentityHtml(who, context, { icon: true })}</strong>`;
const line = (icon, content, stamp) => `<li class="review-history-line">${icon}<span>${content}</span>${stamp ? ageHtml(stamp) : ""}</li>`;

export function opinionPart(row, context, verdict, label) {
  return {
    name: `opinion:${row.key}`,
    html: `<li class="review-history-line" data-review-opinion="${esc(row.key)}">${ICON_REVIEW}
      <span>${actor(row.actor, context)} ${verdict} ${label} ${advisoryReviewHtml(row, context)}</span></li>`,
  };
}

function commitPart({ time, subject, oid, directoryId, revision }, context) {
  const review = { revision, directoryId, mode: "commit", commit: oid };
  const { deviceId, projectId, taskId } = context;
  const href = hashFromRoute({ name: "trackerTask", deviceId, projectId, taskId, review });
  const hash = `<code title="${esc(oid)}">${esc(oid.slice(0, 7))}</code>`;
  const target = context.reviewSupport?.commit ? `<a href="${esc(href)}">${hash}</a>` : hash;
  return {
    at: time * 1000,
    name: `commit:${directoryId}:${oid}`,
    html: `<li class="review-history-line">${ICON_GIT_COMMIT}<span>${esc(subject)}</span>${target}</li>`,
  };
}

function publicationPart(snapshot, context) {
  const title = `Revision ${esc(snapshot.number)}`;
  const who = snapshot.author ? `${actor(snapshot.author, context)} published ` : "";
  return {
    at: Date.parse(snapshot.created_at),
    name: `publication:${snapshot.id}`,
    html: line(ICON_HISTORY, `${who}<strong data-review-publication="${esc(snapshot.number)}">${title}</strong>`, snapshot.created_at),
  };
}

export function reviewHistoryParts(context) {
  const { snapshots = [], completion, pull_request } = context.review;
  const entries = snapshots.map(snapshot => publicationPart(snapshot, context));
  for (const commit of context.conversation?.commits || []) entries.push(commitPart(commit, context));
  if (completion && pull_request?.status === "merged") {
    entries.push({ name: "completion", at: Date.parse(completion.completed_at),
      html: line(ICON_GIT_MERGE, `${actor(completion.actor, context)} merged this review`, completion.completed_at) });
  }
  // Only order supplemental Git facts. Equal-time task entries must stay in
  // the server's stable (timestamp, id) order, even across a pagination gap.
  return entries.sort((a, b) => a.at - b.at);
}
