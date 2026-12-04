const FIREBASE_RTDB_URL = 'https://nxttopperindexdb-default-rtdb.asia-southeast1.firebasedatabase.app';
const PAGE_SIZE = 200;
const MAX_PAGES = 100;
const REQUEST_TIMEOUT_MS = 15000;
const MAX_CONCURRENT_REQUESTS = 36;

export const NT_GATEWAYS = [
  'https://nextbridgeapi.adsbackend01.workers.dev',
  'https://nextbridgeapi.adsbackend02.workers.dev',
  'https://nextbridgeapi.adsbackend03.workers.dev',
  'https://nextbridgeapi.adsbackend04.workers.dev',
  'https://nextbridgeapi.adsbackend05.workers.dev',
  'https://nextbridgeapi.adsbackend06.workers.dev',
];

function createRequestLimiter(concurrency) {
  let activeRequests = 0;
  const waiting = [];

  return async (request) => {
    if (activeRequests >= concurrency) {
      await new Promise((resolve) => waiting.push(resolve));
    }

    activeRequests++;
    try {
      return await request();
    } finally {
      const next = waiting.shift();
      if (next) next();
      else activeRequests--;
    }
  };
}

function createWorkerClient(signal) {
  const limitRequest = createRequestLimiter(MAX_CONCURRENT_REQUESTS);
  let cursor = 0;

  return async (path) => {
    let lastError;

    for (let attempt = 0; attempt < NT_GATEWAYS.length; attempt++) {
      if (signal?.aborted) {
        throw new DOMException('The operation was aborted.', 'AbortError');
      }

      const gateway = NT_GATEWAYS[cursor];
      cursor = (cursor + 1) % NT_GATEWAYS.length;
      try {
        const response = await limitRequest(async () => {
          if (signal?.aborted) {
            throw new DOMException('The operation was aborted.', 'AbortError');
          }
          const controller = new AbortController();
          const abortFromSignal = () => controller.abort();
          signal?.addEventListener('abort', abortFromSignal, { once: true });
          const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

          try {
            return await fetch(`${gateway}${path}`, { signal: controller.signal });
          } finally {
            clearTimeout(timeout);
            signal?.removeEventListener('abort', abortFromSignal);
          }
        });

        if (!response.ok) {
          throw new Error(`${gateway} returned HTTP ${response.status}`);
        }

        const json = await response.json();
        if (!json || json.success === false) {
          throw new Error(json?.error || json?.message || `${gateway} returned an invalid response`);
        }

        return json;
      } catch (error) {
        if (signal?.aborted) {
          throw new DOMException('The operation was aborted.', 'AbortError');
        }
        lastError = error;
      }
    }

    throw lastError || new Error('All six NextToppers Cloudflare workers are unavailable.');
  };
}

export function createNextToppersWorkerClient(signal) {
  return createWorkerClient(signal);
}

function createMapLimit(signal, concurrency = MAX_CONCURRENT_REQUESTS) {
  return async (items, mapper) => {
    const results = new Array(items.length);
    let nextIndex = 0;

    const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
      while (nextIndex < items.length) {
        if (signal?.aborted) {
          throw new DOMException('The operation was aborted.', 'AbortError');
        }
        const index = nextIndex++;
        results[index] = await mapper(items[index], index);
      }
    });

    await Promise.all(workers);
    return results;
  };
}

async function fetchFolderPages(fetchFromWorkers, courseId, folderId, signal) {
  const folders = [];
  const items = [];

  for (let page = 1; page <= MAX_PAGES; page++) {
    if (signal?.aborted) {
      throw new DOMException('The operation was aborted.', 'AbortError');
    }

    const query = new URLSearchParams({
      courseId: String(courseId),
      folderId: String(folderId),
      page: String(page),
      limit: String(PAGE_SIZE),
    });
    const result = await fetchFromWorkers(`/nt/api/folder?${query}`);
    if (!Array.isArray(result.folders) || !Array.isArray(result.items)) {
      throw new Error(`Worker returned an invalid folder response for folder ${folderId}, page ${page}.`);
    }
    const pageFolders = result.folders;
    const pageItems = result.items;
    folders.push(...pageFolders);
    items.push(...pageItems);

    if (pageFolders.length + pageItems.length < PAGE_SIZE) {
      return { folders, items };
    }
  }

  throw new Error(`Folder ${folderId} exceeded the ${MAX_PAGES}-page safety limit.`);
}

