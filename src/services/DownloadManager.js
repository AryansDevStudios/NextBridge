import { Filesystem, Directory } from '@capacitor/filesystem';
import { Capacitor, registerPlugin } from '@capacitor/core';
import { pwApiService } from './PwApiService';
import { ntApiService } from './NtApiService';
import { getRotatedWorkers } from '../utils/workerPool';
import {
  buildWorkerAttachmentDownloadUrl,
  getPdfProxyCandidatesForUrl,
  isDirectPdfSourceUrl,
  parseLxPdfParams,
  probePdfUrlCandidate,
  unwrapProxiedPdfUrl,
} from '../utils/pdfUrlHelpers';
import {
  deleteWebDownloadStorage,
  readWebDownloadBlob,
  readWebDownloadText,
  streamResponseToWebPdf,
  writeWebSegmentBlob,
  writeWebTextFile,
} from '../utils/webDownloadStorage';
import {
  base64ToUint8Array,
  getDescriptiveVideoFileName,
  isMpegTsBuffer,
  parseLocalHlsPlaylist,
  uint8ArrayToBase64
} from '../utils/videoExportHelpers';

const DownloadService = registerPlugin('DownloadService');

export function formatBytes(bytes, decimals = 1) {
  if (!bytes || bytes === 0) return '0 B';
  const k = 1024;
  const dm = decimals < 0 ? 0 : decimals;
  const sizes = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.floor(Math.log(bytes) / Math.log(k));
  return parseFloat((bytes / Math.pow(k, i)).toFixed(dm)) + ' ' + sizes[i];
}

export function formatSpeed(bytesPerSec) {
  if (!bytesPerSec || bytesPerSec <= 0) return '0 KB/s';
  if (typeof bytesPerSec === 'string') return bytesPerSec;
  if (bytesPerSec >= 1024 * 1024) {
    return (bytesPerSec / (1024 * 1024)).toFixed(1) + ' MB/s';
  }
  return Math.round(bytesPerSec / 1024) + ' KB/s';
}

export function formatTimeRemaining(seconds) {
  if (!seconds || !isFinite(seconds) || seconds <= 0) return '';
  if (typeof seconds === 'string') return seconds;
  const s = Math.round(seconds);
  if (s < 60) return `${s}s remaining`;
  const m = Math.floor(s / 60);
  const remSec = s % 60;
  if (m < 60) return `${m}m ${remSec}s remaining`;
  const h = Math.floor(m / 60);
  const remMin = m % 60;
  return `${h}h ${remMin}m remaining`;
}

export async function cacheThumbnailLocally(remoteUrl) {
  if (!remoteUrl || typeof remoteUrl !== 'string') return remoteUrl;
  if (remoteUrl.startsWith('data:') || remoteUrl.startsWith('blob:') || remoteUrl.startsWith('file:') || remoteUrl.startsWith('capacitor:')) {
    return remoteUrl;
  }
  try {
    const res = await fetch(remoteUrl, { mode: 'cors' });
    if (!res.ok) return remoteUrl;
    const blob = await res.blob();
    return new Promise((resolve) => {
      const reader = new FileReader();
      reader.onloadend = () => {
        if (typeof reader.result === 'string') {
          resolve(reader.result);
        } else {
          resolve(remoteUrl);
        }
      };
      reader.onerror = () => resolve(remoteUrl);
      reader.readAsDataURL(blob);
    });
  } catch (e) {
    console.warn('[DownloadManager] Failed to cache thumbnail locally:', e);
    return remoteUrl;
  }
}

