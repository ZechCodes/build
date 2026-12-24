// A project's pages as faces of its navigation (#410).

import { ICON_BOOK, ICON_CALENDAR, ICON_CHART, ICON_FILE_TEXT, ICON_IMAGES, ICON_LIST } from "../icons.js";
import { pageTabId } from "./route.js";

/** The icons a page may ask for by name. A page never brings its own markup. */
const ICONS = new Map([
  ["images", ICON_IMAGES], ["calendar", ICON_CALENDAR], ["chart", ICON_CHART],
  ["list", ICON_LIST], ["book", ICON_BOOK],
]);

/** One tab for each page of a project's library. */
export const pageTabs = (library) => (library?.pages ?? []).map(({ id, title, icon }) => ({
  id: pageTabId(id), label: title, icon: ICONS.get(icon) ?? ICON_FILE_TEXT,
}));
