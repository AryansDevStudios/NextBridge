/**
 * NextBridge — NextToppers Real-Time Edge API Service
 *
 * Fetches batches, subjects, chapters, lectures, live classes, and documents
 * on demand, load-balanced across our 6 Cloudflare Edge Workers (adsbackend01 - adsbackend06).
 */

import { getNextWorkerBase, getRotatedWorkers } from '../utils/workerPool';
import {
  getPdfProxyCandidatesForUrl,
  isDirectPdfSourceUrl,
  isUnresolvedDynamicPdfUrl,
  unwrapProxiedPdfUrl,
} from '../utils/pdfUrlHelpers';

const folderCache = new Map();
const videoCache = new Map();

async function fetchFromNtCluster(pathAndQuery, timeoutMs = 10000) {
  const gateways = getRotatedWorkers();
  let lastError = null;

  for (const gw of gateways) {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      const url = `${gw}/nt${pathAndQuery}`;
      const res = await fetch(url, { signal: controller.signal });
      clearTimeout(timer);

      if (!res.ok) {
        throw new Error(`Gateway returned HTTP ${res.status}`);
      }

      const json = await res.json();
      if (!json || !json.success) {
        throw new Error(json?.error || json?.message || 'Gateway request failed');
      }
      return { json, gateway: gw };
    } catch (err) {
      lastError = err;
      console.warn(`[NtApiService] Gateway ${gw} failed: ${err.message}. Retrying next worker...`);
    }
  }

  throw lastError || new Error('All 6 NextToppers edge workers unreachable');
}

