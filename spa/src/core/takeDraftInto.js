/** Put text that came from elsewhere into a reply box without moving the
 *  reader: the field's own scroll stays, and the caret stays beside the words
 *  it was in, also when a send that failed puts its text back above them. */
export function takeDraftInto(field, draft) {
  const { selectionStart: start, selectionEnd: end, scrollTop, value } = field;
  const above = value && draft.endsWith(value) ? draft.length - value.length : 0;
  field.value = draft;
  if (field.ownerDocument.activeElement === field && typeof start === "number") {
    field.setSelectionRange(Math.min(start + above, draft.length), Math.min(end + above, draft.length));
  }
  field.scrollTop = scrollTop;
}
