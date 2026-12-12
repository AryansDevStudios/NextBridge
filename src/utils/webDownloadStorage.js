/**
 * Browser/Web storage utilities for large downloads (multi-GB HLS segments & large PDFs).
 *
 * Key design guarantees:
 * 1. Streaming to OPFS (`navigator.storage.getDirectory()`) when available so
 *    >= 75 MB PDFs and 1-2 GB videos do not exhaust JS heap.
 * 2. Fallback to IndexedDB (`Disc` / `FileStorage`) storing native `Blob`
 *    records instead of base64 strings.
 * 3. Non-blocking batched key deletion using `getAllKeys` (never deserializing
 *    stored values), preventing main-thread freezes & browser crashes when
 *    deleting 1-2 GB video segment folders.
 */

import { hasPdfMagicBytes, parseContentLengthFromHeaders } from './pdfUrlHelpers.js';

export const CAPACITOR_IDB_NAME = 'Disc';
export const CAPACITOR_IDB_VERSION = 1;
export const CAPACITOR_IDB_STORE = 'FileStorage';

function normalizeId(itemId) {
  return String(itemId || '').trim();
}

function getIdbFolderVariants(itemId) {
  const strId = normalizeId(itemId);
  if (!strId) return [];
  return [`/DATA/downloads/${strId}`, `downloads/${strId}`];
}

export function hasOpfsSupport() {
  return (
    typeof navigator !== 'undefined' &&
    typeof navigator.storage?.getDirectory === 'function'
  );
}

async function getOpfsDownloadDir(itemId, create = false) {
  if (!hasOpfsSupport()) return null;
  const root = await navigator.storage.getDirectory();
  const downloadsDir = await root.getDirectoryHandle('downloads', { create });
  return downloadsDir.getDirectoryHandle(normalizeId(itemId), { create });
}

export async function writeOpfsStreamableFile(itemId, filename, contentOrBlob) {
  const itemDir = await getOpfsDownloadDir(itemId, true);
  if (!itemDir) return false;
  const fileHandle = await itemDir.getFileHandle(filename, { create: true });
  const writable = await fileHandle.createWritable();
  try {
    await writable.write(contentOrBlob);
    await writable.close();
    return true;
  } catch (err) {
    try { await writable.abort(); } catch {}
    throw err;
  }
}

export async function readOpfsDownloadFile(itemId, filename) {
  try {
    const itemDir = await getOpfsDownloadDir(itemId, false);
    if (!itemDir) return null;
    const fileHandle = await itemDir.getFileHandle(filename, { create: false });
    return await fileHandle.getFile();
  } catch {
    return null;
  }
}

function openCapacitorIdb(indexedDbImpl = globalThis.indexedDB) {
  if (!indexedDbImpl) return Promise.resolve(null);
  return new Promise((resolve, reject) => {
    const req = indexedDbImpl.open(CAPACITOR_IDB_NAME, CAPACITOR_IDB_VERSION);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
    req.onupgradeneeded = (event) => {
      const db = event.target.result;
      if (!db.objectStoreNames.contains(CAPACITOR_IDB_STORE)) {
        const store = db.createObjectStore(CAPACITOR_IDB_STORE, { keyPath: 'path' });
        store.createIndex('by_folder', 'folder');
      }
    };
  });
}

function idbRequestToPromise(req) {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

export async function writeIdbDownloadRecord(itemId, filename, content, indexedDbImpl = globalThis.indexedDB) {
  const db = await openCapacitorIdb(indexedDbImpl);
  if (!db) throw new Error('IndexedDB unavailable');
  const strId = normalizeId(itemId);
  const folderPath = `/DATA/downloads/${strId}`;
  const fullPath = `${folderPath}/${filename}`;
  const now = Date.now();
  const size = typeof content === 'string'
    ? content.length
    : (content?.size || content?.byteLength || 0);

  try {
    const tx = db.transaction([CAPACITOR_IDB_STORE], 'readwrite');
    const store = tx.objectStore(CAPACITOR_IDB_STORE);
    await idbRequestToPromise(store.put({
      path: fullPath,
      folder: folderPath,
      type: 'file',
      size,
      ctime: now,
      mtime: now,
      content,
    }));
    await new Promise((resolve, reject) => {
      tx.oncomplete = resolve;
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error || new Error('Transaction aborted'));
    });
  } finally {
    try { db.close(); } catch {}
  }
}

export async function readIdbDownloadEntry(itemId, filename, indexedDbImpl = globalThis.indexedDB) {
  const db = await openCapacitorIdb(indexedDbImpl);
  if (!db) return null;
  try {
    const tx = db.transaction([CAPACITOR_IDB_STORE], 'readonly');
    const store = tx.objectStore(CAPACITOR_IDB_STORE);
    return await idbRequestToPromise(store.get(`/DATA/downloads/${normalizeId(itemId)}/${filename}`));
  } catch {
    return null;
  } finally {
    try { db.close(); } catch {}
  }
}

