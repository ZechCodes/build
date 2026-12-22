// One tab at a time finishes an agent create.
//
// Every tab reads the same saved creates, and a tab that is still waiting looks
// the same in storage as one that went away. A browser lock tells them apart:
// the browser drops it when its page ends. The bridge knows a repeated creation
// id only within one roster, so two tabs finishing one create in different
// places would make two agents.
//
// A browser without locks keeps the creation id's protection alone.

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
