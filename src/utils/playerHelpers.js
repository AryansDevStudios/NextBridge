export function formatSeekTime(seconds) {
  if (!seconds || isNaN(seconds) || seconds < 0) seconds = 0;
  const total = Math.floor(seconds);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const pad = (n) => n.toString().padStart(2, '0');
  if (h > 0) return `${h}:${pad(m)}:${pad(s)}`;
  return `${pad(m)}:${pad(s)}`;
}

export function isEncryptedNtDownloadUrl(rawUrl) {
  return typeof rawUrl === 'string' && /\/file_library\/videos\/download\//i.test(rawUrl);
}

export function isLikelyBrokenNtHlsUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.includes('channel_vod_non_drm_hls')) {
    return false;
  }

  // Legacy regex erroneously mapped *_video_VOD240p30 to channel_vod_non_drm_hls/*_D240p30.m3u8
  if (/\/channel_vod_non_drm_hls\/\d+\/[^/]*[^\d/][^/]*\//i.test(rawUrl)) {
    return true;
  }

  // Live-turned-VOD hashes >= 20 digits use fileHash.slice(14), not fileHash.slice(-7)
  const numericMatch = rawUrl.match(/\/channel_vod_non_drm_hls\/\d+\/(\d{20,})\/\1_(\d+)\.m3u8/i);
  if (numericMatch && numericMatch[2] !== numericMatch[1].slice(14)) {
    return true;
  }

  return false;
}

export function convertDownloadUrlToHls(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') return rawUrl;
  if (rawUrl.includes('.m3u8')) return rawUrl;

  // 1. NextToppers 3-segment numeric channel VOD download URL: /download/<vdcPrefix>/<midFolder>/<numericHash>[_quality][.mp4]
  const match3 = rawUrl.match(/(?:file_library\/videos\/download|\/download\/)\/(\d+)\/[^/]+\/(\d{10,})(?:_(?:240|360|480|720|1080|auto))?(?:\.mp4)?$/i);
  if (match3) {
    const vdcPrefix = match3[1];
    const fileHash = match3[2];
    const hashSuffix = fileHash.length >= 20 ? fileHash.slice(14) : fileHash.slice(-7);
    return `https://dbil3go8szhu6.cloudfront.net/file_library/videos/channel_vod_non_drm_hls/${vdcPrefix}/${fileHash}/${fileHash}_${hashSuffix}.m3u8`;
  }

  // 2. NextToppers 2-segment numeric channel VOD download URL: /download/<vdcPrefix>/<numericHash>[_quality][.mp4]
  const match2 = rawUrl.match(/(?:file_library\/videos\/download|\/download\/)\/(\d+)\/(\d{10,})(?:_(?:240|360|480|720|1080|auto))?(?:\.mp4)?$/i);
  if (match2) {
    const vdcPrefix = match2[1];
    const fileHash = match2[2];
    const hashSuffix = fileHash.length >= 20 ? fileHash.slice(14) : fileHash.slice(-7);
    return `https://dbil3go8szhu6.cloudfront.net/file_library/videos/channel_vod_non_drm_hls/${vdcPrefix}/${fileHash}/${fileHash}_${hashSuffix}.m3u8`;
  }

  return rawUrl;
}

export function isMediaPackageDvrUrl(rawUrl) {
  return typeof rawUrl === 'string' && /\/out\/v1\/.*\.m3u8/i.test(rawUrl);
}

export function isMediaPackageUrlMissingStart(rawUrl) {
  return isMediaPackageDvrUrl(rawUrl) && !/[?&]start=\d+/i.test(rawUrl);
}

function normalizeEpochSeconds(val) {
  if (val == null || val === '') return null;
  const num = Number(val);
  if (!Number.isFinite(num) || num <= 0) return null;
  const secs = num > 1e12 ? Math.floor(num / 1000) : Math.floor(num);
  return secs > 1000000000 ? secs : null;
}

/**
 * Append MediaPackage `?start=<liveFrom>` (and `&end=<liveTo>` once an ended live session has settled)
 * so CloudFront `/out/v1/.../index.m3u8` serves the full DVR event timeline or complete past VOD instead of a 60s window.
 */
export function appendMediaPackageTimeWindow(
  rawUrl,
  liveFrom,
  liveTo = null,
  liveStatus = null,
  nowEpochSec = Math.floor(Date.now() / 1000),
) {
  if (!isMediaPackageDvrUrl(rawUrl)) return rawUrl;

  const startSec = normalizeEpochSeconds(liveFrom);
  if (!startSec) return rawUrl;

  // Don't append future start timestamps for upcoming streams that haven't begun yet
  if (Number(liveStatus) === 0 && startSec > nowEpochSec + 60) {
    return rawUrl;
  }
  if (nowEpochSec < startSec - 60) {
    return rawUrl;
  }

  try {
    const u = new URL(rawUrl);
    if (!u.searchParams.has('start')) {
      u.searchParams.set('start', String(startSec));
    }

    const endSec = normalizeEpochSeconds(liveTo);
    const isCurrentlyLive = liveStatus != null && liveStatus !== '' && Number(liveStatus) === 1;
    if (!isCurrentlyLive && endSec && endSec > startSec && nowEpochSec > endSec + 120 && !u.searchParams.has('end')) {
      u.searchParams.set('end', String(endSec));
    }
    return u.toString();
  } catch {
    return rawUrl;
  }
}

export const PLAYBACK_SPEED_MIN = 0.25;
export const PLAYBACK_SPEED_NORMAL_MAX = 2;
export const PLAYBACK_SPEED_EXTENDED_MAX = 5;
export const PLAYBACK_SPEED_STEP = 0.25;
export const BASE_PLAYBACK_SPEEDS = [0.25, 0.5, 0.75, 1, 1.25, 1.5, 1.75, 2];
export const EXTENDED_PLAYBACK_SPEEDS = [2.25, 2.5, 3, 3.5, 4, 5];

export function clampPlaybackSpeed(targetSpeed, fallback = 1) {
  const raw = parseFloat(targetSpeed);
  const base = Number.isFinite(raw) ? raw : fallback;
  const rounded = Math.round(base * 100) / 100;
  return Math.max(PLAYBACK_SPEED_MIN, Math.min(PLAYBACK_SPEED_EXTENDED_MAX, rounded));
}

export function shouldExpandSpeedSlider(speed, currentlyExpanded = false) {
  const clamped = clampPlaybackSpeed(speed);
  if (clamped >= PLAYBACK_SPEED_NORMAL_MAX) return true;
  if (clamped <= PLAYBACK_SPEED_NORMAL_MAX - PLAYBACK_SPEED_STEP) return false;
  return Boolean(currentlyExpanded);
}