export async function writeWebSegmentBlob(itemId, filename, blobOrUint8Array) {
  const blob = blobOrUint8Array instanceof Blob
    ? blobOrUint8Array
    : new Blob([blobOrUint8Array], { type: 'video/mp2t' });

  if (hasOpfsSupport()) {
    try {
      await writeOpfsStreamableFile(itemId, filename, blob);
      return;
    } catch {
      // Fall through to IndexedDB Blob storage
    }
  }
  await writeIdbDownloadRecord(itemId, filename, blob);
}

export async function writeWebTextFile(itemId, filename, text) {
  if (hasOpfsSupport()) {
    try {
      await writeOpfsStreamableFile(itemId, filename, text);
      return;
    } catch {
      // Fall through to IndexedDB text storage
    }
  }
  await writeIdbDownloadRecord(itemId, filename, text);
}

function base64ToBlob(base64Str, mimeType = 'application/pdf') {
  const clean = base64Str.includes(',') ? base64Str.split(',')[1] : base64Str;
  const binary = atob(clean);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return new Blob([bytes], { type: mimeType });
}

export async function readWebDownloadBlob(itemId, filename, mimeType = 'application/pdf', indexedDbImpl = globalThis.indexedDB) {
  const opfsFile = await readOpfsDownloadFile(itemId, filename);
  if (opfsFile && opfsFile.size > 0) {
    return opfsFile;
  }

  const entry = await readIdbDownloadEntry(itemId, filename, indexedDbImpl);
  if (!entry || entry.content === undefined || entry.content === null) {
    return null;
  }
  if (entry.content instanceof Blob) {
    return entry.content.size > 0 ? entry.content : null;
  }
  if (typeof entry.content === 'string' && entry.content.length > 0) {
    return base64ToBlob(entry.content, mimeType);
  }
  return null;
}

export async function readWebDownloadText(itemId, filename, indexedDbImpl = globalThis.indexedDB) {
  const opfsFile = await readOpfsDownloadFile(itemId, filename);
  if (opfsFile) {
    return await opfsFile.text();
  }
  const entry = await readIdbDownloadEntry(itemId, filename, indexedDbImpl);
  if (entry && typeof entry.content === 'string') {
    return entry.content;
  }
  if (entry?.content instanceof Blob) {
    return await entry.content.text();
  }
  return null;
}

/**
 * Streams a fetch Response body directly to OPFS (zero JS RAM accumulation) or
 * to chunked IDB Blob storage when OPFS is unavailable. Validates PDF headers
 * and `%PDF-` magic bytes on the very first chunk.
 */
export async function streamResponseToWebPdf(itemId, filename, res, onProgress = null) {
  if (!res || !res.ok) {
    throw new Error(`HTTP ${res?.status || 'error'}`);
  }

  const contentType = (res.headers?.get('content-type') || '').toLowerCase();
  if (contentType.includes('text/html') || contentType.includes('application/json')) {
    try { await res.body?.cancel?.(); } catch {}
    throw new Error(`Invalid PDF content-type: ${contentType}`);
  }

  const totalBytes = parseContentLengthFromHeaders(res.headers);
  let receivedBytes = 0;
  let validatedHeader = false;

  const ensureFirstChunkValid = (chunk) => {
    if (validatedHeader) return;
    validatedHeader = true;
    const isMagic = hasPdfMagicBytes(chunk);
    const isPdfContentType = contentType.includes('application/pdf');
    if (!isMagic && !isPdfContentType) {
      throw new Error('Downloaded stream is not a valid PDF');
    }
  };

  if (hasOpfsSupport() && res.body && typeof res.body.getReader === 'function') {
    try {
      const itemDir = await getOpfsDownloadDir(itemId, true);
      const fileHandle = await itemDir.getFileHandle(filename, { create: true });
      const writable = await fileHandle.createWritable();
      const reader = res.body.getReader();

      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (!value || value.byteLength === 0) continue;

          ensureFirstChunkValid(value);
          await writable.write(value);
          receivedBytes += value.byteLength;
          if (typeof onProgress === 'function') {
            onProgress(receivedBytes, totalBytes);
          }
        }
        if (receivedBytes < 64) {
          throw new Error('Downloaded PDF file is empty or too small');
        }
        await writable.close();
        return { sizeBytes: receivedBytes, storage: 'opfs' };
      } catch (err) {
        try { await reader.cancel(); } catch {}
        try { await writable.abort(); } catch {}
        try { await itemDir.removeEntry(filename); } catch {}
        throw err;
      }
    } catch (opfsErr) {
      // Only fall back to IDB if OPFS failed to open, not if the stream itself was invalid
      if (opfsErr.message?.includes('valid PDF') || opfsErr.message?.includes('empty or too small')) {
        throw opfsErr;
      }
    }
  }

  // Fallback for environments without OPFS: stream chunks without base64 bloat into IDB Blob
  const chunks = [];
  if (res.body && typeof res.body.getReader === 'function') {
    const reader = res.body.getReader();
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value || value.byteLength === 0) continue;

        ensureFirstChunkValid(value);
        chunks.push(value);
        receivedBytes += value.byteLength;
        if (typeof onProgress === 'function') {
          onProgress(receivedBytes, totalBytes);
        }
      }
    } catch (err) {
      try { await reader.cancel(); } catch {}
      throw err;
    }
  } else {
    const blob = await res.blob();
    const headSlice = new Uint8Array(await blob.slice(0, 32).arrayBuffer());
    ensureFirstChunkValid(headSlice);
    receivedBytes = blob.size;
    chunks.push(blob);
  }

  if (receivedBytes < 64) {
    throw new Error('Downloaded PDF file is empty or too small');
  }

  const finalBlob = new Blob(chunks, { type: 'application/pdf' });
  await writeIdbDownloadRecord(itemId, filename, finalBlob);
  return { sizeBytes: finalBlob.size, storage: 'idb' };
}

