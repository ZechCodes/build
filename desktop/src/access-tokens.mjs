/** The app's access token and the one it just replaced.
 *
 * A routine refresh keeps the replaced token until it expires, so a bridge
 * connection can prove it belongs to the same sign-in. Every other change
 * hands back the tokens that must be logged out. */
export function createAccessTokens({ now = () => Date.now() } = {}) {
  let current = null;
  let previous = null;
  const live = (token) => (token && now() < token.expires ? token : null);
  const values = (...tokens) => tokens.filter(Boolean).map(({ value }) => value);

  return {
    get current() { return current?.value ?? null; },
    get previous() { return live(previous)?.value ?? null; },
    /** Returns the abandoned tokens, newest first. */
    replace(value, lifetimeSeconds, { routine }) {
      if (current?.value === value) return [];
      const replaced = current;
      const older = live(previous);
      current = { value, expires: now() + lifetimeSeconds * 1000 };
      const keep = routine && live(replaced) && !older;
      previous = keep ? replaced : null;
      return keep ? [] : values(replaced, older);
    },
    abandon() {
      const abandoned = values(current, live(previous));
      current = previous = null;
      return abandoned;
    },
  };
}
