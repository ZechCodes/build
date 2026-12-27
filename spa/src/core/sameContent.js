/** Whether two cached values say the same thing. They are what the cache holds:
 *  plain objects, lists and the values in them. Anything else is the same only
 *  as itself. A symbol key, such as a row's freshness, is no content. */
export function sameContent(one, other) {
  if (Object.is(one, other)) return true;
  const kind = plainKind(one);
  if (!kind || kind !== plainKind(other)) return false;
  const keys = Object.keys(one);
  return keys.length === Object.keys(other).length
    && keys.every((key) => Object.hasOwn(other, key) && sameContent(one[key], other[key]));
}

function plainKind(value) {
  if (typeof value !== "object" || value === null) return null;
  if (Array.isArray(value)) return "list";
  // Nothing but the root behind it, whichever window it was made in.
  const root = Object.getPrototypeOf(value);
  return root === null || Object.getPrototypeOf(root) === null ? "object" : null;
}
