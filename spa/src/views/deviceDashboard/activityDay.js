// One open day of the calendar: its commits, a page at a time, and the changes
// in whichever one the reader opened.

import { createFileFolds } from "../../core/diff.js";
import { pressedFold } from "../../core/diffRender.js";
import { keepFresh } from "../../core/projectDetails/keepFresh.js";
import {
  dayAddress, dayCommits, patchAddress, readMoreOfDay, readPatch, refreshDay,
} from "../../core/projectDetails/records.js";
import { retainMarkup } from "../../core/retainedMarkup.js";
import { watchSettingsRecord } from "../../core/settingsRecords.js";
import { messageOf } from "../../core/text.js";
import { dayHtml } from "./activityMarkup.js";

const AWAY = "The device can’t be reached right now.";
const wentWrong = ({ answered, error }) => (answered ? null : error ? messageOf(error) : AWAY);

/** `sources()` names the project's sources as last read. */
export function mountDay(host, place, day, { sources, onClose, focus }) {
  const paint = retainMarkup(host);
  let disposed = false;
  let commits = null;
  let error = null;
  let reading = false;
  let opened = null; // { hash, patch, error, folds, dispose }

  const sourceName = (id) => {
    const known = sources() || [];
    return known.length > 1 ? known.find((source) => source.id === id)?.name : null;
  };
  const repaint = () => {
    if (disposed) return;
    paint(dayHtml(day, commits, {
      error, reading, sourceName, open: opened?.hash, patch: opened?.patch, patchError: opened?.error, folds: opened?.folds,
    }));
  };

  const watched = watchSettingsRecord(dayAddress(place, day), (value) => {
    commits = dayCommits(value, day);
    repaint();
  });
  const fresh = keepFresh(async () => {
    const outcome = await refreshDay(place, day);
    error = outcome.error && !commits ? messageOf(outcome.error) : null;
    repaint();
    return outcome;
  });

  const readMore = async () => {
    if (reading) return;
    reading = true;
    repaint();
    error = wentWrong(await readMoreOfDay(place, day, commits));
    reading = false;
    repaint();
  };

  const closeCommit = () => {
    opened?.dispose();
    opened = null;
  };
  const openCommit = (commit) => {
    const mine = { hash: commit.hash, patch: null, error: null, folds: createFileFolds(repaint) };
    let asked = false;
    const record = watchSettingsRecord(patchAddress(place, commit.hash), async (value) => {
      mine.patch = value || null;
      repaint();
      if (value || asked) return;
      asked = true;
      mine.error = wentWrong(await readPatch(place, commit));
      repaint();
    });
    mine.dispose = record.dispose;
    opened = mine;
    repaint();
  };
  const pressCommit = (hash) => {
    const wasOpen = opened?.hash === hash;
    closeCommit();
    if (wasOpen) repaint();
    else openCommit(commits.commits.find((commit) => commit.hash === hash));
  };

  const onClick = (event) => {
    if (opened && event.target.closest(".pa-patch")) return void pressedFold(event.target, opened.folds);
    const button = event.target.closest("button");
    if (!button) return;
    if (button.matches("[data-commit]")) pressCommit(button.dataset.commit);
    else if (button.matches("[data-more]")) void readMore();
    else if (button.matches("[data-retry]")) retry();
    else if (button.matches("[data-close-day]")) onClose();
  };
  const retry = () => {
    error = null;
    repaint();
    fresh.now();
  };

  host.addEventListener("click", onClick);
  repaint();
  if (focus) host.querySelector("[data-day-title]").focus();
  return {
    dispose() {
      disposed = true;
      host.removeEventListener("click", onClick);
      watched.dispose();
      fresh.dispose();
      closeCommit();
      host.replaceChildren();
    },
  };
}
