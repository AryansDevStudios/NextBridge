import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  appendMediaPackageTimeWindow,
  clampPlaybackSpeed,
  convertDownloadUrlToHls,
  isEncryptedNtDownloadUrl,
  isLikelyBrokenNtHlsUrl,
  isMediaPackageUrlMissingStart,
  shouldExpandSpeedSlider,
} from './playerHelpers.js';

test('convertDownloadUrlToHls derives 6-char suffix for 20-digit hashes and 7-char for 21-digit hashes', () => {
  const url20 = 'https://dylnd2lqy6eys.cloudfront.net/file_library/videos/download/4942254/1796304750_8794749308695299/17963044795582694521_240';
  assert.equal(
    convertDownloadUrlToHls(url20),
    'https://dbil3go8szhu6.cloudfront.net/file_library/videos/channel_vod_non_drm_hls/4942254/17963044795582694521/17963044795582694521_694521.m3u8',
  );

  const url21 = 'https://dylnd2lqy6eys.cloudfront.net/file_library/videos/download/4942210/1796305335_8393749559477485/179630389588866479242_720';
  assert.equal(
    convertDownloadUrlToHls(url21),
    'https://dbil3go8szhu6.cloudfront.net/file_library/videos/channel_vod_non_drm_hls/4942210/179630389588866479242/179630389588866479242_6479242.m3u8',
  );
});

test('convertDownloadUrlToHls does not fabricate channel_vod_non_drm_hls for video_VOD files', () => {
  const vodUrl = 'https://dylnd2lqy6eys.cloudfront.net/file_library/videos/download/4930705/1795191838_5109756400907026/1795175849634_428704373158664800_video_VOD240p30';
  assert.equal(convertDownloadUrlToHls(vodUrl), vodUrl);
  assert.equal(isEncryptedNtDownloadUrl(vodUrl), true);
});

test('isLikelyBrokenNtHlsUrl flags legacy wrong suffix and bogus video_VOD HLS URLs', () => {
  assert.equal(
    isLikelyBrokenNtHlsUrl('https://dbil3go8szhu6.cloudfront.net/file_library/videos/channel_vod_non_drm_hls/4942254/17963044795582694521/17963044795582694521_2694521.m3u8'),
    true,
  );
  assert.equal(
    isLikelyBrokenNtHlsUrl('https://dbil3go8szhu6.cloudfront.net/file_library/videos/channel_vod_non_drm_hls/4930705/1795175849634_428704373158664800_video_VOD240p30/1795175849634_428704373158664800_video_VOD240p30_D240p30.m3u8'),
    true,
  );
  assert.equal(
    isLikelyBrokenNtHlsUrl('https://dbil3go8szhu6.cloudfront.net/file_library/videos/channel_vod_non_drm_hls/4942254/17963044795582694521/17963044795582694521_694521.m3u8'),
    false,
  );
  assert.equal(
    isLikelyBrokenNtHlsUrl('https://dylnd2lqy6eys.cloudfront.net/file_library/videos/vod_non_drm_ios/4930705/1795175862_6002354787888545/s/1795175849634_428704373158664800_video_VOD.m3u8'),
    false,
  );
});

test('appendMediaPackageTimeWindow appends ?start= for active live DVR and ?start=&end= for ended classes', () => {
  const baseLive = 'https://d1oxe6vjn5slmc.cloudfront.net/out/v1/add3f5cf95c748ea91e6117fd6ca7607/index.m3u8';
  assert.equal(isMediaPackageUrlMissingStart(baseLive), true);

  // Active live class (now is 1000s after liveFrom, within scheduled liveTo)
  assert.equal(
    appendMediaPackageTimeWindow(baseLive, '1796383714', '1796394600', 1, 1796384714),
    `${baseLive}?start=1796383714`,
  );

  // Ended class (> 2 mins past liveTo, liveStatus !== 1) gets bounded VOD &end= too
  assert.equal(
    appendMediaPackageTimeWindow(baseLive, '1796383714', '1796394600', 2, 1796396000),
    `${baseLive}?start=1796383714&end=1796394600`,
  );

  // Upcoming class (future liveFrom) keeps raw URL untouched
  assert.equal(
    appendMediaPackageTimeWindow(baseLive, '1796396400', '1796407200', 0, 1796387465),
    baseLive,
  );

  // Already has start= param -> never duplicates
  const withStart = `${baseLive}?start=1796383714`;
  assert.equal(isMediaPackageUrlMissingStart(withStart), false);
  assert.equal(
    appendMediaPackageTimeWindow(withStart, '1796383714', '1796394600', 1, 1796384714),
    withStart,
  );
});

test('clampPlaybackSpeed enforces 0.25x to 5x bounds and shouldExpandSpeedSlider expands at 2x', () => {
  assert.equal(clampPlaybackSpeed(0.1), 0.25);
  assert.equal(clampPlaybackSpeed(0.25), 0.25);
  assert.equal(clampPlaybackSpeed(1.5), 1.5);
  assert.equal(clampPlaybackSpeed(2.25), 2.25);
  assert.equal(clampPlaybackSpeed(5), 5);
  assert.equal(clampPlaybackSpeed(8.5), 5);
  assert.equal(clampPlaybackSpeed('bad', 1.25), 1.25);

  assert.equal(shouldExpandSpeedSlider(0.25, false), false);
  assert.equal(shouldExpandSpeedSlider(1.5, false), false);
  assert.equal(shouldExpandSpeedSlider(2, false), true);
  assert.equal(shouldExpandSpeedSlider(3.5, false), true);
  assert.equal(shouldExpandSpeedSlider(1.9, true), true);
  assert.equal(shouldExpandSpeedSlider(1.75, true), false);
});
