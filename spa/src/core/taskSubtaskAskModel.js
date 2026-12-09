import { firstLine } from "./activityDigest.js";
import { ATTENTION_REASONS, attentionReasonLabel, unreadAsks } from "./trackerAttentionModel.js";
import { actorName } from "./trackerLineWords.js";

function askPreview(task, detail, { askedOnly, reviewSupport, reading }) {
  const ask = unreadAsks(task, detail, askedOnly, reviewSupport).at(-1);
  if (!ask) return "";
  const excerpt = firstLine(ask.body).trim();
  if (excerpt) return excerpt;
  const author = actorName(ask.author || ask.actor, {
    ...reading, identities: { ...task.identities, ...detail.task?.identities, ...detail.timeline_identities },
  });
  return author ? `Asked by ${author}` : "";
}

/** A summary supplies the title and reason. A cached timeline can say what
 *  was asked, including when an assignment and a mention are both present. */
export function subtaskAsk(task, reasons, detail, options) {
  const labels = reasons.length ? reasons.map(attentionReasonLabel) : ["Needs your attention"];
  const hasRequest = reasons.includes(ATTENTION_REASONS.inbox);
  const preview = hasRequest ? askPreview(task, detail, options) : "";
  return { task, labels, preview, hasRequest };
}
