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

