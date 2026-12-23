// The commit calendar and one day's commits, as markup.

import { commitsByDay, dayOf, readingCovers, shadeOf, startOfDay } from "../../core/projectDetails/days.js";
import { endsUnsure } from "../../core/projectDetails/records.js";
import { parseDiff } from "../../core/diff.js";
import { diffStackHtml } from "../../core/diffRender.js";
import { clockTime, esc } from "../../core/text.js";

const DAYS_PER_WEEK = 7;
const SHADES = [0, 1, 2, 3, 4];

const format = (options) => {
  const formatter = new Intl.DateTimeFormat(undefined, options);
  return (day) => formatter.format(startOfDay(day));
};
export const longDay = format({ weekday: "long", year: "numeric", month: "long", day: "numeric" });
const shortDay = format({ year: "numeric", month: "short", day: "numeric" });
const monthName = format({ month: "short" });
const weekdayName = format({ weekday: "short" });

export const commitsText = (count) => `${count} ${count === 1 ? "commit" : "commits"}`;

/** What the calendar shows: each day's count, or null where nothing has been
 *  read, and what they add up to. */
export function calendarModel(days, reading, today) {
  const counts = commitsByDay(reading?.buckets);
  const cells = days.map((day) => ({
    day,
    future: day > today,
    commits: readingCovers(reading, day) ? counts.get(day) || 0 : null,
    incomplete: Boolean(reading?.partial),
  }));
  const known = cells.filter((cell) => !cell.future && cell.commits !== null);
  return {
    cells,
    today,
    incomplete: Boolean(reading?.partial),
    read: known.length > 0,
    total: known.reduce((sum, cell) => sum + cell.commits, 0),
    busiest: Math.max(0, ...known.map((cell) => cell.commits)),
    activeDays: known.filter((cell) => cell.commits > 0),
  };
}

/** A count from an incomplete history is only what was found. */
function countText({ commits, incomplete }) {
  if (commits === null) return "Not read yet";
  if (!commits) return incomplete ? "No commits found, history incomplete" : "No commits";
  return incomplete ? `At least ${commitsText(commits)}` : commitsText(commits);
}
export const cellText = (cell) => `${countText(cell)}, ${longDay(cell.day)}`;

function shadeName({ commits, incomplete }, busiest) {
  if (commits === null) return "none";
  return incomplete && !commits ? "incomplete" : shadeOf(commits, busiest);
}

function cellHtml(cell, { focusDay, openDay, busiest, today }) {
  if (cell.future) return `<span role="gridcell" class="pa-cell" data-future aria-hidden="true"></span>`;
  return `<span role="gridcell" class="pa-cell" aria-selected="${cell.day === openDay}"><button type="button" data-day="${cell.day}" data-shade="${shadeName(cell, busiest)}"
    tabindex="${cell.day === focusDay ? 0 : -1}" aria-label="${esc(cellText(cell))}"${cell.day === today ? ' aria-current="date"' : ""}></button></span>`;
}

/** A month is named over the first week that holds its first day. */
function monthsHtml(cells) {
  const labels = [];
  for (let week = 0; week * DAYS_PER_WEEK < cells.length; week += 1) {
    const first = cells.slice(week * DAYS_PER_WEEK, (week + 1) * DAYS_PER_WEEK).find((cell) => cell.day.endsWith("-01"));
    if (first) labels.push(`<span style="grid-column:${week + 2}">${esc(monthName(first.day))}</span>`);
  }
  return `<div class="pa-months" aria-hidden="true">${labels.join("")}</div>`;
}

function gridHtml(model, state) {
  const rows = Array.from({ length: DAYS_PER_WEEK }, (_, weekday) => {
    const cells = model.cells.filter((_cell, index) => index % DAYS_PER_WEEK === weekday);
    const name = weekdayName(cells[0].day);
    return `<div role="row"><span role="rowheader" class="pa-weekday" data-shown="${weekday % 2 === 1}">${esc(name)}</span>${
      cells.map((cell) => cellHtml(cell, { ...state, ...model })).join("")}</div>`;
  });
  return `<div class="pa-grid" role="grid" aria-label="Commits per day" aria-describedby="pa-keys" style="--pa-weeks:${model.cells.length / DAYS_PER_WEEK}">
    ${monthsHtml(model.cells)}${rows.join("")}</div>
    <p id="pa-keys" class="pa-hidden">Arrow keys move by day and week. Page Up and Page Down change the dates. Enter opens a day.</p>`;
}

const legendHtml = ({ incomplete }) => `<div class="pa-legend" aria-hidden="true">${
  incomplete ? '<i data-shade="incomplete"></i><span>Incomplete</span>' : ""}<span>Fewer</span>${
  SHADES.slice(incomplete ? 1 : 0).map((shade) => `<i data-shade="${shade}"></i>`).join("")}<span>More</span></div>`;

const tableHtml = (model) => `<details class="pa-table"><summary>Show as a table</summary>${
  model.activeDays.length
    ? `<table><thead><tr><th scope="col">Day</th><th scope="col">Commits</th></tr></thead><tbody>${
      [...model.activeDays].reverse().map((cell) =>
        `<tr><th scope="row"><button type="button" class="pa-link" data-open-day="${cell.day}">${esc(longDay(cell.day))}</button></th><td>${cell.commits}</td></tr>`).join("")}</tbody></table>`
    : `<p>No commits ${model.incomplete ? "found " : ""}in these dates.</p>`}${
  model.incomplete ? "<p>Some history couldn’t be read. Days not listed may have commits, and counts may be low.</p>" : ""}</details>`;

