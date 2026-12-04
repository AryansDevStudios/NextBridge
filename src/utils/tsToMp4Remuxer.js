import muxjs from 'mux.js';

const TransmuxerCtor =
  muxjs?.mp4?.Transmuxer ||
  muxjs?.default?.mp4?.Transmuxer;

/**
 * Sanitize a string segment for filesystem-safe file names.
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
 * Derive a clean, descriptive `.mp4` filename matching NextBridge PDF naming conventions.
 * @param {object} item
 * @returns {string}
 */
export function getDescriptiveVideoFileName(item) {
  if (!item) return 'Lecture.mp4';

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
  return `${sanitized}.mp4`;
}

/**
 * Parse a local offline HLS playlist (`index.m3u8` or `sw_index.m3u8`).
 * Returns ordered segment filenames, summed #EXTINF duration, and discontinuity markers.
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
  let pendingDiscontinuity = false;

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;

    if (line.startsWith('#')) {
      if (line.startsWith('#EXT-X-KEY:')) {
        const methodMatch = line.match(/METHOD=([^,\s]+)/i);
        const method = methodMatch ? methodMatch[1].toUpperCase() : '';
        if (method && method !== 'NONE') {
          throw new Error(`Encrypted HLS stream (${method}) cannot be converted directly to MP4.`);
        }
      } else if (line.startsWith('#EXT-X-MAP:')) {
        throw new Error('fMP4 HLS map streams are not supported for TS remuxing.');
      } else if (line.startsWith('#EXT-X-DISCONTINUITY')) {
        pendingDiscontinuity = true;
      } else if (line.startsWith('#EXTINF:')) {
        const durStr = line.slice(8).split(',')[0];
        const dur = parseFloat(durStr);
        if (Number.isFinite(dur) && dur > 0) {
          pendingDurationSec = dur;
        }
      }
      continue;
    }

    // Normalize both relative segment names (`segment_0.ts`) and SW URLs (`/sw-hls/<id>/segment_0.ts`)
    let fileName = line;
    const swMatch = line.match(/^\/sw-hls\/[^/]+\/(.+)$/);
    if (swMatch) {
      fileName = swMatch[1];
    }

    segments.push({
      fileName,
      durationSec: pendingDurationSec,
      discontinuityBefore: pendingDiscontinuity,
    });
    totalDurationSec += pendingDurationSec;
    pendingDurationSec = 0;
    pendingDiscontinuity = false;
  }

  if (segments.length === 0) {
    throw new Error('No video segments found in offline playlist.');
  }

  return { segments, totalDurationSec };
}

/**
 * Patch duration fields inside an ISO BMFF `ftyp` + `moov` init segment (`mvhd`, `tkhd`, `mdhd`)
 * so standalone MP4 players show exact lecture duration instead of 0xFFFFFFFF.
 * @param {Uint8Array} initBytes
 * @param {number} durationSec
 * @returns {Uint8Array}
 */
