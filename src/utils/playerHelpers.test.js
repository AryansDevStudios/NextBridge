import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  convertDownloadUrlToHls,
  isEncryptedNtDownloadUrl,
  isLikelyBrokenNtHlsUrl,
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
