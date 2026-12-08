export async function browserSinkContains(page, needle) {
  return page.evaluate(async (value) => {
    const held = [document.documentElement.outerHTML, ...Object.values(localStorage), ...Object.values(sessionStorage), JSON.stringify(window.qualificationBroadcast ?? [])];
    for (const name of await caches.keys()) {
      const cache = await caches.open(name);
      for (const request of await cache.keys()) held.push(await (await cache.match(request)).text());
    }
    for (const { name } of await indexedDB.databases()) {
      const database = await new Promise((resolve, reject) => {
        const request = indexedDB.open(name);
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      for (const store of database.objectStoreNames) {
        const transaction = database.transaction(store, "readonly");
        held.push(JSON.stringify(await new Promise((resolve, reject) => {
          const request = transaction.objectStore(store).getAll();
          request.onsuccess = () => resolve(request.result);
          request.onerror = () => reject(request.error);
        })));
      }
      database.close();
    }
    return held.some((entry) => String(entry).includes(value));
  }, needle);
}