/**
 * Deletes an item's local web files cleanly from OPFS and IndexedDB `Disc/FileStorage`.
 * Uses `getAllKeys` (never deserializes stored values) and deletes in small
 * yielded batches so deleting 1-2 GB of video segments never freezes or crashes
 * the browser tab.
 */
export async function deleteWebDownloadStorage(
  itemId,
  {
    indexedDbImpl = globalThis.indexedDB,
    opfsRootProvider = hasOpfsSupport() ? () => navigator.storage.getDirectory() : null,
    keyRangeFactory = typeof IDBKeyRange !== 'undefined' ? IDBKeyRange : null,
    batchSize = 40,
    yieldMs = 0,
  } = {}
) {
  const strId = normalizeId(itemId);
  if (!strId) return { deletedKeys: 0, deletedOpfs: false };

  let deletedOpfs = false;
  if (typeof opfsRootProvider === 'function') {
    try {
      const root = await opfsRootProvider();
      const downloadsDir = await root.getDirectoryHandle('downloads', { create: false });
      await downloadsDir.removeEntry(strId, { recursive: true });
      deletedOpfs = true;
    } catch {
      // Directory may not exist
    }
  }

  let deletedKeys = 0;
  const db = await openCapacitorIdb(indexedDbImpl);
  if (!db) return { deletedKeys, deletedOpfs };

  try {
    if (!db.objectStoreNames.contains(CAPACITOR_IDB_STORE)) {
      return { deletedKeys, deletedOpfs };
    }

    const keysToDelete = new Set();
    const readTx = db.transaction([CAPACITOR_IDB_STORE], 'readonly');
    const readStore = readTx.objectStore(CAPACITOR_IDB_STORE);

    for (const folderPath of getIdbFolderVariants(strId)) {
      keysToDelete.add(folderPath);

      if (keyRangeFactory && typeof readStore.getAllKeys === 'function') {
        const prefixRange = keyRangeFactory.bound(`${folderPath}/`, `${folderPath}/\uffff`);
        const childKeys = await idbRequestToPromise(readStore.getAllKeys(prefixRange));
        for (const key of childKeys || []) keysToDelete.add(key);

        if (readStore.indexNames?.contains?.('by_folder')) {
          const folderIndex = readStore.index('by_folder');
          const indexedKeys = await idbRequestToPromise(
            folderIndex.getAllKeys(keyRangeFactory.only(folderPath))
          );
          for (const key of indexedKeys || []) keysToDelete.add(key);
        }
      } else if (typeof readStore.getAllKeys === 'function') {
        // Fallback when IDBKeyRange is unavailable in minimal test doubles
        const allKeys = await idbRequestToPromise(readStore.getAllKeys());
        for (const key of allKeys || []) {
          if (key === folderPath || String(key).startsWith(`${folderPath}/`)) {
            keysToDelete.add(key);
          }
        }
      }
    }

    const keys = Array.from(keysToDelete);
    for (let i = 0; i < keys.length; i += batchSize) {
      const chunk = keys.slice(i, i + batchSize);
      const delTx = db.transaction([CAPACITOR_IDB_STORE], 'readwrite');
      const delStore = delTx.objectStore(CAPACITOR_IDB_STORE);
      for (const key of chunk) {
        delStore.delete(key);
        deletedKeys += 1;
      }
      await new Promise((resolve, reject) => {
        delTx.oncomplete = resolve;
        delTx.onerror = () => reject(delTx.error);
        delTx.onabort = () => reject(delTx.error || new Error('Delete aborted'));
      });

      if (i + batchSize < keys.length) {
        await new Promise((resolve) => setTimeout(resolve, yieldMs));
      }
    }
  } finally {
    try { db.close(); } catch {}
  }

  return { deletedKeys, deletedOpfs };
}
