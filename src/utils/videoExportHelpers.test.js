import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  base64ToUint8Array,
  getDescriptiveVideoFileName,
  isMpegTsBuffer,
  parseLocalHlsPlaylist,
  uint8ArrayToBase64,
} from './videoExportHelpers.js';

test('getDescriptiveVideoFileName produces clean .ts filename with quality and subject', () => {
  assert.equal(
    getDescriptiveVideoFileName({
      title: 'Fundamentals of Partnership | L2.mp4',
      subjectName: 'Accounts/Class 12',
      quality: '720p',
    }),
    'Fundamentals_of_Partnership_L2_720p_Accounts.ts',
  );
  assert.equal(getDescriptiveVideoFileName(null), 'Lecture.ts');
  assert.equal(getDescriptiveVideoFileName({ title: 'Demo' }, 'mp4'), 'Demo.mp4');
});

test('parseLocalHlsPlaylist parses segments, strips /sw-hls prefix, and sums durations', () => {
  const parsed = parseLocalHlsPlaylist([
    '#EXTM3U',
    '#EXT-X-TARGETDURATION:10',
    '#EXTINF:10.000,',
    '/sw-hls/35013/segment_0.ts',
    '#EXTINF:8.500,',
    'segment_1.ts',
    '#EXT-X-ENDLIST',
  ].join('\n'));

  assert.equal(parsed.segments.length, 2);
  assert.equal(parsed.segments[0].fileName, 'segment_0.ts');
  assert.equal(parsed.segments[1].fileName, 'segment_1.ts');
  assert.equal(parsed.totalDurationSec, 18.5);
});

test('parseLocalHlsPlaylist rejects encrypted AES-128 streams', () => {
  assert.throws(
    () =>
      parseLocalHlsPlaylist(
        '#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI="key.bin"\n#EXTINF:10,\nsegment_0.ts\n',
      ),
    /Encrypted HLS stream/,
  );
});

test('uint8ArrayToBase64 and base64ToUint8Array round-trip large payloads cleanly', () => {
  const sample = new Uint8Array(70000);
  for (let i = 0; i < sample.length; i++) sample[i] = i & 0xff;
  const decoded = base64ToUint8Array(uint8ArrayToBase64(sample));
  assert.deepEqual(decoded, sample);
});

test('isMpegTsBuffer validates 0x47 sync byte and rejects non-TS binary', () => {
  const ts = new Uint8Array(188 * 2);
  ts[0] = 0x47;
  ts[188] = 0x47;
  assert.equal(isMpegTsBuffer(ts), true);

  const nonTs = new Uint8Array([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70]);
  assert.equal(isMpegTsBuffer(nonTs), false);
});
