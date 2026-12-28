// An answer is a projection of an alert. It never enters message storage,
// the read cursor, or the conversation sent to an agent.
import { actorName, isAsk, isDetached, mergeAlerts, resolutionDetail } from "./alertModel.js";
import { cachedAlerts, currentAlert, isResolving } from "./alertStore.js";
import { alertPlain } from "./alertText.js";
import { alertTarget } from "./alertTarget.js";
import { createArrivalMark } from "./arrivalMark.js";
import { chatMessageHeadHtml, chatSpeakerHtml, chatTimeHtml } from "./chatPresentation.js";
import { replyQuoteHtml } from "./replyQuote.js";
import { esc } from "./text.js";

function belongsTo({ source }, place) {
  if (!source || source.kind !== place.kind) return false;
  if (place.kind === "task") return source.task_id === place.taskId;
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
    .filter(alert => alert.state === "answered" && alert.resolution)
    .map(alert => answerRow(deviceId, alert))
    .sort((a, b) => a.time - b.time || a.key.localeCompare(b.key));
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

function answerBody({ alert, target }, question) {
  const { labels, text } = resolutionDetail(alert);
  const quote = replyQuoteHtml({ excerpt: question, target, label: `Go to question: ${question}` });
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
  const body = answerBody(row, question);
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