export const ntApiService = {
  get GATEWAY_URL() {
    return getNextWorkerBase();
  },

  /**
   * Fetches folder content (subfolders + items) on demand.
   */
  async getFolderContent(courseId, folderId = '0', forceRefresh = false) {
    if (!courseId) return { success: false, folders: [], items: [] };

    const cacheKey = `${courseId}:${folderId}`;
    if (!forceRefresh && folderCache.has(cacheKey)) {
      return folderCache.get(cacheKey);
    }

    const query = `/api/folder?courseId=${encodeURIComponent(courseId)}&folderId=${encodeURIComponent(folderId)}${forceRefresh ? '&refresh=1' : ''}`;
    const { json } = await fetchFromNtCluster(query, 12000);

    const result = {
      success: true,
      courseId: String(courseId),
      folderId: String(folderId),
      folders: (json.folders || []).map((f) => {
        let itemCountText = 'Folder';
        if (f.itemCount != null && f.itemCount > 0) {
          itemCountText = `${f.itemCount} items`;
        } else if (f.videoCount || f.pdfCount) {
          const parts = [];
          if (f.videoCount) parts.push(`${f.videoCount} ${f.videoCount === 1 ? 'vid' : 'vids'}`);
          if (f.pdfCount) parts.push(`${f.pdfCount} ${f.pdfCount === 1 ? 'note' : 'notes'}`);
          itemCountText = parts.join(' • ');
        }

        return {
          ...f,
          id: String(f.id || f.folderId),
          title: f.title || f.name || 'Untitled Folder',
          isFolder: true,
          courseId: String(courseId),
          folderId: String(f.id || f.folderId),
          itemCount: itemCountText,
        };
      }),
      items: (json.items || []).map((it) => ({
        ...it,
        id: String(it.id || it.entity_id),
        title: it.title || it.name || 'Untitled Item',
        isFolder: false,
        courseId: String(courseId),
        contentId: String(it.id || it.entity_id),
        isDynamicNt: true,
        isLive: Boolean(it.isLive || (it.liveStatus != null && it.liveStatus !== '' && Number(it.liveStatus) === 1)),
      })),
      total: json.total || 0,
    };

    folderCache.set(cacheKey, result);
    return result;
  },

  /**
   * Resolves a NextToppers video URL on demand when all-content omits hlsUrl/download_urls
   * (e.g. live lectures or video_type=4 items).
   */
  async resolveVideoUrl(itemOrId, courseId = null, forceRefresh = false) {
    const contentId = typeof itemOrId === 'object' ? (itemOrId.contentId || itemOrId.id) : itemOrId;
    const crsId = typeof itemOrId === 'object' ? (itemOrId.courseId || itemOrId.course_id || courseId) : courseId;
    if (!contentId || !crsId) return null;

    const cacheKey = `vid_${crsId}_${contentId}`;
    const isLiveHint = typeof itemOrId === 'object' && (itemOrId.isLive || (itemOrId.liveStatus != null && itemOrId.liveStatus !== '' && Number(itemOrId.liveStatus) === 1));
    if (!forceRefresh && !isLiveHint && videoCache.has(cacheKey)) {
      return videoCache.get(cacheKey);
    }

    const query = `/api/resolve-video?contentId=${encodeURIComponent(contentId)}&courseId=${encodeURIComponent(crsId)}${forceRefresh ? '&refresh=1' : ''}`;
    const { json } = await fetchFromNtCluster(query, 12000);

    if (!json.isLive && json.liveStatus !== 0 && json.liveStatus !== 1) {
      videoCache.set(cacheKey, json);
    }
    return json;
  },

  /**
   * Fetches currently live & upcoming classes for a NextToppers batch (or globally if courseId='0').
   */
  async getLiveClasses(courseId = '0') {
    try {
      const { json } = await fetchFromNtCluster(`/api/live?courseId=${encodeURIComponent(courseId || '0')}`, 10000);
      return {
        live: Array.isArray(json.live) ? json.live : [],
        upcoming: Array.isArray(json.upcoming) ? json.upcoming : [],
      };
    } catch (_) {
      return { live: [], upcoming: [] };
    }
  },

  /**
   * Resolves a PDF URL through the EduVibe-first worker pipeline.
   */
  async resolvePdfUrl(itemOrId, courseId = null) {
    const contentId = typeof itemOrId === 'object' ? (itemOrId.contentId || itemOrId.id) : itemOrId;
    const crsId = typeof itemOrId === 'object' ? (itemOrId.courseId || itemOrId.course_id || courseId) : courseId;

    if (typeof itemOrId === 'object' && itemOrId) {
      const rawCandidates = [
        itemOrId.directPdfUrl,
        itemOrId.rawFileUrl,
        itemOrId.raw_file_url,
        itemOrId.url,
      ];
      for (const candidate of rawCandidates) {
        if (candidate && isDirectPdfSourceUrl(candidate)) {
          return unwrapProxiedPdfUrl(candidate);
        }
      }
    }

    if (!contentId || !crsId) {
      throw new Error('Both contentId and courseId are required to resolve this PDF');
    }

    const params = new URLSearchParams({
      contentId: String(contentId),
      courseId: String(crsId),
    });
    const { json } = await fetchFromNtCluster(`/api/resolve-pdf?${params.toString()}`, 12000);
    if (!json?.url || isUnresolvedDynamicPdfUrl(json.url)) {
      throw new Error(json?.error || json?.message || 'EduVibe did not return a direct PDF URL');
    }
    return unwrapProxiedPdfUrl(json.url);
  },

  /**
   * Proxies any external URL via a round-robin Cloudflare Worker CORS proxy.
   */
  toProxiedUrl(targetUrl) {
    if (!targetUrl) return '';
    const unwrapped = unwrapProxiedPdfUrl(targetUrl);
    if (!unwrapped || !/^https?:\/\//i.test(unwrapped)) return targetUrl;
    return `${getNextWorkerBase()}/nt/api/proxy?url=${encodeURIComponent(unwrapped)}`;
  },

  getPdfProxyCandidates(targetUrl) {
    return getPdfProxyCandidatesForUrl(targetUrl, getRotatedWorkers());
  },

  clearCache() {
    folderCache.clear();
    videoCache.clear();
  },
  clearCaches() {
    this.clearCache();
  },
};
