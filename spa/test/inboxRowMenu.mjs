/** Press an Inbox row's Stop watching button, as the reader does. */
export function turnOffWatch(row) {
  row.querySelector('[data-row-action="unwatch"]').click();
}
