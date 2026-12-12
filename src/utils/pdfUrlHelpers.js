/**
 * Shared PDF URL unwrapping, validation, candidate generation, and lightweight
 * range-probe utilities used across PwApiService, NtApiService, DownloadManager,
 * and VideoPlayer.
 */

import { getNextWorkerBase, getRotatedWorkers } from './workerPool.js';

const UNRESOLVED_DYNAMIC_PATTERNS = [
  '/dl/r/',
  '/api/lxpdf',
  '/api/resolve-pdf',
  '/api/getpdf',
  'space-z.ai/api/',
];

export function isEphemeralOrLocalPdfUrl(url) {
  if (!url || typeof url !== 'string') return false;
  const trimmed = url.trim().toLowerCase();
  return (
    trimmed.startsWith('blob:') ||
    trimmed.startsWith('data:') ||
    trimmed.startsWith('file:') ||
    trimmed.startsWith('capacitor:') ||
    trimmed.startsWith('ionic:') ||
    trimmed.startsWith('/_capacitor_file_') ||
    trimmed.includes('/_capacitor_file_/') ||
    trimmed.startsWith('/sw-pdf/') ||
    trimmed.includes('/sw-pdf/')
  );
}

/**
 * Unwraps nested proxy wrappers (/api/proxy?url=, /nt/api/proxy?url=,
 * /proxy/pdf?url=, corsproxy-bppd.onrender.com/proxy?url=, /api/pw-static/)
 * back to the canonical upstream PDF URL.
 */
export function unwrapProxiedPdfUrl(url) {
  if (!url || typeof url !== 'string') return '';
  let current = url.trim();
  if (!current || isEphemeralOrLocalPdfUrl(current)) {
    return current;
  }

  for (let hop = 0; hop < 4; hop += 1) {
    let next = current;

    if (
      current.includes('/api/proxy?url=') ||
      current.includes('/nt/api/proxy?url=') ||
      current.includes('/proxy/pdf?url=') ||
      current.includes('corsproxy-bppd.onrender.com/proxy?url=')
    ) {
      try {
        const parsed = new URL(current, 'https://placeholder.local');
        const inner = parsed.searchParams.get('url');
        if (inner && inner.trim() && inner.trim() !== current) {
          next = inner.trim();
        }
      } catch {
        // Leave current intact if URL parsing fails
      }
    } else if (current.includes('/api/pw-static/')) {
      const idx = current.indexOf('/api/pw-static/');
      const rel = current.slice(idx + '/api/pw-static/'.length).replace(/^\/+/, '').trim();
      if (rel) {
        next = `https://static.pw.live/${rel}`;
      }
    }

    if (next === current) break;
    current = next;
  }

  return current;
}

export function isUnresolvedDynamicPdfUrl(url) {
  if (!url || typeof url !== 'string') return true;
  const trimmed = url.trim();
  if (!trimmed) return true;

  const unwrapped = unwrapProxiedPdfUrl(trimmed);
  const lower = unwrapped.toLowerCase();

  for (const pattern of UNRESOLVED_DYNAMIC_PATTERNS) {
    if (lower.includes(pattern)) {
      return true;
    }
  }

  try {
    const parsed = new URL(unwrapped);
    if (parsed.hostname === 'static.pw.live') {
      const relPath = parsed.pathname.replace(/^\/+/, '');
      if (relPath.length < 5) return true;
    }
  } catch {
    return true;
  }

  return false;
}

/**
 * Returns true only when `url` resolves to a direct upstream HTTP(S) PDF URL
 * (not an ephemeral blob/local URI, bare domain, or unresolved redirect endpoint).
 */
