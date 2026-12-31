import { ICON_CLOCK } from "./icons.js";
import { keepFocusOnMenuBackground, keepMenuFocus } from "./menuButtonFocus.js";

const presets = [
  ["none", "No expiry"], ["3600", "1 hour"], ["86400", "1 day"], ["604800", "7 days"], ["custom", "Custom"],
];
const expiryError = () => new Error("Choose an expiry from 1 minute to 30 days.");

export function secretTtlSeconds(choice, customSeconds) {
  if (choice === "none") return null;
  const input = String(choice === "custom" ? customSeconds : choice).trim();
  const seconds = Number(input);
  if (String(seconds) !== input || !Number.isSafeInteger(seconds) || seconds < 60 || seconds > 2_592_000) {
    throw expiryError();
  }
  return seconds;
}

export const secretExpiryButtonHtml = (suffix) => `
  <button type="button" class="iconbtn secret-expiry-clock" data-expiry-clock aria-label="Expiry: No expiry"
    aria-expanded="false" aria-controls="secret-expiry-options${suffix} secret-expiry-custom${suffix}">${ICON_CLOCK}</button>`;

export function secretExpiryOptionsHtml(suffix) {
  return `<div class="secret-expiry-options" id="secret-expiry-options${suffix}" data-expiry-options hidden>
    ${presets.map(([value, label]) => `<button type="button" class="btn" data-expiry-choice="${value}" aria-pressed="${value === "none"}">${label}</button>`).join("")}
  </div>
  <div class="secret-expiry-custom" id="secret-expiry-custom${suffix}" data-expiry-custom hidden>
    <div class="secret-expiry-fields">
      <label>Date<input type="date" autocomplete="off" autocapitalize="off" data-expiry-date /></label>
      <label>Local time<input type="time" step="1" autocomplete="off" autocapitalize="off" data-expiry-time /></label>
      <label>Duration<input type="number" min="0" step="any" inputmode="decimal" autocomplete="off" autocapitalize="off" data-expiry-duration /></label>
      <label>Unit<select data-expiry-unit>
        <option value="86400">Days</option><option value="3600" selected>Hours</option><option value="60">Minutes</option>
      </select></label>
    </div>
    <div class="secret-expiry-custom-footer">
      <output data-expiry-preview></output>
      <button type="button" class="btn mini" data-expiry-back>Presets</button>
    </div>
  </div>`;
}

function localParts(timestamp) {
  const date = new Date(timestamp);
  const pad = value => String(value).padStart(2, "0");
  return [
    [date.getFullYear(), pad(date.getMonth() + 1), pad(date.getDate())].join("-"),
    [date.getHours(), date.getMinutes(), date.getSeconds()].map(pad).join(":"),
  ];
}

function localTimestamp(day, time) {
  if (!day || !time) return NaN;
  const withSeconds = time.length === 5 ? time + ":00" : time;
  const stamp = new Date(`${day}T${withSeconds}`).getTime();
  if (!Number.isFinite(stamp)) return NaN;
  const [actualDay, actualTime] = localParts(stamp);
  return actualDay === day && actualTime === withSeconds ? stamp : NaN;
}

const dateLabel = new Intl.DateTimeFormat(undefined, {
  month: "short", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit",
  second: "2-digit", timeZoneName: "short",
});

function durationLabel(seconds) {
  if (seconds === null) return "Invalid custom expiry";
  const parts = [];
  const days = Math.floor(seconds / 86400);
  if (days) parts.push(days === 1 ? "1 day" : `${days} days`);
  const hours = Math.floor(seconds / 3600) % 24;
  if (hours) parts.push(`${hours} hr`);
  const minutes = Math.floor(seconds / 60) % 60;
  if (minutes) parts.push(`${minutes} min`);
  if (seconds % 60) parts.push(`${seconds % 60} sec`);
  return parts.join(" ");
}

