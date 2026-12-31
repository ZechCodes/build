// A project's page as a face of the project (#410). It paints from the cached
// library and the cached document, so a page stands while its device is away.

import { esc } from "../text.js";
import { pageActions } from "./actions.js";
import { pageFiles, pageFolder } from "./files.js";
import { mountPageToolbar } from "./toolbar.js";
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
 * navigates. Returns `{ feedMoved, dispose }`.
 */
export function mountProjectPage(host, { place, pageId, name, project, feed, workspaces, go }) {
  let library = null;
  let held = null;
  let shown = null;
  const listed = () => library?.pages.find(({ id }) => id === pageId);

  function clear() {
    shown?.reads.abort();
    shown?.stopFiles();
    shown?.toolbar.dispose();
    shown?.frame.dispose();
    shown = null;
  }

  function say(html) {
    clear();
    host.innerHTML = html;
  }

  function show(page) {
    if (!held) return;
    // A new library entry can arrive before its document. Never hand a
    // previous version the new one's workspace or source files.
    const source = held.source ?? (held.version === page.version ? page.source : null);
    const folder = pageFolder(place, source ?? {}, workspaces?.(), name());
    const key = JSON.stringify([held.version, folder.scope]);
    if (shown?.key === key) return shown.toolbar.setName(folder.name);
    clear();
    host.replaceChildren();
    const files = pageFiles(folder);
    const reads = new AbortController();
    const actions = pageActions({ place, pageId, project, feed, go, signal: reads.signal,
      anchor: () => shown?.frame.focusReturn,
      isListed: (id, version) => library?.assets.find((asset) => asset.id === id)
        ?.versions.some((entry) => entry.version === version.version && entry.sha256 === version.sha256),
    });
    let stop;
    const watchFiles = enabled => {
      stop?.();
      stop = enabled ? files.onChange(path => frame.send("file", path)) : null;
    };
    const frame = mountPageFrame(host, {
      title: page.title, html: held.html,
      answer: pageMethods({ library: () => library, actions, files, watchFiles, pressed: () => frame.pressed() }),
      starting: () => ({ theme: pageTheme(host.ownerDocument), project: { name: name() } }),
    });
    const toolbar = mountPageToolbar(host, { page, document: held, scopeName: folder.name, files });
    shown = { key, frame, toolbar, reads, actions, stopFiles: () => watchFiles(false) };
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
      shown?.actions.libraryChanged();
      paint();
      if (before && !sameAssets(before, next)) shown?.frame.send("assets", publicAssets(next));
    }),
    followPage(place, pageId, (next) => { held = next; paint(); }),
    followPageTheme((theme) => shown?.frame.send("theme", theme), host.ownerDocument),
  ];
  return {
    feedMoved: paint,
    dispose() {
      stops.forEach((stop) => stop());
      clear();
      host.replaceChildren();
    },
  };
}