export function patchInitSegmentDuration(initBytes, durationSec) {
  if (!initBytes || initBytes.byteLength < 16 || !Number.isFinite(durationSec) || durationSec <= 0) {
    return initBytes;
  }

  const out = new Uint8Array(initBytes);
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength);

  const readType = (offset) =>
    String.fromCharCode(out[offset], out[offset + 1], out[offset + 2], out[offset + 3]);

  const toTicks = (sec, timescale) => {
    const scale = timescale > 0 ? timescale : 90000;
    const ticks = Math.round(sec * scale);
    return Math.max(1, Math.min(0xfffffffe, ticks));
  };

  let movieTimescale = 90000;

  const walkBoxes = (start, end, visitor) => {
    let pos = start;
    while (pos + 8 <= end) {
      const size = view.getUint32(pos, false);
      if (size < 8 || pos + size > end) break;
      const type = readType(pos + 4);
      visitor(type, pos, pos + size);
      pos += size;
    }
  };

  walkBoxes(0, out.byteLength, (topType, topStart, topEnd) => {
    if (topType !== 'moov') return;

    // First pass: capture mvhd timescale and patch mvhd duration
    walkBoxes(topStart + 8, topEnd, (childType, cStart, cEnd) => {
      if (childType === 'mvhd' && cStart + 28 <= cEnd && out[cStart + 8] === 0) {
        movieTimescale = view.getUint32(cStart + 20, false) || 90000;
        view.setUint32(cStart + 24, toTicks(durationSec, movieTimescale), false);
      }
    });

    // Second pass: patch tkhd and mdhd inside every trak
    walkBoxes(topStart + 8, topEnd, (childType, cStart, cEnd) => {
      if (childType !== 'trak') return;
      walkBoxes(cStart + 8, cEnd, (trakChild, tStart, tEnd) => {
        if (trakChild === 'tkhd' && tStart + 32 <= tEnd && out[tStart + 8] === 0) {
          view.setUint32(tStart + 28, toTicks(durationSec, movieTimescale), false);
        } else if (trakChild === 'mdia') {
          walkBoxes(tStart + 8, tEnd, (mdiaChild, mStart, mEnd) => {
            if (mdiaChild === 'mdhd' && mStart + 28 <= mEnd && out[mStart + 8] === 0) {
              const mediaTimescale = view.getUint32(mStart + 20, false) || 90000;
              view.setUint32(mStart + 24, toTicks(durationSec, mediaTimescale), false);
            }
          });
        }
      });
    });
  });

  return out;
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
 * Check quickly whether a segment buffer looks like MPEG-TS (`0x47` sync byte on 188-byte stride).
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

/**
 * Create a streaming lossless TS -> fragmented MP4 remuxer session (no re-encoding).
 * Emits sequential MP4 chunks via `onChunk(Uint8Array)` as segments are pushed.
 *
 * @param {{ durationSec?: number, onChunk: (chunk: Uint8Array) => (void|Promise<void>) }} options
 */
export function createTsToMp4Remuxer({ durationSec = 0, onChunk }) {
  if (typeof TransmuxerCtor !== 'function') {
    throw new Error('mux.js Transmuxer is unavailable in this environment.');
  }
  if (typeof onChunk !== 'function') {
    throw new Error('onChunk callback is required.');
  }

  const transmuxer = new TransmuxerCtor({ keepOriginalTimestamps: false });
  let wroteInit = false;
  let totalBytesOut = 0;
  let chunkQueue = Promise.resolve();

  const enqueueChunk = (chunk) => {
    if (!chunk || chunk.byteLength === 0) return;
    totalBytesOut += chunk.byteLength;
    chunkQueue = chunkQueue.then(() => onChunk(chunk));
  };

  transmuxer.on('data', (segment) => {
    if (!wroteInit && segment.initSegment && segment.initSegment.byteLength > 0) {
      const patchedInit = patchInitSegmentDuration(segment.initSegment, durationSec);
      enqueueChunk(patchedInit);
      wroteInit = true;
    }
    if (segment.data && segment.data.byteLength > 0) {
      enqueueChunk(segment.data);
    }
  });

  return {
    /**
     * Push one `.ts` segment and flush its `moof` + `mdat` fragment immediately
     * so memory usage remains bounded for long lectures.
     * @param {Uint8Array} tsBytes
     * @param {{ discontinuityBefore?: boolean, elapsedSec?: number }} [meta]
     */
    async pushSegment(tsBytes, meta = {}) {
      if (!tsBytes || tsBytes.byteLength === 0) return;
      if (!isMpegTsBuffer(tsBytes)) {
        throw new Error('Segment is not valid MPEG-TS data.');
      }

      if (meta.discontinuityBefore && Number.isFinite(meta.elapsedSec) && meta.elapsedSec > 0) {
        transmuxer.setBaseMediaDecodeTime(Math.round(meta.elapsedSec * 90000));
      }

      transmuxer.push(tsBytes);
      transmuxer.flush();
      await chunkQueue;
    },

    async finish() {
      await chunkQueue;
      return {
        wroteInit,
        totalBytesOut,
      };
    },
  };
}