export function getDescriptivePdfFileName(item) {
  if (!item) return 'Document.pdf';

  const sanitize = (str) =>
    String(str || '')
      .replace(/\.pdf$/i, '')
      .replace(/[\\/:*?"<>|&]+/g, '_')
      .replace(/\s+/g, '_')
      .replace(/_+/g, '_')
      .replace(/^_|_$/g, '')
      .trim();

  // --- NCERT items: Book_Chapter_Subject ---
  if (item.source === 'ncert') {
    const book = sanitize(item.book_title || '');
    const chapter = sanitize(item.chapter_title || item.name || item.title || '');
    const subject = sanitize(
      (item.subject_name || item.subjectName || '')
        .replace(/^NCERT:\s*/i, '')
        .split('/')[0]
        .trim()
    );
    const parts = [book, chapter, subject].filter(Boolean);
    return `${parts.join('_')}.pdf`;
  }

  // --- PYQ items: FileName_Subject_Year ---
  if (item.source === 'pyq') {
    const name = sanitize(item.name || item.title || '');
    const pathParts = String(item.folder_path || item.raw_url || item.url || '').split('/').filter(Boolean);
    // Pick subject (first folder part) and year (second folder part if it looks like a year)
    const subjectPart = sanitize(item.subject_name || pathParts[0] || '');
    const yearPart = pathParts.find(p => /\d{4}/.test(p));
    const year = yearPart ? sanitize(yearPart) : '';
    const parts = [name, subjectPart, year].filter(Boolean);
    return `${parts.join('_')}.pdf`;
  }

  // --- RS Aggarwal items: RS_Aggarwal_Chapter_Mathematics ---
  if (item.source === 'rsa') {
    const chapter = sanitize(item.chapter_title || item.name || item.title || '');
    const parts = ['RS_Aggarwal', chapter, 'Mathematics'].filter(Boolean);
    return `${parts.join('_')}.pdf`;
  }

  // --- Regular course notes / lectures ---
  let rawTitle = (item.title || item.name || 'Notes').trim();
  rawTitle = rawTitle.replace(/\.pdf$/i, '');

  let rawSubject = (item.subject_name || item.subjectName || '').trim();
  rawSubject = rawSubject.replace(/^(NCERT|CBSE PYQ):\s*/i, '');
  if (rawSubject.includes('/')) {
    rawSubject = rawSubject.split('/')[0].trim();
  }

  let rawFolder = (item.folder_path || item.folderPath || '').trim();

  let baseParts = [rawTitle];

  // If it's a notes doc (folder includes "note" or title has lecture numbers like L1, L2)
  const isNotes = item.type === 'pdf' && (
    (rawFolder && rawFolder.toLowerCase().includes('note')) ||
    (/\bL\d+\b/i.test(rawTitle))
  );

  if (isNotes && !rawTitle.toLowerCase().includes('notes')) {
    baseParts.push('notes');
  }

  // Add subject if not already embedded
  if (rawSubject && !rawTitle.toLowerCase().includes(rawSubject.toLowerCase())) {
    baseParts.push(rawSubject);
  }

  const formatted = baseParts
    .join('_')
    .replace(/[\\/:*?"<>|&]+/g, '_')
    .replace(/\s+/g, '_')
    .replace(/_+/g, '_')
    .replace(/^_|_$/g, '');

  return `${formatted}.pdf`;
}

export function parseDownloadSubjectAndFolder(item) {
  if (!item) return { subject: 'General Studies', folder: 'Lectures' };

  let subject = (item.subject_name || item.subjectName || '').trim();
  let folder = (item.folder_path || item.folderPath || '').trim();

  // If source is ncert or pyq or rsa
  if (item.source === 'ncert' || subject.startsWith('NCERT:')) {
    if (!subject.startsWith('NCERT:')) subject = `NCERT: ${subject}`;
    if (!folder) folder = item.book_title || 'Textbooks';
  } else if (item.source === 'pyq' || subject.startsWith('CBSE PYQ:')) {
    if (!subject.startsWith('CBSE PYQ:')) subject = `CBSE PYQ: ${subject}`;
    if (!folder) folder = 'Question Papers';
  } else if (item.source === 'rsa') {
    subject = 'Mathematics';
    folder = 'RS Aggarwal';
  } else {
    // If subject contains slashes (e.g. "Social Science/Lectures" or "Social Science/History/Chapter 1")
    if (subject.includes('/')) {
      const parts = subject.split('/');
      subject = parts[0].trim();
      const remaining = parts.slice(1).join('/').trim();
      if (!folder) {
        folder = remaining;
      } else if (!folder.startsWith(remaining)) {
        folder = `${remaining}/${folder}`;
      }
    }

    // If unified_path exists and subject is generic or empty
    if ((!subject || subject === 'Class Lecture' || subject === 'General' || subject === 'General Studies') && item.unified_path) {
      const parts = item.unified_path.split('/');
      subject = parts[0].trim();
      if (!folder && parts.length > 1) {
        folder = parts.slice(1).join('/').trim();
      }
    }

    // Default folder if completely empty
    if (!folder) {
      folder = item.type === 'pdf' ? 'Notes' : 'Lectures';
    }

    if (!subject) {
      subject = 'General Studies';
    }
  }

  folder = folder.replace(/\/+/g, '/').replace(/^\/|\/$/g, '');
  return { subject, folder };
}

class NativeTaskProxy {
  constructor(data) {
    this.id = String(data.id);
    this.title = data.title || 'Lecture';
    this.quality = data.quality || '720p';
    this.percent = data.percent || 0;
    this.downloadedBytes = data.downloadedBytes || 0;
    this.totalBytes = data.totalBytes || 0;
    this.speed = data.speed || '0 KB/s';
    this.eta = data.eta || 'calculating...';
    this.status = data.status || 'downloading';
  }

  update(data) {
    if (data.percent !== undefined) this.percent = data.percent;
    if (data.downloadedBytes !== undefined) this.downloadedBytes = data.downloadedBytes;
    if (data.totalBytes !== undefined) this.totalBytes = data.totalBytes;
    if (data.speed !== undefined) this.speed = data.speed;
    if (data.eta !== undefined) this.eta = data.eta;
    if (data.status !== undefined) this.status = data.status;
  }

  toPublicState() {
    return {
      id: this.id,
      title: this.title,
      quality: this.quality,
      percent: this.percent,
      downloadedBytes: this.downloadedBytes,
      totalBytes: this.totalBytes,
      formattedDownloaded: formatBytes(this.downloadedBytes),
      formattedTotal: formatBytes(this.totalBytes),
      speed: formatSpeed(this.speed),
      eta: formatTimeRemaining(this.eta),
      status: this.status
    };
  }
}

class DownloadManagerService {
  constructor() {
    this.activeDownloads = new Map(); // id -> DownloadTask or NativeTaskProxy
    this.activeVideoExports = new Map(); // id -> { id, fileName, percent, completed, total }
    this.localPdfObjectUrls = new Map(); // id -> cached blob: URL (revoked on delete/update)
    this.pendingDeletes = new Map(); // id -> in-flight deletion Promise
    this.queuedDownloads = []; // items waiting for slot
    this.listeners = new Set();
    this.maxConcurrentVideos = 3;
    this.fetchConcurrency = 8;
    this.queryConcurrency = 25;
    this.wakeLock = null;

    if (Capacitor.isNativePlatform()) {
      // 1. Listen for native background download progress events
      try {
        DownloadService.addListener('downloadProgress', (data) => {
          this.handleNativeProgress(data);
        });

        // 2. Listen for native completion events
        DownloadService.addListener('downloadCompleted', (data) => {
          this.handleNativeCompleted(data);
        });

        // 3. Listen for notification actions
        DownloadService.addListener('downloadAction', ({ action, downloadId }) => {
          if (action === 'pause') {
            this.pauseDownload(downloadId);
          } else if (action === 'resume') {
            this.resumeDownload(downloadId);
          } else if (action === 'cancel') {
            this.cancelDownload(downloadId);
          }
        });
      } catch (e) {
        console.warn('[DownloadManager] Failed to attach native listeners:', e);
      }

      // Prompt notification permission on first launch
      this.requestNotificationPermission().catch(() => {});

      // Sync any running tasks (e.g. if app was swiped from recents and reopened!)
      this.syncFromNativeService();
    }
  }

  async syncFromNativeService() {
    if (!Capacitor.isNativePlatform()) return;
    try {
      const res = await DownloadService.getActiveTasks();
      if (res && res.tasks && Array.isArray(res.tasks)) {
        res.tasks.forEach(t => {
          this.handleNativeProgress(t);
        });
      }
      await this.syncCompletedFromRegistry();
    } catch (e) {
      console.warn('[DownloadManager] syncFromNativeService error:', e);
    }
  }

  async syncCompletedFromRegistry() {
    if (!Capacitor.isNativePlatform()) return;
    try {
      const res = await DownloadService.getCompletedDownloads();
      if (res && res.downloads && Array.isArray(res.downloads)) {
        const local = JSON.parse(localStorage.getItem('downloaded_lectures') || '[]');
        const map = new Map();
        local.forEach(item => {
          const { subject, folder } = parseDownloadSubjectAndFolder(item);
          map.set(String(item.id), { ...item, subjectName: subject, folderPath: folder });
        });
        res.downloads.forEach(item => {
          const strId = String(item.id);
          const { subject, folder } = parseDownloadSubjectAndFolder(item);
          const existing = map.get(strId);
          // Preserve local cached data: URI thumbnail if already present
          const thumb = (existing?.thumbnail && existing.thumbnail.startsWith('data:'))
            ? existing.thumbnail
            : (item.thumbnail || existing?.thumbnail || '');
          map.set(strId, { ...existing, ...item, thumbnail: thumb, subjectName: subject, folderPath: folder });
        });
        const merged = Array.from(map.values()).sort((a, b) => {
          const tA = new Date(a.downloadedAt || 0).getTime();
          const tB = new Date(b.downloadedAt || 0).getTime();
          return tB - tA;
        });
        localStorage.setItem('downloaded_lectures', JSON.stringify(merged));
        this.cacheRemoteThumbnails(merged);
      }
    } catch (e) {
      console.warn('[DownloadManager] syncCompletedFromRegistry error:', e);
    }
  }

  cacheRemoteThumbnails(items) {
    if (!navigator.onLine || !Array.isArray(items)) return;
    items.forEach(async (item) => {
      if (item.thumbnail && (item.thumbnail.startsWith('http://') || item.thumbnail.startsWith('https://'))) {
        try {
          const cached = await cacheThumbnailLocally(item.thumbnail);
          if (cached && cached.startsWith('data:')) {
            const list = JSON.parse(localStorage.getItem('downloaded_lectures') || '[]');
            const idx = list.findIndex(d => String(d.id) === String(item.id));
            if (idx !== -1 && list[idx].thumbnail !== cached) {
              list[idx].thumbnail = cached;
              localStorage.setItem('downloaded_lectures', JSON.stringify(list));
              this.notify();
            }
          }
        } catch (_) {}
      }
    });
  }

  handleNativeProgress(data) {
    if (!data || !data.id) return;
    const strId = String(data.id);
    let task = this.activeDownloads.get(strId);
    if (!task) {
      task = new NativeTaskProxy(data);
      this.activeDownloads.set(strId, task);
    } else {
      task.update(data);
    }
    this.notify();
  }

  handleNativeCompleted(data) {
    if (!data || !data.id) return;
    const strId = String(data.id);
    this.activeDownloads.delete(strId);
    this.syncCompletedFromRegistry().catch(() => {});
    this.notify();
  }

  async requestNotificationPermission() {
    if (!Capacitor.isNativePlatform()) return;
    try {
      if (typeof DownloadService.requestPermissions === 'function') {
        await DownloadService.requestPermissions();
      }
    } catch (e) {
      console.warn('[DownloadManager] Notification permission request error:', e);
    }
  }

  subscribe(listener) {
    this.listeners.add(listener);
    listener(this.getState());
    return () => this.listeners.delete(listener);
  }

  notify() {
    const state = this.getState();
    this.listeners.forEach(fn => fn(state));
  }

  getState() {
    return {
      active: Array.from(this.activeDownloads.values()).map(t => t.toPublicState()),
      queued: this.queuedDownloads.map(q => ({ ...q })),
      activeCount: this.activeDownloads.size,
      exports: Array.from(this.activeVideoExports.values()).map(e => ({ ...e }))
    };
  }

  async acquireWakeLock() {
    if ('wakeLock' in navigator && !this.wakeLock) {
      try {
        this.wakeLock = await navigator.wakeLock.request('screen');
        this.wakeLock.addEventListener('release', () => { this.wakeLock = null; });
      } catch (e) {}
    }
  }

  releaseWakeLock() {
    if (this.wakeLock) {
      try {
        this.wakeLock.release();
      } catch (e) {}
      this.wakeLock = null;
    }
  }

  /**
   * Accurate segment query: fetches all variant manifests in parallel
   * and runs a single-pass concurrent HEAD worker pool with continuous 0-100% global progress
   */
  async queryAccurateResolutionSizes(masterUrl, duration, onProgress) {
    let masterText = '';
    const response = await fetch(masterUrl);
    if (!response.ok) throw new Error('Failed to fetch master manifest');
    masterText = await response.text();

    const baseMasterUrl = masterUrl.substring(0, masterUrl.lastIndexOf('/') + 1);
    const lines = masterText.split('\n');
    const rawVariants = [];

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i].trim();
      if (line.startsWith('#EXT-X-STREAM-INF:')) {
        let height = 720;
        let bandwidth = 1200000;
        const resMatch = line.match(/RESOLUTION=\d+x(\d+)/i);
        if (resMatch) height = parseInt(resMatch[1]);
        const bwMatch = line.match(/BANDWIDTH=(\d+)/i);
        if (bwMatch) bandwidth = parseInt(bwMatch[1]);

        let vUrl = lines[i + 1]?.trim();
        if (vUrl && !vUrl.startsWith('#')) {
          if (!vUrl.startsWith('http')) vUrl = baseMasterUrl + vUrl;
          rawVariants.push({ height, bandwidth, url: vUrl });
        }
      }
    }

    if (rawVariants.length === 0) {
      return [{
        height: 720,
        url: masterUrl,
        bandwidth: 1200000,
        exactBytes: Math.round((1200000 / 8) * (duration || 3600)),
        formattedSize: formatBytes(Math.round((1200000 / 8) * (duration || 3600))),
        isEstimated: true
      }];
    }

    rawVariants.sort((a, b) => b.height - a.height);

    // 1. Concurrently fetch all variant manifests in parallel
    const variantPlaylists = await Promise.all(rawVariants.map(async (variant) => {
      try {
        const vRes = await fetch(variant.url);
        if (!vRes.ok) return { variant, segments: [] };
        const vText = await vRes.text();
        const vBase = variant.url.substring(0, variant.url.lastIndexOf('/') + 1);
        const segmentUrls = [];

        for (const vLine of vText.split('\n')) {
          const trimmed = vLine.trim();
          if (trimmed && !trimmed.startsWith('#')) {
            segmentUrls.push(trimmed.startsWith('http') ? trimmed : vBase + trimmed);
          }
        }
        return { variant, segments: segmentUrls };
      } catch (e) {
        return { variant, segments: [] };
      }
    }));

    // 2. Build a unified list of tasks across ALL streams
    const allTasks = [];
    variantPlaylists.forEach((vp, variantIndex) => {
      vp.segments.forEach((segUrl) => {
        allTasks.push({ variantIndex, segUrl });
      });
    });

    const totalTasks = allTasks.length;
    const variantBytes = new Array(variantPlaylists.length).fill(0);
    const variantFailed = new Array(variantPlaylists.length).fill(false);

    if (totalTasks === 0) {
      return variantPlaylists.map(vp => {
        const est = Math.round((vp.variant.bandwidth / 8) * (duration || 3600));
        return {
          ...vp.variant,
          exactBytes: est,
          formattedSize: formatBytes(est),
          isEstimated: true
        };
      });
    }

    // 3. Process all tasks in a single concurrent worker pool with global 0-100% progress
    let taskIdx = 0;
    let completedCount = 0;

    const worker = async () => {
      while (taskIdx < allTasks.length) {
        const currentTask = allTasks[taskIdx++];
        try {
          const headRes = await fetch(currentTask.segUrl, { method: 'HEAD' });
          const cl = headRes.headers.get('content-length');
          if (cl) {
            variantBytes[currentTask.variantIndex] += parseInt(cl);
          } else {
            variantFailed[currentTask.variantIndex] = true;
          }
        } catch (e) {
          variantFailed[currentTask.variantIndex] = true;
        }

        completedCount++;
        if (onProgress) {
          onProgress({
            completed: completedCount,
            total: totalTasks
          });
        }
      }
    };

    const workers = [];
    const concurrency = Math.min(30, totalTasks);
    for (let w = 0; w < concurrency; w++) {
      workers.push(worker());
    }
    await Promise.all(workers);

    // 4. Assemble resolved variants
    return variantPlaylists.map((vp, idx) => {
      let total = variantBytes[idx];
      const isFailed = variantFailed[idx] || total === 0;
      if (isFailed) {
        total = Math.round((vp.variant.bandwidth / 8) * (duration || 3600));
      }
      return {
        ...vp.variant,
        exactBytes: total,
        formattedSize: formatBytes(total),
        isEstimated: isFailed,
        segmentCount: vp.segments.length
      };
    });
  }

  enqueueDownload(item, variant) {
    this.requestNotificationPermission().catch(() => {});
    const strId = String(item.id);

    // Pre-cache thumbnail locally for offline rendering
    if (item.thumbnail && (item.thumbnail.startsWith('http://') || item.thumbnail.startsWith('https://'))) {
      cacheThumbnailLocally(item.thumbnail).then((cached) => {
        if (cached && cached.startsWith('data:')) {
          item.thumbnail = cached;
        }
      }).catch(() => {});
    }

    const existing = this.activeDownloads.get(strId);
    if (existing) {
      if (existing.status === 'paused') {
        this.resumeDownload(strId);
      }
      return;
    }

    if (Capacitor.isNativePlatform()) {
      // 1. Dispatch native foreground download service (stays alive even if swiped from recents!)
      const { subject, folder } = parseDownloadSubjectAndFolder(item);
      DownloadService.startDownload({
        id: strId,
        title: item.title || 'Lecture',
        subjectName: subject,
        folderPath: folder,
        duration: item.duration || 0,
        thumbnail: item.thumbnail || '',
        quality: `${variant.height}p`,
        playlistUrl: variant.url,
        totalBytes: variant.exactBytes || Math.round((variant.bandwidth / 8) * (item.duration || 3600))
      }).catch(err => {
        console.error('[DownloadManager] Native startDownload failed:', err);
      });

      // 2. Setup local proxy task immediately for smooth UI reaction
      const proxy = new NativeTaskProxy({
        id: strId,
        title: item.title,
        quality: `${variant.height}p`,
        percent: 0,
        downloadedBytes: 0,
        totalBytes: variant.exactBytes || Math.round((variant.bandwidth / 8) * (item.duration || 3600)),
        status: 'downloading'
      });
      this.activeDownloads.set(strId, proxy);
      this.acquireWakeLock();
      this.notify();
      return;
    }

    // Web Fallback
    if (this.queuedDownloads.some(q => String(q.item.id) === strId)) {
      return;
    }

    const task = new DownloadTask(this, item, variant);
    if (this.activeDownloads.size < this.maxConcurrentVideos) {
      this.activeDownloads.set(strId, task);
      this.acquireWakeLock();
      task.start();
    } else {
      this.queuedDownloads.push({ item, variant, task });
    }

    this.notify();
  }

  pauseDownload(itemId) {
    const strId = String(itemId);
    if (Capacitor.isNativePlatform()) {
      DownloadService.pauseDownload({ id: strId }).catch(() => {});
      const task = this.activeDownloads.get(strId);
      if (task) {
        task.status = 'paused';
        this.notify();
      }
      return;
    }

    const task = this.activeDownloads.get(strId);
    if (task && typeof task.pause === 'function') {
      task.pause();
      this.notify();
    }
  }

  resumeDownload(itemId) {
    const strId = String(itemId);
    if (Capacitor.isNativePlatform()) {
      DownloadService.resumeDownload({ id: strId }).catch(() => {});
      const task = this.activeDownloads.get(strId);
      if (task) {
        task.status = 'downloading';
        this.notify();
      }
      return;
    }

    const task = this.activeDownloads.get(strId);
    if (task && typeof task.resume === 'function') {
      this.acquireWakeLock();
      task.resume();
      this.notify();
    }
  }

  resumeInterrupted() {
    this.activeDownloads.forEach((task, id) => {
      if (task.status === 'paused' || task.status === 'error' || task.status === 'interrupted') {
        this.resumeDownload(id);
      }
    });
  }

  revokeLocalPdfObjectUrl(itemId) {
    const strId = String(itemId);
    const cachedUrl = this.localPdfObjectUrls.get(strId);
    if (cachedUrl) {
      try {
        URL.revokeObjectURL(cachedUrl);
      } catch (_) {}
      this.localPdfObjectUrls.delete(strId);
    }
  }

  async resolveCanonicalPdfUrl(item) {
    if (!item || typeof item !== 'object') {
      throw new Error('Invalid PDF item');
    }

    const candidates = [
      item.resolvedSourceUrl,
      item.directPdfUrl,
      item.rawFileUrl,
      item.raw_file_url,
      item.url,
    ];
    for (const candidate of candidates) {
      if (candidate && isDirectPdfSourceUrl(candidate)) {
        return unwrapProxiedPdfUrl(candidate);
      }
    }

    const rawUrl = String(item.url || '');
    const isPw = Boolean(
      item.isDynamicPw ||
      parseLxPdfParams(rawUrl) ||
      (item.batchId && item.subjectId) ||
      String(item.source || '').toLowerCase() === 'pw' ||
      rawUrl.includes('lxpdf') ||
      rawUrl.includes('space-z.ai')
    );

    if (isPw) {
      const resolvedPw = await pwApiService.resolvePdfUrl(item);
      const unwrappedPw = unwrapProxiedPdfUrl(resolvedPw);
      if (isDirectPdfSourceUrl(unwrappedPw)) {
        return unwrappedPw;
      }
    }

    const isNt = Boolean(
      item.isDynamicNt ||
      item.needsResolve ||
      rawUrl.includes('/dl/r/') ||
      ((item.contentId || item.id) && (item.courseId || item.course_id))
    );

    if (isNt) {
      const resolvedNt = await ntApiService.resolvePdfUrl(item);
      const unwrappedNt = unwrapProxiedPdfUrl(resolvedNt);
      if (isDirectPdfSourceUrl(unwrappedNt)) {
        return unwrappedNt;
      }
    }

    throw new Error('Could not resolve a direct PDF link for this document.');
  }

  async _removeLocalDownloadFiles(strId) {
    this.revokeLocalPdfObjectUrl(strId);

    if (Capacitor.isNativePlatform()) {
      try {
        await DownloadService.deleteDownload({ id: strId });
      } catch (e) {}
      try {
        await Filesystem.rmdir({
          path: `downloads/${strId}`,
          directory: Directory.Data,
          recursive: true,
        });
      } catch (e) {}
      try {
        const regFile = await Filesystem.readFile({
          path: 'downloads/registry.json',
          directory: Directory.Data,
          encoding: 'utf8',
        });
        const reg = JSON.parse(regFile.data || '[]');
        const filtered = reg.filter((r) => String(r.id) !== strId);
        if (filtered.length !== reg.length) {
          await Filesystem.writeFile({
            path: 'downloads/registry.json',
            data: JSON.stringify(filtered),
            directory: Directory.Data,
            encoding: 'utf8',
          });
        }
      } catch (_) {}
      return;
    }

    await deleteWebDownloadStorage(strId);
  }

  async cancelDownload(itemId) {
    const strId = String(itemId);
    if (Capacitor.isNativePlatform()) {
      DownloadService.cancelDownload({ id: strId }).catch(() => {});
      this.activeDownloads.delete(strId);
      await this._removeLocalDownloadFiles(strId).catch(() => {});
      this.notify();
      return;
    }

    const task = this.activeDownloads.get(strId);
    if (task && typeof task.cancel === 'function') {
      task.cancel();
      this.activeDownloads.delete(strId);
    } else {
      this.queuedDownloads = this.queuedDownloads.filter(q => String(q.item.id) !== strId);
    }

    await this._removeLocalDownloadFiles(strId).catch(() => {});
    this.checkQueue();
    this.notify();
  }

  async deleteDownload(itemId) {
    const strId = String(itemId);
    if (this.pendingDeletes.has(strId)) {
      return this.pendingDeletes.get(strId);
    }

    const deletePromise = (async () => {
      const task = this.activeDownloads.get(strId);
      if (task && typeof task.cancel === 'function') {
        task.cancel();
        this.activeDownloads.delete(strId);
      }
      this.queuedDownloads = this.queuedDownloads.filter((q) => String(q.item.id) !== strId);

      await this._removeLocalDownloadFiles(strId);

      const local = JSON.parse(localStorage.getItem('downloaded_lectures') || '[]');
      const updated = local.filter(d => String(d.id) !== strId);
      localStorage.setItem('downloaded_lectures', JSON.stringify(updated));
      this.checkQueue();
      this.notify();
    })();

    this.pendingDeletes.set(strId, deletePromise);
    try {
      await deletePromise;
    } finally {
      this.pendingDeletes.delete(strId);
    }
  }

  onTaskCompleted(itemId, task) {
    const strId = String(itemId);
    this.activeDownloads.delete(strId);

    try {
      const existing = JSON.parse(localStorage.getItem('downloaded_lectures') || '[]');
      const updated = existing.filter(d => String(d.id) !== strId);
      const { subject, folder } = parseDownloadSubjectAndFolder(task.item);
      // swPlaylistUrl: served by the Service Worker from IndexedDB on web
      const swPlaylistUrl = `/sw-hls/${strId}/index.m3u8`;
      let thumb = task.item.thumbnail || null;
      updated.unshift({
        id: task.item.id,
        title: task.item.title,
        subjectName: subject,
        folderPath: folder,
        duration: task.item.duration || 0,
        thumbnail: thumb,
        downloadedAt: new Date().toISOString(),
        path: `downloads/${task.item.id}`,
        quality: `${task.variant.height}p`,
        sizeBytes: task.downloadedBytes || task.totalBytes,
        formattedSize: formatBytes(task.downloadedBytes || task.totalBytes),
        swPlaylistUrl,
      });
      localStorage.setItem('downloaded_lectures', JSON.stringify(updated));

      // Asynchronously cache thumbnail offline if remote
      if (thumb && (thumb.startsWith('http://') || thumb.startsWith('https://'))) {
        cacheThumbnailLocally(thumb).then(cached => {
          if (cached && cached.startsWith('data:')) {
            const cur = JSON.parse(localStorage.getItem('downloaded_lectures') || '[]');
            const idx = cur.findIndex(d => String(d.id) === strId);
            if (idx !== -1) {
              cur[idx].thumbnail = cached;
              localStorage.setItem('downloaded_lectures', JSON.stringify(cur));
              this.notify();
            }
          }
        }).catch(() => {});
      }
    } catch (e) {
      console.warn('[DownloadManager] Failed to record completed download:', e);
    }

    this.checkQueue();
    this.notify();
  }

  async downloadPdf(item) {
    const strId = String(item.id);
    const fileName = `document_${strId}.pdf`;
    const folderDir = `downloads/${strId}`;
    const filePath = `${folderDir}/${fileName}`;
    const webAbortController = new AbortController();

    const proxy = new NativeTaskProxy({
      id: strId,
      title: item.title || 'PDF Document',
      quality: 'PDF',
      percent: 5,
      downloadedBytes: 0,
      totalBytes: 0,
      status: 'downloading',
    });
    proxy.cancel = () => {
      webAbortController.abort();
    };
    this.activeDownloads.set(strId, proxy);
    this.notify();

    try {
      let sizeBytes = 0;
      const sourceUrl = await this.resolveCanonicalPdfUrl(item);
      const candidates = getPdfProxyCandidatesForUrl(sourceUrl, getRotatedWorkers());
      if (candidates.length === 0) {
        throw new Error('No downloadable PDF candidate URL found.');
      }

      if (Capacitor.isNativePlatform()) {
        await Filesystem.mkdir({
          path: folderDir,
          directory: Directory.Data,
          recursive: true,
        }).catch(() => {});

        let progressListener = null;
        let fsProgressListener = null;
        let lastErr = null;
        let downloaded = false;

        try {
          try {
            progressListener = await DownloadService.addListener('downloadPdfProgress', (ev) => {
              if (String(ev?.id || '') !== strId) return;
              proxy.downloadedBytes = Number(ev.downloadedBytes || 0);
              proxy.totalBytes = Number(ev.totalBytes || 0);
              if (typeof ev.percent === 'number' && ev.percent >= 0) {
                proxy.percent = Math.min(99, Math.max(5, Math.round(ev.percent)));
              }
              this.notify();
            });
          } catch (_) {}

          for (const candidateUrl of candidates) {
            if (webAbortController.signal.aborted) {
              throw new Error('Download cancelled');
            }
            try {
              const nativeRes = await DownloadService.downloadPdfFile({
                id: strId,
                url: candidateUrl,
                path: filePath,
              });
              if (nativeRes?.sizeBytes >= 64) {
                sizeBytes = Number(nativeRes.sizeBytes);
                downloaded = true;
                break;
              }
              const stat = await Filesystem.stat({ path: filePath, directory: Directory.Data });
              if (stat?.size >= 64) {
                sizeBytes = Number(stat.size);
                downloaded = true;
                break;
              }
              throw new Error('Native PDF download produced empty file');
            } catch (nativeErr) {
              const errMsg = String(nativeErr?.message || nativeErr || '');
              const isUnimplemented =
                nativeErr?.code === 'UNIMPLEMENTED' ||
                errMsg.toLowerCase().includes('not implemented') ||
                errMsg.toLowerCase().includes('unimplemented');

              if (!isUnimplemented) {
                lastErr = nativeErr;
                continue;
              }

              // Fallback for existing APK v3.4.1 OTA builds: native Filesystem.downloadFile
              // streams directly on a background IO thread without JS heap or base64 overhead.
              try {
                const probe = await probePdfUrlCandidate(candidateUrl, {
                  signal: webAbortController.signal,
                  preferHeadFirst: true,
                });
                if (!probe.ok) {
                  throw new Error(probe.reason || 'Invalid PDF response');
                }

                if (!fsProgressListener) {
                  try {
                    fsProgressListener = await Filesystem.addListener('progress', (ev) => {
                      if (!ev?.url || ev.url !== candidateUrl) return;
                      proxy.downloadedBytes = Number(ev.bytes || 0);
                      proxy.totalBytes = Number(ev.contentLength || probe.contentLength || 0);
                      if (proxy.totalBytes > 0) {
                        proxy.percent = Math.min(99, Math.max(5, Math.round((proxy.downloadedBytes / proxy.totalBytes) * 100)));
                      }
                      this.notify();
                    });
                  } catch (_) {}
                }

                await Filesystem.downloadFile({
                  url: candidateUrl,
                  path: filePath,
                  directory: Directory.Data,
                  progress: true,
                  headers: {
                    Accept: 'application/pdf,application/octet-stream,*/*',
                    'Accept-Encoding': 'identity',
                  },
                });
                const stat = await Filesystem.stat({ path: filePath, directory: Directory.Data });
                if (!stat || Number(stat.size) < 64) {
                  throw new Error('Downloaded file is empty');
                }
                sizeBytes = Number(stat.size);
                downloaded = true;
                break;
              } catch (fsErr) {
                lastErr = fsErr;
                try {
                  await Filesystem.deleteFile({ path: filePath, directory: Directory.Data });
                } catch (_) {}
              }
            }
          }
        } finally {
          try { await progressListener?.remove?.(); } catch (_) {}
          try { await fsProgressListener?.remove?.(); } catch (_) {}
        }

        if (!downloaded) {
          throw lastErr || new Error('Failed to download PDF on device');
        }
      } else {
        let lastErr = null;
        let stored = false;

        for (const candidateUrl of candidates) {
          if (webAbortController.signal.aborted) {
            throw new Error('Download cancelled');
          }
          try {
            const res = await fetch(candidateUrl, { signal: webAbortController.signal });
            if (!res.ok) {
              try { await res.body?.cancel?.(); } catch (_) {}
              throw new Error(`HTTP ${res.status}`);
            }

            const streamResult = await streamResponseToWebPdf(strId, fileName, res, (received, total) => {
              proxy.downloadedBytes = received;
              proxy.totalBytes = total || 0;
              proxy.percent = total > 0
                ? Math.min(99, Math.max(5, Math.round((received / total) * 100)))
                : Math.min(95, proxy.percent + 1);
              this.notify();
            });
            sizeBytes = streamResult.sizeBytes;
            stored = true;
            break;
          } catch (err) {
            if (webAbortController.signal.aborted) throw err;
            lastErr = err;
          }
        }

        if (!stored) {
          throw lastErr || new Error('Failed to download PDF');
        }
      }

      this.revokeLocalPdfObjectUrl(strId);
      proxy.percent = 100;
      proxy.downloadedBytes = sizeBytes;
      proxy.totalBytes = sizeBytes;
      proxy.status = 'completed';
      this.activeDownloads.delete(strId);

      const { subject, folder } = parseDownloadSubjectAndFolder(item);
      const record = {
        id: strId,
        title: item.title,
        name: item.name || item.title,
        type: 'pdf',
        source: item.source || null,
        courseId: item.courseId || item.course_id || null,
        course_id: item.course_id || item.courseId || null,
        contentId: item.contentId || null,
        batchId: item.batchId || null,
        subjectId: item.subjectId || null,
        scheduleId: item.scheduleId || null,
        attachmentId: item.attachmentId || null,
        isDynamicPw: Boolean(item.isDynamicPw),
        isDynamicNt: Boolean(item.isDynamicNt),
        subject_name: item.subject_name || item.subjectName || subject,
        book_title: item.book_title || null,
        chapter_title: item.chapter_title || null,
        subjectName: subject,
        folderPath: folder,
        path: filePath,
        url: sourceUrl,
        resolvedSourceUrl: sourceUrl,
        sizeBytes: sizeBytes,
        formattedSize: formatBytes(sizeBytes),
        downloadedAt: new Date().toISOString()
      };

      const existing = JSON.parse(localStorage.getItem('downloaded_lectures') || '[]');
      const updated = [record, ...existing.filter(d => String(d.id) !== strId)];
      localStorage.setItem('downloaded_lectures', JSON.stringify(updated));

      if (Capacitor.isNativePlatform()) {
        try {
          let reg = [];
          try {
            const regFile = await Filesystem.readFile({
              path: 'downloads/registry.json',
              directory: Directory.Data,
              encoding: 'utf8'
            });
            reg = JSON.parse(regFile.data || '[]');
          } catch (e) {}
          const filtered = reg.filter(r => String(r.id) !== strId);
          filtered.unshift(record);
          await Filesystem.writeFile({
            path: 'downloads/registry.json',
            data: JSON.stringify(filtered),
            directory: Directory.Data,
            encoding: 'utf8'
          });
        } catch (e) {
          console.warn('[DownloadManager] Failed to update registry.json for PDF:', e);
        }
      }

      this.notify();
      return record;
    } catch (err) {
      console.error('[DownloadManager] downloadPdf error:', err);
      this.activeDownloads.delete(strId);
      this.notify();
      throw err;
    }
  }

  async openPdf(item) {
    if (Capacitor.isNativePlatform()) {
      try {
        await DownloadService.openPdf({ path: item.path || `downloads/${item.id}/document_${item.id}.pdf` });
        return true;
      } catch (e) {
        console.warn('[DownloadManager] openPdf native intent failed, falling back to URL:', e);
      }
    }
    const sourceUrl = await this.resolveCanonicalPdfUrl(item).catch(() => item?.url || '');
    if (sourceUrl) {
      window.open(sourceUrl, '_blank', 'noopener,noreferrer');
    }
    return false;
  }

  async getPdfLocalUrl(item) {
    if (!item) return '';
    const strId = String(item.id);
    const fileName = `document_${strId}.pdf`;
    const relPath = item.path || `downloads/${strId}/${fileName}`;

    if (Capacitor.isNativePlatform()) {
      try {
        const stat = await Filesystem.stat({
          path: relPath,
          directory: Directory.Data,
        });
        if (!stat || Number(stat.size) < 64) {
          return '';
        }

        const { uri } = await Filesystem.getUri({
          path: relPath,
          directory: Directory.Data,
        });
        if (uri) {
          const converted = Capacitor.convertFileSrc(uri);
          if (converted) return converted;
        }

        // Only decode base64 for small (< 15 MB) files if convertFileSrc is unavailable
        if (Number(stat.size) <= 15 * 1024 * 1024) {
          const result = await Filesystem.readFile({
            path: relPath,
            directory: Directory.Data,
          });
          if (result && result.data) {
            const bytes = base64ToUint8Array(result.data);
            const blob = new Blob([bytes], { type: 'application/pdf' });
            this.revokeLocalPdfObjectUrl(strId);
            const objUrl = URL.createObjectURL(blob);
            this.localPdfObjectUrls.set(strId, objUrl);
            return objUrl;
          }
        }
      } catch (e) {
        console.warn('[DownloadManager] Native local PDF lookup missed:', e?.message || e);
      }
      return '';
    }

    try {
      const localBlob = await readWebDownloadBlob(strId, fileName, 'application/pdf');
      if (localBlob && localBlob.size >= 64) {
        if (typeof navigator !== 'undefined' && navigator.serviceWorker?.controller) {
          return `/sw-pdf/${encodeURIComponent(strId)}/${encodeURIComponent(fileName)}`;
        }
        const existingObjUrl = this.localPdfObjectUrls.get(strId);
        if (existingObjUrl) return existingObjUrl;
        const objUrl = URL.createObjectURL(localBlob);
        this.localPdfObjectUrls.set(strId, objUrl);
        return objUrl;
      }
    } catch (e) {
      console.warn('[DownloadManager] Web local PDF lookup error:', e?.message || e);
    }

    return '';
  }

  _triggerAnchorDownload(href, fileName) {
    const a = document.createElement('a');
    a.href = href;
    a.download = fileName;
    a.rel = 'noopener noreferrer';
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
  }

  async saveToDevice(item) {
    const strId = String(item.id);
    const fileName = getDescriptivePdfFileName(item);
    const localFileName = `document_${strId}.pdf`;
    const relPath = item.path || `downloads/${strId}/${localFileName}`;

    if (Capacitor.isNativePlatform()) {
      let existsOnDisk = false;
      try {
        const stat = await Filesystem.stat({ path: relPath, directory: Directory.Data });
        existsOnDisk = Boolean(stat && Number(stat.size) >= 64);
      } catch (_) {}

      if (!existsOnDisk) {
        await this.downloadPdf(item);
      }
      return await DownloadService.saveToDeviceDownloads({
        path: relPath,
        fileName: fileName,
      });
    }

    // Web Case 1: Serve directly from local offline storage (OPFS/IDB) with zero RAM
    const existingBlob = await readWebDownloadBlob(strId, localFileName, 'application/pdf').catch(() => null);
    if (existingBlob && existingBlob.size >= 64) {
      if (typeof navigator !== 'undefined' && navigator.serviceWorker?.controller) {
        const swDownloadUrl = `/sw-pdf/${encodeURIComponent(strId)}/${encodeURIComponent(localFileName)}?download=1&filename=${encodeURIComponent(fileName)}`;
        this._triggerAnchorDownload(swDownloadUrl, fileName);
        return { success: true, mode: 'sw-local' };
      }
      const objUrl = URL.createObjectURL(existingBlob);
      this._triggerAnchorDownload(objUrl, fileName);
      setTimeout(() => {
        try { URL.revokeObjectURL(objUrl); } catch (_) {}
      }, 60000);
      return { success: true, mode: 'opfs-local' };
    }

    // Web Case 2: Resolve canonical PDF URL cleanly (never blob: or unresolved dynamic link)
    const sourceUrl = await this.resolveCanonicalPdfUrl(item);
    const workers = getRotatedWorkers();

    // Strategy A: Zero-RAM Cloudflare Worker streaming download (`Content-Disposition: attachment`)
    for (const gw of workers) {
      const attachUrl = buildWorkerAttachmentDownloadUrl(sourceUrl, fileName, gw);
      if (!attachUrl) continue;
      try {
        const headRes = await fetch(attachUrl, { method: 'HEAD' });
        const disp = (headRes.headers?.get('content-disposition') || '').toLowerCase();
        const ctype = (headRes.headers?.get('content-type') || '').toLowerCase();
        if (headRes.ok && disp.includes('attachment') && !ctype.includes('text/html') && !ctype.includes('application/json')) {
          this._triggerAnchorDownload(attachUrl, fileName);
          return { success: true, mode: 'worker-attachment' };
        }
      } catch (_) {}
    }

    // Strategy B: Stream candidate directly to OPFS / chunked IDB Blob and download without double heap buffering
    const candidates = getPdfProxyCandidatesForUrl(sourceUrl, workers);
    const tempId = `tmp_save_${strId}`;
    let lastErr = null;

    for (const candidateUrl of candidates) {
      try {
        const res = await fetch(candidateUrl);
        if (!res.ok) {
          try { await res.body?.cancel?.(); } catch (_) {}
          throw new Error(`HTTP ${res.status}`);
        }
        await streamResponseToWebPdf(tempId, localFileName, res);
        const streamedBlob = await readWebDownloadBlob(tempId, localFileName, 'application/pdf');
        if (!streamedBlob || streamedBlob.size < 64) {
          throw new Error('Streamed PDF was empty');
        }
        const objUrl = URL.createObjectURL(streamedBlob);
        this._triggerAnchorDownload(objUrl, fileName);
        setTimeout(() => {
          try { URL.revokeObjectURL(objUrl); } catch (_) {}
          deleteWebDownloadStorage(tempId).catch(() => {});
        }, 60000);
        return { success: true, mode: 'streamed-blob' };
      } catch (err) {
        lastErr = err;
        await deleteWebDownloadStorage(tempId).catch(() => {});
      }
    }

    throw lastErr || new Error('Failed to download PDF to device');
  }

  getVideoExportState(itemId) {
    return this.activeVideoExports.get(String(itemId)) || null;
  }

  async _readLocalHlsPlaylist(strId) {
    const candidates = ['index.m3u8', 'sw_index.m3u8'];
    if (!Capacitor.isNativePlatform()) {
      for (const name of candidates) {
        try {
          const text = await readWebDownloadText(strId, name);
          if (text && text.trim()) {
            return text;
          }
        } catch (_) {}
      }
    }
    for (const name of candidates) {
      try {
        const res = await Filesystem.readFile({
          path: `downloads/${strId}/${name}`,
          directory: Directory.Data,
          encoding: 'utf8'
        });
        if (res && typeof res.data === 'string' && res.data.trim()) {
          return res.data;
        }
      } catch (e) {}
    }
    return null;
  }

  async _readLocalSegmentBytes(strId, fileName, nativeBaseUrl) {
    if (Capacitor.isNativePlatform() && nativeBaseUrl) {
      try {
        const res = await fetch(`${nativeBaseUrl}/${fileName}`);
        if (res.ok) {
          return new Uint8Array(await res.arrayBuffer());
        }
      } catch (e) {}
    } else if (!Capacitor.isNativePlatform()) {
      try {
        const localBlob = await readWebDownloadBlob(strId, fileName, 'video/mp2t');
        if (localBlob && localBlob.size > 0) {
          return new Uint8Array(await localBlob.arrayBuffer());
        }
      } catch (_) {}
      try {
        const res = await fetch(`/sw-hls/${strId}/${fileName}`);
        if (res.ok) {
          return new Uint8Array(await res.arrayBuffer());
        }
      } catch (e) {}
    }

    const fileRes = await Filesystem.readFile({
      path: `downloads/${strId}/${fileName}`,
      directory: Directory.Data
    });
    if (!fileRes || !fileRes.data) {
      throw new Error(`Missing downloaded segment: ${fileName}`);
    }
    if (typeof Blob !== 'undefined' && fileRes.data instanceof Blob) {
      return new Uint8Array(await fileRes.data.arrayBuffer());
    }
    return base64ToUint8Array(fileRes.data);
  }

  _createNativeChunkedVideoSink(fileName) {
    const STAGE_LIMIT = 1024 * 1024;
    let stagedChunks = [];
    let stagedBytes = 0;
    let initialized = false;
    let targetDir = Directory.Documents;
    let targetPath = `NextBridge/${fileName}`;
    let friendlyLocation = `Documents/NextBridge/${fileName}`;

    const flushStage = async () => {
      if (stagedBytes === 0) return;
      const merged = new Uint8Array(stagedBytes);
      let offset = 0;
      for (const c of stagedChunks) {
        merged.set(c, offset);
        offset += c.byteLength;
      }
      stagedChunks = [];
      stagedBytes = 0;

      const b64 = uint8ArrayToBase64(merged);
      if (!initialized) {
        try {
          await Filesystem.writeFile({
            path: targetPath,
            directory: targetDir,
            data: b64,
            recursive: true
          });
        } catch (docsErr) {
          // Android 11+ Scoped Storage without MANAGE_EXTERNAL_STORAGE rejects direct java.io.File writes to Documents.
          // Fall back to app external storage (Android/data/<pkg>/files/Exports) which works cleanly on APK 3.4.1.
          targetDir = Directory.External;
          targetPath = `Exports/${fileName}`;
          friendlyLocation = `Android/data/com.nextbridgedev.admin/files/Exports/${fileName}`;
          await Filesystem.writeFile({
            path: targetPath,
            directory: targetDir,
            data: b64,
            recursive: true
          });
        }
        initialized = true;
      } else {
        await Filesystem.appendFile({
          path: targetPath,
          directory: targetDir,
          data: b64
        });
      }
    };

    return {
      async writeChunk(chunk) {
        if (!chunk || chunk.byteLength === 0) return;
        stagedChunks.push(chunk);
        stagedBytes += chunk.byteLength;
        if (stagedBytes >= STAGE_LIMIT) {
          await flushStage();
        }
      },
      async finalize() {
        await flushStage();
        let uri = '';
        try {
          const uriRes = await Filesystem.getUri({ path: targetPath, directory: targetDir });
          uri = uriRes?.uri || '';
        } catch (e) {}
        return { method: 'filesystem', location: friendlyLocation, uri };
      },
      async abort() {
        stagedChunks = [];
        stagedBytes = 0;
        if (initialized) {
          try {
            await Filesystem.deleteFile({ path: targetPath, directory: targetDir });
          } catch (e) {}
        }
      }
    };
  }

  async _createWebVideoSink(fileName, fileHandle, mimeType = 'video/mp2t') {
    if (fileHandle) {
      const writable = await fileHandle.createWritable();
      return {
        async writeChunk(chunk) {
          if (chunk && chunk.byteLength > 0) {
            await writable.write(chunk);
          }
        },
        async finalize() {
          await writable.close();
          return { method: 'file-picker', location: fileName };
        },
        async abort() {
          try {
            await writable.abort();
          } catch (e) {}
        }
      };
    }

    const parts = [];
    return {
      async writeChunk(chunk) {
        if (chunk && chunk.byteLength > 0) {
          parts.push(chunk);
        }
      },
      async finalize() {
        const blob = new Blob(parts, { type: mimeType });
        parts.length = 0;
        const blobUrl = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = blobUrl;
        a.download = fileName;
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
        setTimeout(() => URL.revokeObjectURL(blobUrl), 60000);
        return { method: 'blob-download', location: fileName };
      },
      async abort() {
        parts.length = 0;
      }
    };
  }

  async saveVideoToDevice(item, options = {}) {
    const strId = String(item?.id || '');
    if (!strId) throw new Error('Invalid video item.');
    if (this.activeVideoExports.has(strId)) {
      throw new Error('Video export is already in progress for this lecture.');
    }

    const metaItem = { ...(this.getDownloadedItem(strId) || {}), ...item };
    let fileName = getDescriptiveVideoFileName(metaItem, 'ts');

    // Must prompt File System Access picker immediately inside user-gesture context on Chromium desktop.
    let fileHandle = null;
    if (!Capacitor.isNativePlatform() && typeof window !== 'undefined' && typeof window.showSaveFilePicker === 'function') {
      try {
        fileHandle = await window.showSaveFilePicker({
          suggestedName: fileName,
          types: [{ description: 'MPEG-TS Video', accept: { 'video/mp2t': ['.ts'] } }]
        });
      } catch (err) {
        if (err && err.name === 'AbortError') {
          return { success: false, cancelled: true };
        }
        fileHandle = null;
      }
    }

    const emitProgress = (completed, total) => {
      const percent = total > 0 ? Math.min(100, Math.round((completed / total) * 100)) : 0;
      const state = { id: strId, fileName, percent, completed, total };
      this.activeVideoExports.set(strId, state);
      if (typeof options.onProgress === 'function') {
        options.onProgress(state);
      }
      if (completed === total || completed === 0 || completed % 5 === 0 || percent === 100) {
        this.notify();
      }
    };

    this.acquireWakeLock();
    emitProgress(0, 1);

    let sink = null;

    try {
      const playlistText = await this._readLocalHlsPlaylist(strId);
      if (!playlistText) {
        // Fallback if offline download was stored directly as video.mp4
        try {
          const directMp4 = await Filesystem.readFile({
            path: `downloads/${strId}/video.mp4`,
            directory: Directory.Data
          });
          if (directMp4?.data) {
            if (!fileHandle) {
              fileName = getDescriptiveVideoFileName(metaItem, 'mp4');
            }
            sink = Capacitor.isNativePlatform()
              ? this._createNativeChunkedVideoSink(fileName)
              : await this._createWebVideoSink(fileName, fileHandle, 'video/mp4');
            await sink.writeChunk(base64ToUint8Array(directMp4.data));
            emitProgress(1, 1);
            const destInfo = await sink.finalize();
            return { success: true, fileName, ...destInfo };
          }
        } catch (e) {}
        throw new Error('Offline video files could not be found on this device.');
      }

      sink = Capacitor.isNativePlatform()
        ? this._createNativeChunkedVideoSink(fileName)
        : await this._createWebVideoSink(fileName, fileHandle, 'video/mp2t');

      const { segments } = parseLocalHlsPlaylist(playlistText);

      let nativeBaseUrl = '';
      if (Capacitor.isNativePlatform()) {
        try {
          const uriInfo = await Filesystem.getUri({
            path: `downloads/${strId}`,
            directory: Directory.Data
          });
          if (uriInfo?.uri) {
            nativeBaseUrl = Capacitor.convertFileSrc(uriInfo.uri);
          }
        } catch (e) {}
      }

      let totalBytesOut = 0;
      const totalSegments = segments.length;
      emitProgress(0, totalSegments);

      for (let i = 0; i < totalSegments; i++) {
        const seg = segments[i];
        const segBytes = await this._readLocalSegmentBytes(strId, seg.fileName, nativeBaseUrl);
        if (i === 0 && !isMpegTsBuffer(segBytes)) {
          throw new Error('Downloaded segment is not valid MPEG-TS data.');
        }
        await sink.writeChunk(segBytes);
        totalBytesOut += segBytes.byteLength;
        emitProgress(i + 1, totalSegments);
      }

      if (totalBytesOut === 0) {
        throw new Error('Offline video stream is empty.');
      }

      const destInfo = await sink.finalize();
      return { success: true, fileName, totalBytes: totalBytesOut, ...destInfo };
    } catch (err) {
      if (sink) await sink.abort();
      throw err;
    } finally {
      this.activeVideoExports.delete(strId);
      this.releaseWakeLock();
      this.notify();
    }
  }

  async sharePdf(item) {
    const strId = String(item.id);
    const fileName = getDescriptivePdfFileName(item);
    const localFileName = `document_${strId}.pdf`;
    let relPath = item.path || `downloads/${strId}/${localFileName}`;

    if (Capacitor.isNativePlatform()) {
      let existsOnDisk = false;
      try {
        const stat = await Filesystem.stat({ path: relPath, directory: Directory.Data });
        existsOnDisk = Boolean(stat && Number(stat.size) >= 64);
      } catch (_) {}

      if (!existsOnDisk) {
        await this.downloadPdf(item);
        relPath = `downloads/${strId}/${localFileName}`;
      }
      return await DownloadService.sharePdf({
        path: relPath,
        title: item.title || 'Study Notes',
        fileName: fileName
      });
    }

    const sourceUrl = await this.resolveCanonicalPdfUrl(item).catch(() => item?.url || '');
    const localBlob = await readWebDownloadBlob(strId, localFileName, 'application/pdf').catch(() => null);

    try {
      if (navigator.share) {
        if (localBlob && localBlob.size > 0 && localBlob.size <= 50 * 1024 * 1024) {
          const file = new File([localBlob], fileName, { type: 'application/pdf' });
          if (navigator.canShare && navigator.canShare({ files: [file] })) {
            await navigator.share({
              title: item.title || 'Study Notes',
              files: [file]
            });
            return true;
          }
        }

        if (sourceUrl) {
          await navigator.share({
            title: item.title || 'Study Notes',
            url: sourceUrl
          });
          return true;
        }
      }
    } catch (e) {
      console.warn('[DownloadManager] Web share failed:', e);
    }

    if (sourceUrl) {
      window.open(sourceUrl, '_blank', 'noopener,noreferrer');
    }
    return false;
  }

  getStorageDetails() {
    try {
      const items = JSON.parse(localStorage.getItem('downloaded_lectures') || '[]');
      let videoCount = 0;
      let videoSizeBytes = 0;
      let pdfCount = 0;
      let pdfSizeBytes = 0;

      items.forEach(item => {
        const size = Number(item.sizeBytes) || 0;
        if (item.type === 'pdf') {
          pdfCount++;
          pdfSizeBytes += size;
        } else {
          videoCount++;
          videoSizeBytes += size;
        }
      });

      const totalSizeBytes = videoSizeBytes + pdfSizeBytes;
      return {
        totalItems: items.length,
        totalSizeBytes,
        formattedTotalSize: formatBytes(totalSizeBytes),
        videoCount,
        videoSizeBytes,
        formattedVideoSize: formatBytes(videoSizeBytes),
        pdfCount,
        pdfSizeBytes,
        formattedPdfSize: formatBytes(pdfSizeBytes),
        items
      };
    } catch (e) {
      return {
        totalItems: 0,
        totalSizeBytes: 0,
        formattedTotalSize: '0 B',
        videoCount: 0,
        videoSizeBytes: 0,
        formattedVideoSize: '0 B',
        pdfCount: 0,
        pdfSizeBytes: 0,
        formattedPdfSize: '0 B',
        items: []
      };
    }
  }

  isDownloaded(itemId) {
    const strId = String(itemId);
    try {
      const local = JSON.parse(localStorage.getItem('downloaded_lectures') || '[]');
      return local.some(d => String(d.id) === strId);
    } catch (e) {
      return false;
    }
  }

  isDownloading(itemId) {
    const strId = String(itemId);
    return this.activeDownloads.has(strId);
  }

  getDownloadedItem(itemId) {
    const strId = String(itemId);
    try {
      const local = JSON.parse(localStorage.getItem('downloaded_lectures') || '[]');
      return local.find(d => String(d.id) === strId) || null;
    } catch (e) {
      return null;
    }
  }

  checkQueue() {
    while (this.activeDownloads.size < this.maxConcurrentVideos && this.queuedDownloads.length > 0) {
      const next = this.queuedDownloads.shift();
      this.activeDownloads.set(String(next.item.id), next.task);
      this.acquireWakeLock();
      next.task.start();
    }

    if (this.activeDownloads.size === 0) {
      this.releaseWakeLock();
    }
  }
}

/**
 * Web / Browser Fallback Task
 */
class DownloadTask {
  constructor(manager, item, variant) {
    this.manager = manager;
    this.item = item;
    this.variant = variant;
    this.status = 'queued';
    this.downloadedBytes = 0;
    this.totalBytes = variant.exactBytes || Math.round((variant.bandwidth / 8) * (item.duration || 3600));
    this.speedBytesPerSec = 0;
    this.etaSeconds = 0;
    this.percent = 0;
    this.abortController = null;
    this.allSegments = [];
    this.completedSegments = new Set();
    this.modifiedPlaylist = [];
    this.lastBytes = 0;
    this.lastTime = Date.now();
    this.speedInterval = null;
  }

  toPublicState() {
    return {
      id: this.item.id,
      title: this.item.title,
      quality: `${this.variant.height}p`,
      percent: this.percent,
      downloadedBytes: this.downloadedBytes,
      totalBytes: this.totalBytes,
      formattedDownloaded: formatBytes(this.downloadedBytes),
      formattedTotal: formatBytes(this.totalBytes),
      speed: formatSpeed(this.speedBytesPerSec),
      eta: formatTimeRemaining(this.etaSeconds),
      status: this.status
    };
  }

  startSpeedTracker() {
    this.lastTime = Date.now();
    this.lastBytes = this.downloadedBytes;
    this.speedInterval = setInterval(() => {
      const now = Date.now();
      const timeDiff = (now - this.lastTime) / 1000;
      if (timeDiff >= 1) {
        const bytesDiff = this.downloadedBytes - this.lastBytes;
        this.speedBytesPerSec = Math.max(0, Math.round(bytesDiff / timeDiff));
        const rem = Math.max(0, this.totalBytes - this.downloadedBytes);
        this.etaSeconds = this.speedBytesPerSec > 0 ? rem / this.speedBytesPerSec : 0;
        this.lastTime = now;
        this.lastBytes = this.downloadedBytes;
        this.manager.notify();
      }
    }, 1000);
  }

  stopSpeedTracker() {
    if (this.speedInterval) {
      clearInterval(this.speedInterval);
      this.speedInterval = null;
    }
    this.speedBytesPerSec = 0;
    this.etaSeconds = 0;
  }

  async start() {
    this.status = 'downloading';
    this.abortController = new AbortController();
    this.startSpeedTracker();

    try {
      const baseDir = `downloads/${this.item.id}`;
      if (Capacitor.isNativePlatform()) {
        await Filesystem.mkdir({ path: baseDir, directory: Directory.Data, recursive: true }).catch(() => {});
      }

      const res = await fetch(this.variant.url, { signal: this.abortController.signal });
      if (!res.ok) throw new Error('Variant playlist fetch failed');
      const text = await res.text();

      const basePrefix = this.variant.url.substring(0, this.variant.url.lastIndexOf('/') + 1);
      const lines = text.split('\n');
      this.allSegments = [];
      this.modifiedPlaylist = [];
      let segIdx = 0;

      for (const line of lines) {
        const trimmed = line.trim();
        if (trimmed && !trimmed.startsWith('#')) {
          const segUrl = trimmed.startsWith('http') ? trimmed : basePrefix + trimmed;
          const localName = `segment_${segIdx}.ts`;
          this.allSegments.push({ url: segUrl, localName, index: segIdx });
          this.modifiedPlaylist.push(localName);
          segIdx++;
        } else {
          this.modifiedPlaylist.push(line);
        }
      }

      await this.downloadSegmentsInParallel();
    } catch (err) {
      if (this.abortController?.signal.aborted) return;
      console.error('[DownloadTask] Failed:', err);
      this.status = 'error';
      this.stopSpeedTracker();
      this.manager.notify();
    }
  }

  async downloadSegmentsInParallel() {
    const baseDir = `downloads/${this.item.id}`;
    const pending = this.allSegments.filter(s => !this.completedSegments.has(s.index));

    if (pending.length === 0) {
      await this.finishDownload();
      return;
    }

    let queueIdx = 0;
    const signal = this.abortController.signal;

    const worker = async () => {
      while (queueIdx < pending.length) {
        if (signal.aborted || this.status === 'paused' || this.status === 'cancelled') return;

        const myIdx = queueIdx++;
        const seg = pending[myIdx];
        let downloaded = false;

        for (let attempt = 1; attempt <= 3; attempt++) {
          if (signal.aborted || this.status === 'paused' || this.status === 'cancelled') return;
          try {
            const res = await fetch(seg.url, { signal });
            if (!res.ok) {
              throw new Error(`HTTP ${res.status}`);
            }
            const blob = await res.blob();
            if (!blob || blob.size === 0) {
              throw new Error('Empty segment');
            }

            if (Capacitor.isNativePlatform()) {
              const buffer = await blob.arrayBuffer();
              const base64 = this.arrayBufferToBase64(buffer);
              await Filesystem.writeFile({
                path: `${baseDir}/${seg.localName}`,
                data: base64,
                directory: Directory.Data
              });
            } else {
              // Web: store directly as Blob in OPFS / IDB (zero base64 overhead)
              await writeWebSegmentBlob(this.item.id, seg.localName, blob);
            }

            this.completedSegments.add(seg.index);
            this.downloadedBytes += blob.size;

            const pct = Math.min(99, Math.round((this.completedSegments.size / this.allSegments.length) * 100));
            this.percent = pct;
            this.manager.notify();
            downloaded = true;
            break;
          } catch (e) {
            if (signal.aborted || this.status === 'paused' || this.status === 'cancelled') return;
            if (attempt < 3) {
              await new Promise(r => setTimeout(r, 400 * attempt));
            }
          }
        }

        if (!downloaded) {
          console.warn(`[DownloadTask] Segment ${seg.index} failed after retries`);
        }
      }
    };

    const workers = [];
    for (let w = 0; w < Math.min(this.manager.fetchConcurrency, pending.length); w++) {
      workers.push(worker());
    }

    await Promise.all(workers);

    if (this.completedSegments.size >= this.allSegments.length) {
      await this.finishDownload();
    } else if (!signal.aborted && this.status !== 'paused' && this.status !== 'cancelled') {
      this.status = 'error';
      this.stopSpeedTracker();
      this.manager.notify();
    }
  }

  async finishDownload() {
    const baseDir = `downloads/${this.item.id}`;
    const localPlaylistText = this.modifiedPlaylist.join('\n');

    if (Capacitor.isNativePlatform()) {
      await Filesystem.writeFile({
        path: `${baseDir}/index.m3u8`,
        data: localPlaylistText,
        directory: Directory.Data,
        encoding: 'utf8'
      });
    } else {
      await writeWebTextFile(this.item.id, 'index.m3u8', localPlaylistText);
      const swPlaylist = this.modifiedPlaylist.map(line => {
        const trimmed = line.trim();
        if (trimmed && !trimmed.startsWith('#')) {
          return `/sw-hls/${this.item.id}/${trimmed}`;
        }
        return line;
      });
      await writeWebTextFile(this.item.id, 'sw_index.m3u8', swPlaylist.join('\n'));
    }

    this.percent = 100;
    this.status = 'done';
    this.stopSpeedTracker();
    this.manager.onTaskCompleted(this.item.id, this);
  }

  pause() {
    this.status = 'paused';
    if (this.abortController) {
      this.abortController.abort();
      this.abortController = null;
    }
    this.stopSpeedTracker();
  }

  resume() {
    if (this.status === 'paused') {
      this.start();
    }
  }

  cancel() {
    this.status = 'cancelled';
    if (this.abortController) {
      this.abortController.abort();
      this.abortController = null;
    }
    this.stopSpeedTracker();
  }

  arrayBufferToBase64(buffer) {
    let binary = '';
    const bytes = new Uint8Array(buffer);
    const len = bytes.byteLength;
    for (let i = 0; i < len; i++) {
      binary += String.fromCharCode(bytes[i]);
    }
    return window.btoa(binary);
  }
}

export const downloadManager = new DownloadManagerService();