export function isDirectPdfSourceUrl(url) {
  if (!url || typeof url !== 'string') return false;
  if (isEphemeralOrLocalPdfUrl(url)) return false;

  const unwrapped = unwrapProxiedPdfUrl(url);
  if (!/^https?:\/\//i.test(unwrapped)) return false;
  if (isUnresolvedDynamicPdfUrl(unwrapped)) return false;

  try {
    const parsed = new URL(unwrapped);
    const cleanPath = parsed.pathname.replace(/^\/+|\/+$/g, '');
    return cleanPath.length >= 5;
  } catch {
    return false;
  }
}

export function parseLxPdfParams(url) {
  if (!url || typeof url !== 'string' || !url.includes('/api/lxpdf')) {
    return null;
  }
  try {
    const parsed = new URL(url, 'https://placeholder.local');
    return {
      batchId: parsed.searchParams.get('batchId') || '',
      subjectId: parsed.searchParams.get('subjectId') || '',
      pdfId: parsed.searchParams.get('pdfId') || '',
      attachmentId: parsed.searchParams.get('attachmentId') || '',
    };
  } catch {
    return null;
  }
}

export function isPdfProxyCandidateUrl(url) {
  if (!url || typeof url !== 'string') return false;
  return (
    url.includes('/api/proxy?url=') ||
    url.includes('/nt/api/proxy?url=') ||
    url.includes('/api/pw-static/')
  );
}

export function normalizePdfTitleFilename(title, fallback = 'document.pdf') {
  const cleaned = String(title || fallback)
    .replace(/[\\/:*?"<>|\r\n\0]+/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 140) || fallback;
  return cleaned.toLowerCase().endsWith('.pdf') ? cleaned : `${cleaned}.pdf`;
}

export function buildWorkerAttachmentDownloadUrl(url, filename = 'document.pdf', workerBase = '') {
  const targetUrl = unwrapProxiedPdfUrl(url);
  if (!targetUrl || !/^https?:\/\//i.test(targetUrl)) return '';
  const base = (workerBase || getNextWorkerBase()).replace(/\/+$/, '');
  const safeName = normalizePdfTitleFilename(filename);
  const params = new URLSearchParams({
    url: targetUrl,
    download: '1',
    filename: safeName,
  });
  return `${base}/api/proxy?${params.toString()}`;
}

export function getPdfProxyCandidatesForUrl(url, rotatedWorkers = [], options = {}) {
  if (!url || typeof url !== 'string') return [];
  const rawUrl = url.trim();
  if (!rawUrl || isEphemeralOrLocalPdfUrl(rawUrl)) return [];

  const targetUrl = unwrapProxiedPdfUrl(rawUrl);
  if (!/^https?:\/\//i.test(targetUrl)) return [];

  const {
    isNative = typeof window !== 'undefined' && (
      Boolean(window.Capacitor?.isNativePlatform?.()) ||
      window.location?.protocol === 'capacitor:' ||
      window.location?.protocol === 'ionic:'
    ),
    origin = (typeof window !== 'undefined' && window.location?.origin) ? window.location.origin : '',
  } = options;

  const encodedTarget = encodeURIComponent(targetUrl);
  const candidates = [];

  if (targetUrl.includes('cloudfront.net')) {
    candidates.push(targetUrl);
  }

  const cfWorkers = Array.isArray(rotatedWorkers) && rotatedWorkers.length > 0
    ? rotatedWorkers
    : getRotatedWorkers();

  for (const gw of cfWorkers) {
    candidates.push(`${String(gw).replace(/\/+$/, '')}/api/proxy?url=${encodedTarget}`);
  }

  if (targetUrl.includes('static.pw.live')) {
    const relativePath = targetUrl.replace(/^https?:\/\/static\.pw\.live\/?/, '').trim();
    if (relativePath && relativePath.length > 4) {
      if (!isNative && origin && origin.startsWith('http')) {
        candidates.push(`${origin}/api/pw-static/${relativePath}`);
      }
      candidates.push(`https://nextbridgeweb.netlify.app/api/pw-static/${relativePath}`);
    }
  }

  candidates.push(targetUrl);
  return Array.from(new Set(candidates.filter(Boolean)));
}

export function hasPdfMagicBytes(bytes) {
  if (!bytes || bytes.length < 5) return false;
  // Allow optional UTF-8 BOM or up to 16 leading whitespace bytes
  let offset = 0;
  if (bytes[0] === 0xEF && bytes[1] === 0xBB && bytes[2] === 0xBF) {
    offset = 3;
  }
  while (offset < Math.min(bytes.length - 5, 16) && (bytes[offset] === 0x20 || bytes[offset] === 0x09 || bytes[offset] === 0x0A || bytes[offset] === 0x0D)) {
    offset += 1;
  }
  return (
    bytes[offset] === 0x25 && // %
    bytes[offset + 1] === 0x50 && // P
    bytes[offset + 2] === 0x44 && // D
    bytes[offset + 3] === 0x46 && // F
    bytes[offset + 4] === 0x2D // -
  );
}

export function parseContentLengthFromHeaders(headers) {
  if (!headers || typeof headers.get !== 'function') return 0;
  const contentRange = headers.get('content-range') || '';
  const rangeMatch = contentRange.match(/\/(\d+)$/);
  if (rangeMatch?.[1]) {
    const total = Number(rangeMatch[1]);
    if (Number.isFinite(total) && total > 0) return total;
  }
  const len = Number(headers.get('content-length') || 0);
  return Number.isFinite(len) && len > 0 ? len : 0;
}

/**
 * Lightweight verification that probes a candidate URL without downloading the
 * entire file into memory. Sends a HEAD pre-check when `preferHeadOnLarge` is set
 * (recommended on Native CapacitorHttp), then verifies `%PDF-` magic header or
 * `application/pdf` Content-Type using `Range: bytes=0-1023` + stream cancel.
 */
export async function probePdfUrlCandidate(candidateUrl, options = {}) {
  const {
    fetchImpl = fetch,
    signal,
    timeoutMs = 9000,
    preferHeadFirst = false,
  } = options;

  const runFetch = async (init = {}) => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const onExternalAbort = () => controller.abort();
    if (signal) {
      if (signal.aborted) {
        clearTimeout(timer);
        throw new DOMException('Aborted', 'AbortError');
      }
      signal.addEventListener('abort', onExternalAbort, { once: true });
    }
    try {
      return await fetchImpl(candidateUrl, { ...init, signal: controller.signal });
    } finally {
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onExternalAbort);
    }
  };

  let headLength = 0;
  if (preferHeadFirst) {
    try {
      const headRes = await runFetch({ method: 'HEAD' });
      const headType = (headRes.headers?.get('content-type') || '').toLowerCase();
      headLength = parseContentLengthFromHeaders(headRes.headers);
      const acceptRanges = (headRes.headers?.get('accept-ranges') || '').toLowerCase();
      if (headRes.ok) {
        if (headType.includes('text/html') || headType.includes('application/json')) {
          return { ok: false, status: headRes.status, reason: `Non-PDF content-type: ${headType}` };
        }
        // If server doesn't advertise byte ranges (or explicitly rejects them) on a confirmed/large PDF,
        // avoid triggering a full-file GET across native CapacitorHttp bridge.
        const looksPdf = headType.includes('application/pdf') || unwrapProxiedPdfUrl(candidateUrl).toLowerCase().includes('.pdf');
        if (looksPdf && (acceptRanges === 'none' || (!acceptRanges.includes('bytes') && headLength > 5 * 1024 * 1024))) {
          return {
            ok: true,
            status: headRes.status,
            url: candidateUrl,
            contentType: headType || 'application/pdf',
            contentLength: headLength,
          };
        }
      }
    } catch (err) {
      if (err?.name === 'AbortError' && signal?.aborted) throw err;
    }
  }

  const res = await runFetch({
    method: 'GET',
    headers: { Range: 'bytes=0-1023' },
  });

  if (!res.ok && res.status !== 206) {
    return { ok: false, status: res.status, reason: `HTTP ${res.status}` };
  }

  const contentType = (res.headers?.get('content-type') || '').toLowerCase();
  if (contentType.includes('text/html') || contentType.includes('application/json')) {
    try { await res.body?.cancel?.(); } catch {}
    return { ok: false, status: res.status, reason: `Non-PDF content-type: ${contentType}` };
  }

  const contentLength = parseContentLengthFromHeaders(res.headers) || headLength;
  let firstChunk = null;

  if (res.body && typeof res.body.getReader === 'function') {
    const reader = res.body.getReader();
    try {
      const { value } = await reader.read();
      if (value) firstChunk = value;
    } finally {
      try { await reader.cancel(); } catch {}
    }
  } else if (typeof res.arrayBuffer === 'function') {
    const len = Number(res.headers?.get('content-length') || 0);
    if (len <= 256 * 1024) {
      firstChunk = new Uint8Array(await res.arrayBuffer());
    }
  }

  const magicValid = firstChunk ? hasPdfMagicBytes(firstChunk) : false;
  const pdfHeaderValid = contentType.includes('application/pdf');
  const octetPdfUrl = contentType.includes('octet-stream') && unwrapProxiedPdfUrl(candidateUrl).toLowerCase().includes('.pdf');

  if (!magicValid && !pdfHeaderValid && !octetPdfUrl) {
    return {
      ok: false,
      status: res.status,
      reason: `Unverified response (${contentType || 'no content-type'})`,
    };
  }

  return {
    ok: true,
    status: res.status,
    url: candidateUrl,
    contentType: contentType || 'application/pdf',
    contentLength,
    magicValid,
  };
}
