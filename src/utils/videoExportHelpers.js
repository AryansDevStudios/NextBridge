/**
 * Sanitize a string segment for filesystem-safe video filenames.
 */
function sanitizePart(str) {
  return String(str || '')
    .replace(/\.(mp4|ts|m3u8|pdf)$/i, '')
    .replace(/[\\/:*?"<>|&]+/g, '_')
    .replace(/\s+/g, '_')
    .replace(/_+/g, '_')
    .replace(/^_|_$/g, '')
    .trim();
}

/**
 * Derive a clean, descriptive `.ts` (or specified extension) video filename.
 * @param {object} item
 * @param {string} [ext='ts']
 * @returns {string}
 */
export function getDescriptiveVideoFileName(item, ext = 'ts') {
  const cleanExt = String(ext || 'ts').replace(/^\./, '') || 'ts';
  if (!item) return `Lecture.${cleanExt}`;

  const rawTitle = String(item.title || item.name || 'Lecture')
    .trim()
    .replace(/\.(mp4|ts|m3u8)$/i, '');

  let rawSubject = String(item.subject_name || item.subjectName || '').trim();
  rawSubject = rawSubject.replace(/^(NCERT|CBSE PYQ):\s*/i, '');
  if (rawSubject.includes('/')) {
    rawSubject = rawSubject.split('/')[0].trim();
  }

  const parts = [rawTitle];
  const quality = String(item.quality || '').trim();
  if (quality && !rawTitle.toLowerCase().includes(quality.toLowerCase())) {
    parts.push(quality);
  }
  if (rawSubject && !rawTitle.toLowerCase().includes(rawSubject.toLowerCase())) {
    parts.push(rawSubject);
  }

  const sanitized = sanitizePart(parts.join('_')).slice(0, 140) || 'Lecture';
  return `${sanitized}.${cleanExt}`;
}

/**
 * Parse a local offline HLS playlist (`index.m3u8` or `sw_index.m3u8`).
 * Returns ordered segment filenames and summed `#EXTINF` duration.
 * @param {string} m3u8Text
 */
export function parseLocalHlsPlaylist(m3u8Text) {
  if (!m3u8Text || typeof m3u8Text !== 'string') {
    throw new Error('Offline playlist is empty or missing.');
  }

  const lines = m3u8Text.split(/\r?\n/);
  const segments = [];
  let totalDurationSec = 0;
  let pendingDurationSec = 0;

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;

    if (line.startsWith('#')) {
      if (line.startsWith('#EXT-X-KEY:')) {
        const methodMatch = line.match(/METHOD=([^,\s]+)/i);
        const method = methodMatch ? methodMatch[1].toUpperCase() : '';
        if (method && method !== 'NONE') {
          throw new Error(`Encrypted HLS stream (${method}) cannot be exported directly.`);
        }
      } else if (line.startsWith('#EXT-X-MAP:')) {
        throw new Error('Segmented fMP4 playlists with EXT-X-MAP cannot be exported as raw TS.');
      } else if (line.startsWith('#EXTINF:')) {
        const durStr = line.slice(8).split(',')[0];
        const dur = parseFloat(durStr);
        if (Number.isFinite(dur) && dur > 0) {
          pendingDurationSec = dur;
        }
      }
      continue;
    }

    let fileName = line;
    const swMatch = line.match(/^\/sw-hls\/[^/]+\/(.+)$/);
    if (swMatch) {
      fileName = swMatch[1];
    }

    segments.push({
      fileName,
      durationSec: pendingDurationSec,
    });
    totalDurationSec += pendingDurationSec;
    pendingDurationSec = 0;
  }

  if (segments.length === 0) {
    throw new Error('No video segments found in offline playlist.');
  }

  return { segments, totalDurationSec };
}

/**
 * Convert Uint8Array to base64 safely in 32KB slices (avoids call-stack overflow).
 */
export function uint8ArrayToBase64(bytes) {
  if (!bytes || bytes.byteLength === 0) return '';
  if (typeof globalThis.btoa === 'function') {
    const CHUNK = 0x8000;
    const parts = [];
    for (let i = 0; i < bytes.byteLength; i += CHUNK) {
      const slice = bytes.subarray(i, Math.min(i + CHUNK, bytes.byteLength));
      parts.push(String.fromCharCode.apply(null, slice));
    }
    return globalThis.btoa(parts.join(''));
  }
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64');
}

/**
 * Convert base64 string into a Uint8Array cleanly across browsers and Node.
 */
export function base64ToUint8Array(base64) {
  if (!base64) return new Uint8Array(0);
  if (typeof globalThis.atob === 'function') {
    const binary = globalThis.atob(base64);
    const len = binary.length;
    const bytes = new Uint8Array(len);
    for (let i = 0; i < len; i++) {
      bytes[i] = binary.charCodeAt(i);
    }
    return bytes;
  }
  const buf = Buffer.from(base64, 'base64');
  return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
}

/**
 * Check quickly whether a buffer begins with an MPEG-TS 0x47 sync byte (188-byte stride).
 */
export function isMpegTsBuffer(bytes) {
  if (!bytes || bytes.byteLength < 4) return false;
  if (bytes[0] === 0x47) return true;
  const searchLimit = Math.min(bytes.byteLength, 512);
  for (let i = 0; i < searchLimit; i++) {
    if (bytes[i] === 0x47 && (i + 188 >= bytes.byteLength || bytes[i + 188] === 0x47)) {
      return true;
    }
  }
  return false;
}
