// Answers paint from alerts or from the user's reply saved on a Build notice.
// Neither changes the read cursor or adds a message to agent delivery.
import { actorName, isAsk, isDetached, mergeAlerts, resolutionDetail } from "./alertModel.js";
import { cachedAlerts, currentAlert, isResolving } from "./alertStore.js";
import { alertSourceHref } from "./alertSource.js";
import { alertPlain } from "./alertText.js";
import { alertTarget } from "./alertTarget.js";
import { createArrivalMark } from "./arrivalMark.js";
import { chatMessageHeadHtml, chatSpeakerHtml, chatTimeHtml } from "./chatPresentation.js";
import { replyQuoteHtml } from "./replyQuote.js";
import { esc } from "./text.js";

function belongsTo({ source, raised_by: raiser }, place) {
  if (!source) return false;
  if (place.kind === "task") return source.kind === "task" && source.task_id === place.taskId;
  if (source.kind === "task") return raiser?.kind === "agent" && raiser.agent_id === place.agentId;
  if (source.kind !== place.kind) return false;
  return source.agent_id === place.agentId && (!place.entityId || source.entity_id === place.entityId);
}

function answerRow(deviceId, alert) {
  const at = alert.resolution.at || "";
  const source = isDetached(alert) ? null : alertTarget(alert);
  return {
    key: `answer-${alert.id}`, alert, deviceId, at, time: at ? Date.parse(at) : Infinity,
    pending: !at && isResolving(deviceId, alert.id),
    target: source?.sequence || source?.commentId,
  };
}

// A loaded message can hold a resolution older than the device's bounded
// cache. Conversely the cache can hold an answer before its source is paged in.
export function answerRows(deviceId, place, embeddedAlerts) {
  const alerts = mergeAlerts(cachedAlerts(deviceId), embeddedAlerts);
  return Object.values(alerts).filter(alert => isAsk(alert) && belongsTo(alert, place))
    .map(alert => currentAlert(deviceId, alert))
    .filter(alert => alert?.state === "answered" && alert.resolution)
    .filter(alert => place.kind !== "agent" || alert.source.kind !== "task" || alert.resolution.by.kind === "user")
    .map(alert => answerRow(deviceId, alert))
    .sort((a, b) => a.time - b.time || a.key.localeCompare(b.key));
}

// The alert cache is bounded. A newer bridge saves just the facts needed
// for this reply on the notice, separate from the instructions in its body.
function savedAnswer({ deviceId, projectId }, saved) {
  const { id, task_id, number, comment_id, question, at, labels, text } = saved;
  const alert = {
    id, text: question, place: { project_id: projectId },
    source: { kind: "task", task_id, number, comment_id },
    resolution: { by: { kind: "user" }, at },
  };
  return { ...answerRow(deviceId, alert), detail: { labels, text } };
}

