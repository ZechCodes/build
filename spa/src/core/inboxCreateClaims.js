// Which agent creates a tab is running now.
//
// Every tab reads the same saved creates, and one that is still waiting looks
// the same in storage as one that went away. A browser lock tells them apart:
// the browser drops it when its page ends. It keeps a running create out of
// another tab's form. What may be sent is decided by the ledger
// (core/inboxAgentLedger.js), so a browser without locks is as safe.

const LOCK_PREFIX = "build:inbox-create:";

const browserLocks = () => globalThis.navigator?.locks;

const unlocked = () => {};

/** Take the create for this page. Answers how to let it go, or null while
 *  another form or tab holds it. */
export function claimCreate(creationId) {
  const locks = browserLocks();
  if (!locks) return Promise.resolve(unlocked);
  return new Promise((resolve, reject) => {
    locks.request(`${LOCK_PREFIX}${creationId}`, { ifAvailable: true }, (lock) => {
      if (!lock) return resolve(null);
      return new Promise((release) => { resolve(release); });
    }).catch(reject);
  });
}

/** The creation ids some tab is finishing now. */
export async function claimedCreates() {
  const { held = [] } = await browserLocks()?.query().catch(() => ({})) || {};
  return new Set(held.filter(({ name }) => name.startsWith(LOCK_PREFIX)).map(({ name }) => name.slice(LOCK_PREFIX.length)));
}
