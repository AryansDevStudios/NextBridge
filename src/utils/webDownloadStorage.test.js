import assert from 'node:assert/strict';
import { test } from 'node:test';
import { deleteWebDownloadStorage, streamResponseToWebPdf } from './webDownloadStorage.js';

function createFakeIndexedDb(initialRecords) {
  const storeMap = new Map(Object.entries(initialRecords));
  let getCalls = 0;
  let readWriteTxCount = 0;

  const makeRequest = (executor) => {
    const req = { result: undefined, error: null, onsuccess: null, onerror: null };
    queueMicrotask(() => {
      try {
        req.result = executor();
        req.onsuccess?.({ target: req });
      } catch (err) {
        req.error = err;
        req.onerror?.({ target: req });
      }
    });
    return req;
  };

  return {
    get stats() {
      return { getCalls, readWriteTxCount, remainingKeys: Array.from(storeMap.keys()) };
    },
    open() {
      const fakeDb = {
        objectStoreNames: { contains: (name) => name === 'FileStorage' },
        close() {},
        transaction(_stores, mode) {
          if (mode === 'readwrite') readWriteTxCount += 1;
          const tx = { oncomplete: null, onerror: null, onabort: null };
          const pendingOps = [];
          const store = {
            indexNames: { contains: () => false },
            get() {
              getCalls += 1;
              throw new Error('deleteWebDownloadStorage must NEVER call store.get()!');
            },
            getAllKeys() {
              return makeRequest(() => Array.from(storeMap.keys()));
            },
            delete(key) {
              const req = makeRequest(() => storeMap.delete(key));
              pendingOps.push(req);
              return req;
            },
          };

          queueMicrotask(() => {
            Promise.resolve().then(() => tx.oncomplete?.());
          });

          return {
            ...tx,
            set oncomplete(fn) {
              tx.oncomplete = fn;
            },
            get oncomplete() {
              return tx.oncomplete;
            },
            objectStore: () => store,
          };
        },
      };

      const req = { result: fakeDb, onsuccess: null, onerror: null, onupgradeneeded: null };
      queueMicrotask(() => req.onsuccess?.({ target: req }));
      return req;
    },
  };
}

test('deleteWebDownloadStorage deletes all segment keys via getAllKeys in yielded batches without reading values', async () => {
  const initialRecords = {
    '/DATA/downloads/vid_1': { content: null },
    '/DATA/downloads/vid_2/segment_0.ts': { content: 'KEEP_ME' },
  };
  for (let i = 0; i < 95; i += 1) {
    initialRecords[`/DATA/downloads/vid_1/segment_${i}.ts`] = { content: `HUGE_${i}` };
  }

  const fakeIdb = createFakeIndexedDb(initialRecords);
  let removedOpfsId = null;

  const result = await deleteWebDownloadStorage('vid_1', {
    indexedDbImpl: fakeIdb,
    opfsRootProvider: async () => ({
      async getDirectoryHandle() {
        return {
          async removeEntry(id, opts) {
            removedOpfsId = { id, opts };
          },
        };
      },
    }),
    keyRangeFactory: null,
    batchSize: 40,
    yieldMs: 0,
  });

  assert.equal(fakeIdb.stats.getCalls, 0);
  assert.equal(fakeIdb.stats.readWriteTxCount, 3); // 96 child keys + folder = 97 -> 3 batches of <=40
  assert.deepEqual(fakeIdb.stats.remainingKeys, ['/DATA/downloads/vid_2/segment_0.ts']);
  assert.deepEqual(removedOpfsId, { id: 'vid_1', opts: { recursive: true } });
  assert.equal(result.deletedOpfs, true);
});

test('streamResponseToWebPdf rejects HTML error responses before consuming full stream', async () => {
  const htmlResponse = new Response('<html>blocked</html>', {
    status: 200,
    headers: { 'Content-Type': 'text/html' },
  });

  await assert.rejects(
    () => streamResponseToWebPdf('item1', 'document_item1.pdf', htmlResponse),
    /Invalid PDF content-type/
  );
});
