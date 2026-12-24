// Where a project's page stands in its routes and tabs (#410). A page's tab is
// named `page:<id>`, so it can never be taken for a face the app has itself.

export const PAGE_TAB = "page";
const PREFIX = `${PAGE_TAB}:`;

export const pageTabId = (pageId) => `${PREFIX}${pageId}`;

/** The tab a project route stands on. */
export const tabIdOf = ({ tab, pageId }) => (tab === PAGE_TAB && pageId ? pageTabId(pageId) : tab);

/** The part of a project route a tab stands for. */
export const placeOfTab = (id) => (id.startsWith(PREFIX)
  ? { tab: PAGE_TAB, pageId: id.slice(PREFIX.length) } : { tab: id, pageId: undefined });
