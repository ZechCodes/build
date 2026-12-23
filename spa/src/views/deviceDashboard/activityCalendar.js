// The commit calendar: one page of weeks, as many as the page has room for.

import { deviceMethodSupport, onDeviceMethodSupportChanged, readDeviceMethodSupport } from "../../core/deviceMethodSupport.js";
import { addDays, isDay, pageOfWindow, windowDays, windowOfDay } from "../../core/projectDetails/days.js";
import { keepFresh } from "../../core/projectDetails/keepFresh.js";
import { activityAddress, refreshActivity } from "../../core/projectDetails/records.js";
import { retainMarkup } from "../../core/retainedMarkup.js";
import { watchSettingsRecord } from "../../core/settingsRecords.js";
import { humanAge } from "../../core/text.js";
import { watchTimeUpdates } from "../../core/timeUpdates.js";
import { mountDay } from "./activityDay.js";
import { calendarHtml, todayNow } from "./activityMarkup.js";

/** The windows by the width they need. Each divides the 52 weeks one request
 *  answers for. */
const WEEKS_BY_WIDTH = [[780, 52], [520, 26]];
const NARROWEST = 13;
const weeksFor = (width) => WEEKS_BY_WIDTH.find(([needed]) => width >= needed)?.[1] || NARROWEST;

const STEPS = Object.freeze({ ArrowLeft: -7, ArrowRight: 7, ArrowUp: -1, ArrowDown: 1 });

const ageText = (reading) => (reading ? `Read ${humanAge((Date.now() - Date.parse(reading.now)) / 1000)}` : "");

export function mountActivityCalendar(host, place, { day, onDayChange }) {
  host.setAttribute("aria-labelledby", "pa-activity-title");
  const calendar = host.appendChild(document.createElement("div"));
  const dayHost = host.appendChild(document.createElement("div"));
  dayHost.className = "pa-day";
  const paint = retainMarkup(calendar);

  let weeks = weeksFor(host.clientWidth);
  let today = todayNow();
  let openDay = isDay(day) && day <= today ? day : null;
  let focusDay = openDay || today;
  let window = windowOfDay(today, weeks, focusDay);
  let reading = null;
  let record = null;
  let dayPart = null;

  const readout = (text) => { calendar.querySelector("[data-readout]").textContent = text; };
  const buttonOf = (wanted) => calendar.querySelector(`button[data-day="${wanted}"]`);
  const repaint = () => {
    const outdated = deviceMethodSupport(place.deviceId, "project.activity") === false;
    paint(calendarHtml({
      days: windowDays(today, weeks, window), reading, today, focusDay, openDay, window, ageText: ageText(reading), outdated,
    }));
  };

  const fresh = keepFresh(() => refreshActivity(place, today, pageOfWindow(weeks, window)));

  /** Stand on the record that holds the window shown. */
  const watchPage = () => {
    const page = pageOfWindow(weeks, window);
    if (record?.page === page) return;
    record?.dispose();
    reading = null;
    const watched = watchSettingsRecord(activityAddress(place, page), (value) => {
      reading = value || null;
      repaint();
    });
    record = { page, dispose: watched.dispose };
    fresh.now();
  };

  const showWindow = (next) => {
    window = next;
    const shown = windowDays(today, weeks, window).filter((candidate) => candidate <= today);
    if (!shown.includes(focusDay)) focusDay = shown.includes(openDay) ? openDay : shown.at(-1);
    watchPage();
    repaint();
  };

  const moveFocus = (next) => {
    focusDay = next > today ? today : next;
    showWindow(windowOfDay(today, weeks, focusDay));
    buttonOf(focusDay).focus();
  };

  const showDay = (next, { focus = false } = {}) => {
    dayPart?.dispose();
    openDay = next;
    dayPart = next ? mountDay(dayHost, place, next, { sources: () => reading?.sources, onClose: () => pressDay(null), focus }) : null;
  };

  /** The reader opened a day, or closed the one standing. */
  function pressDay(next) {
    const closed = openDay;
    if (next === closed) return;
    showDay(next, { focus: Boolean(next) });
    if (next) focusDay = next;
    showWindow(windowOfDay(today, weeks, next || closed));
    if (!next) buttonOf(closed)?.focus();
    onDayChange(next || undefined);
  }

  const onClick = (event) => {
    const button = event.target.closest("button");
    if (!button) return;
    const { day: cell, openDay: row, window: turned } = button.dataset;
    if (cell) pressDay(cell === openDay ? null : cell);
    else if (row) pressDay(row);
    else if (turned) showWindow(Number(turned));
  };

  const pagedDay = (key) => addDays(focusDay, (key === "PageUp" ? -7 : 7) * weeks);
  const onKeydown = (event) => {
    if (!event.target.matches("button[data-day]") || event.ctrlKey || event.metaKey || event.altKey) return;
    const step = STEPS[event.key];
    const next = step ? addDays(focusDay, step) : /^Page(Up|Down)$/.test(event.key) ? pagedDay(event.key) : null;
    if (!next) return;
    event.preventDefault();
    moveFocus(next);
  };

  const describe = (event) => {
    const button = event.target.closest?.("button[data-day]");
    if (button) readout(button.getAttribute("aria-label"));
  };
  const onFocus = (event) => {
    describe(event);
    const { day: focused } = event.target.dataset;
    if (!focused || focused === focusDay) return;
    focusDay = focused;
    repaint();
  };

  calendar.addEventListener("click", onClick);
  calendar.addEventListener("keydown", onKeydown);
  calendar.addEventListener("focusin", onFocus);
  calendar.addEventListener("pointerover", describe);

  repaint();
  watchPage();
  if (openDay) showDay(openDay);

  const resized = new ResizeObserver(() => {
    const next = weeksFor(host.clientWidth);
    if (!host.clientWidth || next === weeks) return;
    const anchor = windowDays(today, weeks, window).findLast((candidate) => candidate <= today);
    weeks = next;
    showWindow(windowOfDay(today, weeks, anchor));
  });
  resized.observe(host);

  const clock = watchTimeUpdates(() => {
    const now = todayNow();
    if (now !== today) {
      today = now;
      fresh.now();
    }
    repaint();
  });
  const support = onDeviceMethodSupportChanged((deviceId) => { if (deviceId === place.deviceId) repaint(); });
  void readDeviceMethodSupport(place.deviceId);

  return {
    dispose() {
      record.dispose();
      dayPart?.dispose();
      fresh.dispose();
      resized.disconnect();
      clock.dispose();
      support();
    },
  };
}