function wireCustomExpiry(row, onPreview) {
  const date = row.querySelector("[data-expiry-date]");
  const time = row.querySelector("[data-expiry-time]");
  const duration = row.querySelector("[data-expiry-duration]");
  const unit = row.querySelector("[data-expiry-unit]");
  let anchor, seconds;
  const deadline = () => anchor + seconds * 1000;
  const valid = () => {
    try { return secretTtlSeconds("custom", seconds); }
    catch { return null; }
  };
  const renderDuration = () => {
    duration.value = Number.isFinite(seconds) ? String(Number((seconds / Number(unit.value)).toFixed(12))) : "";
  };
  const renderDate = () => {
    [date.value, time.value] = valid() === null ? ["", ""] : localParts(deadline());
  };
  function preview() {
    const ttl = valid();
    const text = ttl === null ? expiryError().message : `Preview · ${dateLabel.format(deadline())}`;
    onPreview(text, durationLabel(ttl));
  }
  duration.oninput = () => {
    seconds = duration.value === "" ? NaN : Math.round(Number(duration.value) * Number(unit.value));
    renderDate();
    preview();
  };
  date.oninput = time.oninput = () => {
    const [heldDate, heldTime] = Number.isFinite(seconds) ? localParts(deadline()) : [];
    // A repeated wall time can refer to either side of a daylight saving fold.
    // Preserve an already displayed instant when the control emits it again.
    if (date.value !== heldDate || (time.value !== heldTime && time.value + ":00" !== heldTime)) {
      seconds = (localTimestamp(date.value, time.value) - anchor) / 1000;
    }
    renderDuration();
    preview();
  };
  unit.onchange = renderDuration;

  return {
    start(previousSeconds) {
      anchor = Math.floor(Date.now() / 1000) * 1000;
      seconds = previousSeconds ?? 3600;
      renderDate();
      renderDuration();
      preview();
    },
    read: () => secretTtlSeconds("custom", seconds),
    focus: () => date.focus(),
  };
}

export function wireSecretExpiry(row) {
  const clock = row.querySelector("[data-expiry-clock]");
  const menu = row.querySelector("[data-expiry-options]");
  const panel = row.querySelector("[data-expiry-custom]");
  const summary = row.querySelector("[data-expiry-summary]");
  const preview = row.querySelector("[data-expiry-preview]");
  let choice = "none", opened = null;

  function showSummary(label) {
    summary.textContent = label;
    clock.setAttribute("aria-label", `Expiry: ${label}`);
  }

  const custom = wireCustomExpiry(row, (text, label) => {
    preview.textContent = text;
    showSummary(label);
  });

  function show(next, restoreFocus = false) {
    opened = next;
    menu.hidden = next !== "presets";
    panel.hidden = next !== "custom";
    clock.setAttribute("aria-expanded", String(next !== null));
    if (next === "presets") menu.querySelector('[aria-pressed="true"]').focus();
    if (next === "custom") custom.focus();
    if (restoreFocus) clock.focus();
  }

  function choose(button) {
    const previous = choice;
    choice = button.dataset.expiryChoice;
    for (const option of menu.querySelectorAll("button")) option.setAttribute("aria-pressed", String(option === button));
    if (choice === "custom") {
      if (previous !== "custom") custom.start(secretTtlSeconds(previous));
      show("custom");
    } else {
      showSummary(button.textContent);
      show(null, true);
    }
  }

  clock.onclick = () => {
    if (opened) show(null, true);
    else show(choice === "custom" ? "custom" : "presets");
  };
  for (const button of menu.querySelectorAll("button")) button.onclick = () => choose(button);
  row.querySelector("[data-expiry-back]").onclick = () => show("presets");

  const inside = target => menu.contains(target) || panel.contains(target) || clock.contains(target);
  function dismiss(target, focus = false) {
    if (!opened || inside(target)) return false;
    show(null, focus);
    return true;
  }

  menu.addEventListener("pointerdown", keepFocusOnMenuBackground);
  panel.addEventListener("pointerdown", keepFocusOnMenuBackground);
  row.addEventListener("mousedown", event => {
    if (opened && inside(event.target)) keepMenuFocus(event);
  });
  row.addEventListener("focusout", event => {
    // A native picker may briefly leave the document without a related target.
    if (event.relatedTarget) dismiss(event.relatedTarget);
  });

  return {
    read: () => choice === "custom" ? custom.read() : secretTtlSeconds(choice),
    dismiss,
  };
}