function isDirectPdfUrl(value) {
  return typeof value === 'string' && /\.pdf(?:$|[?#])/i.test(value);
}

function getItemId(item) {
  return String(item.contentId || item.id || item.entity_id || '');
}

function mapFileItem(item, subjectId, folderPath, courseId, pdfUrl) {
  const id = getItemId(item);
  if (!id || id === 'undefined' || id === 'null') {
    throw new Error(`A ${item.type || 'content'} item is missing its content ID.`);
  }
  const type = item.type === 'pdf' ? 'pdf' : 'video';
  const url = pdfUrl || item.url || item.rawFileUrl || item.raw_file_url || '';

  return {
    id,
    title: String(item.title || item.name || 'Untitled Item').trim(),
    type,
    folder_path: folderPath,
    url,
    raw_file_url: type === 'pdf' ? (isDirectPdfUrl(url) ? url : item.rawFileUrl || item.raw_file_url || null) : null,
    video_url: type === 'video' ? (item.videoUrl || item.video_url || item.url || null) : null,
    hls_url: item.hlsUrl || item.hls_url || null,
    download_urls: item.downloadUrls || item.download_urls || null,
    vdc_id: item.vdcId || item.vdc_id || null,
    description: item.description || '',
    created_at: item.created_at || item.createdAt || null,
    thumbnail: item.thumbnail || null,
    duration: Number(item.duration || 0),
    subject_id: String(subjectId),
    courseId: String(courseId),
    contentId: id,
    isDynamicNt: true,
    isLive: Boolean(item.isLive || Number(item.liveStatus ?? item.live_status) === 1),
    needsResolve: type === 'pdf' && !isDirectPdfUrl(url),
    needsVideoResolve: type === 'video' && !url && !item.hlsUrl && !item.hls_url,
  };
}

async function resolvePdfUrl(fetchFromWorkers, item, courseId) {
  const url = item.rawFileUrl || item.raw_file_url || item.url || '';
  if (isDirectPdfUrl(url)) return url;

  const contentId = getItemId(item);
  if (!contentId) throw new Error('The PDF is missing its content ID.');

  const query = new URLSearchParams({ contentId, courseId: String(courseId) });
  const resolved = await fetchFromWorkers(`/nt/api/resolve-pdf?${query}`);
  if (!isDirectPdfUrl(resolved.url)) {
    throw new Error('The worker did not return a direct PDF URL.');
  }
  return resolved.url;
}

export async function inspectNextToppersBatch(batch, signal, workerClient = createWorkerClient(signal), existing = null) {
  const courseId = String(batch.original_id || String(batch.batch_id).replace(/_old$/i, ''));
  const batchId = String(batch.batch_id);
  const fetchFromWorkers = workerClient;
  const mapLimit = createMapLimit(signal);
  const startedAt = Date.now();
  let pdfResolutionFailures = 0;
  const pdfResolutionErrors = [];
  const root = await fetchFolderPages(fetchFromWorkers, courseId, '0', signal);

  if (root.folders.length === 0) {
    throw new Error(`No subject folders were returned for ${batch.batch_name || batchId}.`);
  }

  const subjectResults = await mapLimit(root.folders, async (subject) => {
    const subjectId = String(subject.id || subject.folderId);
    if (!subjectId) {
      throw new Error(`A subject in ${batch.batch_name || batchId} did not include a folder ID.`);
    }

    const existingItems = existing?.subjects?.[subjectId]?.items || null;
    const collectedItems = [];
    const visitedFolders = new Set();

    const walkFolder = async (folderId, folderPath) => {
      const normalizedFolderId = String(folderId);
      if (visitedFolders.has(normalizedFolderId)) return;
      visitedFolders.add(normalizedFolderId);

      const contents = await fetchFolderPages(fetchFromWorkers, courseId, normalizedFolderId, signal);
      const mappedItems = await mapLimit(contents.items, async (item) => {
        const type = item.type === 'pdf' ? 'pdf' : 'video';
        let resolvedPdf = '';

        if (type === 'pdf') {
          const existingPdfUrl = existingItems?.[getItemId(item)]?.url;
          if (isDirectPdfUrl(existingPdfUrl)) {
            resolvedPdf = existingPdfUrl;
          } else {
            try {
              resolvedPdf = await resolvePdfUrl(fetchFromWorkers, item, courseId);
            } catch (error) {
              if (signal?.aborted) throw error;
              pdfResolutionFailures++;
              if (pdfResolutionErrors.length < 3) {
                pdfResolutionErrors.push(`${item.title || getItemId(item)}: ${error.message}`);
              }
            }
          }
        }

        return mapFileItem(item, subjectId, folderPath, courseId, resolvedPdf);
      });
      collectedItems.push(...mappedItems);

      await mapLimit(contents.folders, async (folder) => {
        const childId = String(folder.id || folder.folderId || '');
        if (!childId) {
          throw new Error(`A nested folder in ${batch.batch_name || batchId} did not include a folder ID.`);
        }
        const childTitle = String(folder.title || folder.name || 'Untitled Folder').trim();
        const childPath = folderPath ? `${folderPath}/${childTitle}` : childTitle;
        await walkFolder(childId, childPath);
      });
    };

    await walkFolder(subjectId, '');
    collectedItems.sort((a, b) => a.title.localeCompare(b.title) || a.id.localeCompare(b.id));

    const items = {};
    for (const item of collectedItems) {
      items[item.id] = item;
    }

    const videoCount = collectedItems.filter((item) => item.type === 'video').length;
    const pdfCount = collectedItems.length - videoCount;
    const subjectName = String(subject.title || subject.name || `Subject ${subjectId}`).trim();

    return {
      subjectId,
      subject: {
        subject_id: subjectId,
        subject_name: subjectName,
        item_count: collectedItems.length,
        video_count: videoCount,
        pdf_count: pdfCount,
        items,
      },
    };
  });

  const subjects = Object.fromEntries(subjectResults.map(({ subjectId, subject }) => [subjectId, subject]));
  const values = Object.values(subjects);
  const videoCount = values.reduce((total, subject) => total + subject.video_count, 0);
  const pdfCount = values.reduce((total, subject) => total + subject.pdf_count, 0);
  const syncedAt = new Date().toISOString();

  return {
    document: {
      course_id: batchId,
      original_course_id: courseId,
      batch_id: batchId,
      batch_name: batch.batch_name || batch.title || `Batch ${batchId}`,
      class_name: batch.class_name || '',
      thumbnail: batch.thumbnail || '',
      is_old: Boolean(batch.is_old),
      session: batch.session || (batch.is_old ? '2025-26 Archive' : '2026-27'),
      last_synced: syncedAt,
      total_items: videoCount + pdfCount,
      subject_count: values.length,
      video_count: videoCount,
      pdf_count: pdfCount,
      duration_seconds: Number(((Date.now() - startedAt) / 1000).toFixed(2)),
      subjects,
    },
    itemsProcessed: videoCount + pdfCount,
    videos: videoCount,
    pdfs: pdfCount,
    pdfResolutionFailures,
    pdfResolutionErrors,
  };
}

function stableStringify(value) {
  if (Array.isArray(value)) {
    return `[${value.map(stableStringify).join(',')}]`;
  }
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

function sameContent(existing, next) {
  return Boolean(existing?.subjects) &&
    existing.batch_name === next.batch_name &&
    existing.class_name === next.class_name &&
    existing.thumbnail === next.thumbnail &&
    existing.session === next.session &&
    existing.is_old === next.is_old &&
    stableStringify(existing.subjects) === stableStringify(next.subjects);
}

async function readFirebaseBatch(batchId, signal) {
  const response = await fetch(`${FIREBASE_RTDB_URL}/nexthope_batches/batch_${encodeURIComponent(batchId)}.json`, { signal });
  if (!response.ok) {
    throw new Error(`Firebase returned HTTP ${response.status} while reading batch ${batchId}.`);
  }
  return response.json();
}

async function writeFirebaseJson(path, method, body, signal) {
  const response = await fetch(`${FIREBASE_RTDB_URL}/${path}.json`, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal,
  });
  if (!response.ok) {
    throw new Error(`Firebase returned HTTP ${response.status} while writing /${path}.`);
  }
  return response.json();
}

function getClassMirrors(document) {
  const classIndex = document.class_name === 'Class 10' ? '10' : document.class_name === 'Class 9' ? '9' : null;
  const classId = classIndex || (document.course_id === '176' ? '10' : ['178', '179'].includes(document.course_id) ? '9' : null);
  if (!classId) return [];

  const classDocument = {
    last_synced: document.last_synced,
    video_count: document.video_count,
    pdf_count: document.pdf_count,
    subjects: document.subjects,
  };

  if (document.is_old) {
    return [{
      path: `classes/class_${classId}_old`,
      body: { ...classDocument, batch_id: document.course_id, batch_name: document.batch_name },
    }];
  }

  const mirrors = [{
    path: `classes/class_${classId}`,
    body: classDocument,
  }];
  if (classId === '10') mirrors.push({ path: 'courseData', body: classDocument });
  return mirrors;
}

async function writeBatchToFirebase(document, signal) {
  const metadata = { ...document };
  delete metadata.subjects;
  const mirrors = getClassMirrors(document);
  const roots = ['nexthope_batches', 'batches'];

  await Promise.all([
    ...roots.flatMap((root) => [
      writeFirebaseJson(`${root}/batch_${encodeURIComponent(document.course_id)}/subjects`, 'PUT', document.subjects, signal),
      writeFirebaseJson(`${root}/batch_${encodeURIComponent(document.course_id)}`, 'PATCH', metadata, signal),
    ]),
    ...mirrors.map(({ path, body }) => writeFirebaseJson(path, 'PATCH', body, signal)),
  ]);
}

export async function syncNextToppersBatch(batch, mode, signal, workerClient = createWorkerClient(signal)) {
  const batchId = String(batch.batch_id);
  const existing = mode === 'smart' ? await readFirebaseBatch(batchId, signal) : null;
  const inspected = await inspectNextToppersBatch(batch, signal, workerClient, existing);
  const changed = mode === 'full' || !sameContent(existing, inspected.document);

  if (changed) {
    await writeBatchToFirebase(inspected.document, signal);
  }

  return {
    ...inspected,
    changed,
  };
}
