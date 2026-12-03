const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Identity comes from the authenticated document, never storage or the URL.
 * A development shell or signed-out page has no authority over pending writes. */
export function authenticatedAccountId() {
  const value = globalThis.document?.querySelector('meta[name="build-account-id"]')?.content;
  return UUID.test(value || "") ? value.toLowerCase() : null;
}