const SOURCE_NOTES = Object.freeze({
  not_tracked: "not tracked, because it isn’t a Git folder",
  unavailable: "couldn’t be read",
  partial: "read in part, so commits may be missing",
});

function sourcesHtml(sources) {
  if (!sources || (sources.length < 2 && sources.every((source) => source.status === "ok"))) return "";
  const rows = sources.map((source) => {
    const note = SOURCE_NOTES[source.status];
    return `<li><span>${esc(source.name)}</span> <small>${esc(note || commitsText(source.commits))}</small></li>`;
  });
  return `<details class="pa-sources"${sources.some((source) => source.status !== "ok") ? " open" : ""}><summary>Sources, over the 52 weeks read</summary><ul>${rows.join("")}</ul></details>`;
}

const COUNTING = `<details class="pa-about"><summary>What is counted</summary><ul>
  <li>Commits on any local branch of the project’s sources, on the day they were written. Merges and remote branches are left out.</li>
  <li>A commit on several branches counts once. A rebased commit counts again while a branch still holds the old copy.</li>
  <li>Days are in this browser’s time zone.</li></ul></details>`;

function summaryText(model) {
  if (!model.read) return "No reading yet";
  const days = model.activeDays.length;
  return `${commitsText(model.total)} on local branches, on ${days} ${days === 1 ? "day" : "days"}`;
}

export function calendarHtml({ days, reading, today, focusDay, openDay, window, ageText, outdated }) {
  const model = calendarModel(days, reading, today);
  const last = days.at(-1) > today ? today : days.at(-1);
  return `<h2 id="pa-activity-title">Activity</h2>
    <div class="pa-bar">
      <p><strong>${esc(summaryText(model))}</strong>${reading?.partial ? ' <span class="pa-flag">Partial</span>' : ""}<br>
        <small>${esc(shortDay(days[0]))} – ${esc(shortDay(last))}${ageText ? ` · ${esc(ageText)}` : ""}</small></p>
      <div class="pa-pager"><button type="button" class="btn mini" data-window="${window + 1}">Earlier</button>
        <button type="button" class="btn mini" data-window="${window - 1}"${window ? "" : " disabled"}>Later</button></div>
    </div>
    ${outdated ? "<p>Update the bridge to see activity.</p>" : ""}
    ${gridHtml(model, { focusDay, openDay })}
    <div class="pa-under"><p class="pa-readout" data-readout></p>${legendHtml(model)}</div>
    ${tableHtml(model)}${sourcesHtml(reading?.sources)}${COUNTING}`;
}

function patchHtml(patch, error, folds) {
  if (patch) {
    const cut = patch.truncated ? "<p>This commit is too large to show here in full.</p>" : "";
    return `${cut}${diffStackHtml(parseDiff(patch.patch || ""), { folds })}`;
  }
  return `<p>${esc(error || "The changes haven’t been read yet.")}</p>`;
}

function commitHtml(commit, { open, patch, patchError, folds, sourceName }) {
  const shown = open === commit.hash;
  const where = sourceName(commit.source_id);
  return `<li data-patch-key="${esc(commit.hash)}"><button type="button" class="pa-commit" data-commit="${esc(commit.hash)}" aria-expanded="${shown}">
      <span>${esc(commit.subject || "(no message)")}</span>
      <small><code>${esc(commit.short)}</code> · ${esc(commit.author)} · ${esc(clockTime(Date.parse(commit.authored_at)))}${where ? ` · ${esc(where)}` : ""}</small>
    </button>${shown ? `<div class="pa-patch">${patchHtml(patch, patchError, folds)}</div>` : ""}</li>`;
}

function commitListHtml(record, state) {
  if (!record.commits.length) return `<p>${record.partial ? "No commits found." : "No commits on this day."}</p>`;
  const label = record.next_cursor ? "Show more commits" : endsUnsure(record) ? "Check for more commits" : null;
  const more = label
    ? `<button type="button" class="btn" data-more${state.reading ? " disabled" : ""}>${state.reading ? "Loading…" : label}</button>` : "";
  return `<ol class="pa-commits">${record.commits.map((commit) => commitHtml(commit, state)).join("")}</ol>${more}`;
}

/** `record` is the day's commits as cached, or null before they were read. */
export function dayHtml(day, record, state) {
  const body = record ? commitListHtml(record, state) : `<p>${state.error ? "" : "These commits haven’t been read yet."}</p>`;
  return `<div class="pa-day-head"><h3 tabindex="-1" data-day-title>${esc(longDay(day))}</h3>
      <button type="button" class="btn mini" data-close-day>Close</button></div>
    ${record?.partial ? "<p>Some history couldn’t be read, so commits may be missing.</p>" : ""}
    ${body}
    ${state.error ? `<p role="alert">${esc(state.error)} <button type="button" class="btn mini" data-retry>Try again</button></p>` : ""}`;
}

export const todayNow = () => dayOf(Date.now());
