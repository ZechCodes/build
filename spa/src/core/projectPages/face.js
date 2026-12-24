// A project's page as a face of the project (#410). It paints from the cached
// library and the cached document, so a page stands while its device is away.

import { esc } from "../text.js";
import { pageActions } from "./actions.js";
import { mountPageFrame } from "./frame.js";
import { PAGE_API, pageMethods, publicAssets } from "./methods.js";
import { followPageTheme, pageTheme } from "./pageTheme.js";
import { followPage, watchLibrary } from "./records.js";

const sayHtml = (title, words) => `<div class="empty"><h2>${esc(title)}</h2><p>${esc(words)}</p></div>`;
const GONE = sayHtml("This page is gone", "It was removed from the project. Its assets are still kept.");
const NEWER = sayHtml("Update Build to open this page", "It was made for a newer version of Build.");

const sameAssets = (one, other) => JSON.stringify(one?.assets) === JSON.stringify(other?.assets);

/**
 * Show page `pageId` of `place` in `host`. `name()` is the project's name,
 * `project()` and `feed()` are what a request is filed with, and `go(route)`
 * navigates. Returns `{ dispose }`.
 */
export function mountProjectPage(host, { place, pageId, name, project, feed, go }) {
  let library = null;
  let held = null;
  let shown = null; // { version, frame } of the document on screen
  const window = host.ownerDocument.defaultView;
  const frameElement = () => host.querySelector("iframe");
  // A press anywhere in the app activates this window, so activation alone
  // would let a page act on the press that opened it. A press on the page also
  // puts the focus in its frame, which the page cannot take for itself.
  const pressed = () => Boolean(window.navigator.userActivation?.isActive)
    && frameElement() !== null && host.ownerDocument.activeElement === frameElement();
  const answer = pageMethods({
    library: () => library,
    actions: pageActions({ place, pageId, project, feed, go, anchor: frameElement }),
    pressed,
  });
  const listed = () => library?.pages.find(({ id }) => id === pageId);

  function clear() {
    shown?.frame.dispose();
    shown = null;
  }

  function say(html) {
    clear();
    host.innerHTML = html;
  }

  function show(page) {
    if (!held || shown?.version === held.version) return;
    clear();
    host.replaceChildren();
    shown = { version: held.version, frame: mountPageFrame(host, {
      title: page.title, html: held.html, answer,
      starting: () => ({ theme: pageTheme(host.ownerDocument), project: { name: name() } }),
    }) };
  }

  function paint() {
    if (!library) return;
    const page = listed();
    if (!page) say(GONE);
    else if (page.api > PAGE_API) say(NEWER);
    else show(page);
  }

  const stops = [
    watchLibrary(place, (next) => {
      const before = library;
      library = next;
      paint();
      if (before && !sameAssets(before, next)) shown?.frame.send("assets", publicAssets(next));
    }),
    followPage(place, pageId, (next) => { held = next; paint(); }),
    followPageTheme((theme) => shown?.frame.send("theme", theme), host.ownerDocument),
  ];
  return {
    dispose() {
      stops.forEach((stop) => stop());
      clear();
      host.replaceChildren();
    },
  };
}