// Older bridges saved the exact comment they quoted. Only use the wording
// to distinguish an ending from a routing notice quoting the same comment.
// Both the author and every word of the reply come from the cached alert.
function olderAnswer(message, byComment) {
  const [source] = message.comment_sources || [];
  if (!source || !/^Your ask on #[^\n]+ was answered by the user\.\n/.test(message.body)) return null;
  const row = byComment.get(source.comment_id);
  return row?.alert.source.task_id === source.task_id ? row : null;
}

export function threadAnswers(items, place) {
  const answerNotices = new Map();
  if (!place?.agentId || !items.length) return { answers: [], answerNotices };
  const { deviceId, agentId, entityId } = place;
  const rows = answerRows(deviceId, { kind: "agent", agentId, entityId }, items.map(item => item.data?.alert));
  const byComment = new Map(rows.filter(row => row.alert.source.comment_id).map(row => [row.alert.source.comment_id, row]));
  const savedIds = new Set();
  for (const item of items) {
    const message = item.data;
    if (!message?.from_build) continue;
    const saved = message.task_ask_answer;
    const row = saved ? savedAnswer(place, saved) : olderAnswer(message, byComment);
    if (!row) continue;
    answerNotices.set(item, row);
    savedIds.add(row.alert.id);
  }
  return { answers: rows.filter(row => !savedIds.has(row.alert.id)), answerNotices };
}

// Preserve the order of real entries, including ties. At the same instant
// show the message before its answer. Pending writes follow all dated rows.
export function interleaveAnswers(entries, answers, stamp, render) {
  if (!answers.length) return entries;
  const drawn = [];
  let next = 0;
  for (const entry of entries) {
    const at = Date.parse(stamp(entry));
    while (next < answers.length && answers[next].time < at) drawn.push(render(answers[next++]));
    drawn.push(entry);
  }
  for (; next < answers.length; next++) drawn.push(render(answers[next]));
  return drawn;
}

function answerQuote({ alert, deviceId, target }, question, tag) {
  if (tag === "div" && alert.source.kind === "task") {
    const author = `#${alert.source.number}`;
    const href = target && alert.place?.project_id && alertSourceHref(deviceId, alert);
    return replyQuoteHtml({ author, excerpt: question, href, label: `Go to question on ${author}: ${question}` });
  }
  return replyQuoteHtml({ excerpt: question, target, label: `Go to question: ${question}` });
}

function answerBody(row, question, tag) {
  const { labels, text } = row.detail || resolutionDetail(row.alert);
  const quote = answerQuote(row, question, tag);
  const choices = labels.map(label => `<div class="alert-answer-option"><span aria-hidden="true">✓</span>${esc(label)}</div>`).join("");
  return `<div class="alert-answer-body">${quote}${choices}${text ? `<div class="alert-answer-text">${esc(text)}</div>` : ""}</div>`;
}

export function answerRowHtml(row, { agentLabels, tag, now, nameOf }) {
  const { alert, at, pending } = row;
  const question = alertPlain(row.deviceId, alert);
  const by = alert.resolution.by;
  const mine = by.kind === "user";
  const who = mine ? "You" : nameOf?.(by) || actorName(by, id => agentLabels?.[id]);
  const name = `${who} answered`;
  const label = mine ? "Your answer" : `Answer from ${who}`;
  const attrs = `data-alert-answer="${esc(alert.id)}" data-answer-source="${esc(alert.source.kind)}"
    data-source-id="${esc(alert.source.agent_id || alert.source.task_id)}" tabindex="-1" aria-label="${esc(label)} to: ${esc(question)}"`;
  const timeHtml = pending ? '<span class="chat-time" role="status">Sending…</span>' : chatTimeHtml(at, now);
  const badge = '<span class="chat-avatar alert-answer-badge" aria-hidden="true">?</span>';
  const body = answerBody(row, question, tag);
  if (tag === "li") {
    return `<li class="alert-answer task-chat-item has-head" ${attrs}><div class="task-comment-card">
      <div class="task-entry-head"><div class="task-comment-author">${badge}<strong class="task-actor-name">${esc(name)}</strong></div>${timeHtml}</div>
      ${body}</div></li>`;
  }
  const speaker = chatSpeakerHtml(badge + chatMessageHeadHtml({ name, timeHtml }));
  return `<div class="alert-answer chat-msg" role="article" ${attrs}>${speaker}${body}</div>`;
}

// Let the surface's existing history loader handle the original message.
// The return trip only needs the drawn answer, even after loading older pages.
export function wireAnswerJumps(root, goTo, surface) {
  const arrival = createArrivalMark("alert-answer-target");
  function showAnswer(id) {
    const row = [...root.querySelectorAll("[data-alert-answer]")].find(el => el.dataset.alertAnswer === id);
    if (row?.dataset.answerSource !== surface) return;
    row.focus({ preventScroll: true });
    row.scrollIntoView?.({ block: "center" });
    arrival.show(row);
  }
  function press(event) {
    const summary = event.target.closest("[data-answer-jump]");
    if (summary) return showAnswer(summary.dataset.answerJump);
    const quote = event.target.closest("[data-quote-jump]");
    const answer = quote?.closest("[data-alert-answer]");
    if (answer?.dataset.answerSource !== surface) return;
    const { answerSource: kind, sourceId: id } = answer.dataset;
    const target = quote.dataset.quoteJump;
    void goTo(kind === "task" ? { kind, id, commentId: target } : { kind, id, sequence: Number(target) });
  }
  root.addEventListener("click", press);
  return () => {
    root.removeEventListener("click", press);
    arrival.clear();
  };
}
