/** Turn Watch off from an Inbox row's menu, as the reader does. */
export function turnOffWatch(row) {
  row.querySelector("[data-row-menu]").click();
  document.querySelector('.inbox-row-menu [data-action="unwatch"]').click();
}
