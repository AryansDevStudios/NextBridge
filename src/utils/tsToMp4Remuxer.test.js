import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  base64ToUint8Array,
  createTsToMp4Remuxer,
  getDescriptiveVideoFileName,
  isMpegTsBuffer,
  parseLocalHlsPlaylist,
  uint8ArrayToBase64,
} from './tsToMp4Remuxer.js';

/**
 * Build a 188-byte MPEG-TS packet with optional PUSI and adaptation field padding.
 */
function makeTsPacket(pid, payload, { pusi = false, continuity = 0 } = {}) {
  const pkt = new Uint8Array(188);
  pkt.fill(0xff);
  pkt[0] = 0x47;
  pkt[1] = (pusi ? 0x40 : 0x00) | ((pid >> 8) & 0x1f);
  pkt[2] = pid & 0xff;

  const maxPayload = 184;
  if (payload.length < maxPayload) {
    const adaptLen = maxPayload - payload.length - 1;
    pkt[3] = 0x30 | (continuity & 0x0f); // adaptation field + payload
    pkt[4] = adaptLen;
    if (adaptLen > 0) {
      pkt[5] = 0x00; // adaptation flags
    }
    pkt.set(payload, 5 + adaptLen);
  } else {
    pkt[3] = 0x10 | (continuity & 0x0f);
    pkt.set(payload.subarray(0, 184), 4);
  }
  return pkt;
}

/**
 * Construct a minimal valid MPEG-TS segment containing PAT, PMT (H.264), and one H.264 IDR frame.
 */
function buildSyntheticTsSegment(pts90k = 90000) {
  // PAT section (pointer_field=0, table_id=0x00, program 1 -> PMT PID 0x1000)
  const pat = new Uint8Array([
    0x00, // pointer field
    0x00, 0xb0, 0x0d, // table_id=0, section_length=13
    0x00, 0x01, 0xc1, 0x00, 0x00,
    0x00, 0x01, 0xf0, 0x00, // program 1 -> PID 0x1000
    0x2a, 0xb1, 0x04, 0xb2, // dummy CRC
  ]);

  // PMT section (program 1, PCR_PID=0x0100, stream_type=0x1b H.264 -> PID 0x0100)
  const pmt = new Uint8Array([
    0x00, // pointer field
    0x02, 0xb0, 0x12, // table_id=2, section_length=18
    0x00, 0x01, 0xc1, 0x00, 0x00,
    0xe1, 0x00, // PCR_PID = 0x0100
    0xf0, 0x00, // program_info_length = 0
    0x1b, 0xe1, 0x00, 0xf0, 0x00, // stream_type=0x1b (AVC/H264), elementary_PID=0x0100
    0x00, 0x00, 0x00, 0x00, // CRC
  ]);

  // Minimal H.264 Annex-B byte stream: AUD + SPS (Baseline 640x360) + PPS + IDR slice
  const h264Es = new Uint8Array([
    // AUD
    0x00, 0x00, 0x00, 0x01, 0x09, 0xf0,
    // SPS (Baseline profile 66, level 3.0)
    0x00, 0x00, 0x00, 0x01, 0x67, 0x42, 0xc0, 0x1e, 0xd9, 0x00, 0xa0, 0x47, 0xfe, 0x88,
    // PPS
    0x00, 0x00, 0x00, 0x01, 0x68, 0xce, 0x38, 0x80,
    // IDR NALU
    0x00, 0x00, 0x00, 0x01, 0x65, 0x88, 0x84, 0x21, 0xa0, 0x00, 0x00,
  ]);

  // Encode 33-bit PTS in PES header
  const ptsBytes = [
    0x21 | (((pts90k >>> 29) & 0x0e)),
    (pts90k >>> 22) & 0xff,
    0x01 | (((pts90k >>> 14) & 0xfe)),
    (pts90k >>> 7) & 0xff,
    0x01 | (((pts90k << 1) & 0xfe)),
  ];

  const pes = new Uint8Array(14 + h264Es.length);
  pes.set([
    0x00, 0x00, 0x01, 0xe0, // start code + video stream_id
    0x00, 0x00, // unbounded PES packet length (video)
    0x80, 0x80, 0x05, // flags + PTS present (5 bytes)
    ...ptsBytes,
  ], 0);
  pes.set(h264Es, 14);

  const p0 = makeTsPacket(0x0000, pat, { pusi: true, continuity: 0 });
  const p1 = makeTsPacket(0x1000, pmt, { pusi: true, continuity: 0 });
  const p2 = makeTsPacket(0x0100, pes, { pusi: true, continuity: 0 });

  const seg = new Uint8Array(188 * 3);
  seg.set(p0, 0);
  seg.set(p1, 188);
  seg.set(p2, 376);
  return seg;
}

/**
 * Parse top-level ISO BMFF box names from a concatenated MP4 buffer.
 */
function listMp4Boxes(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const boxes = [];
  let pos = 0;
  while (pos + 8 <= bytes.byteLength) {
    const size = view.getUint32(pos, false);
    if (size < 8 || pos + size > bytes.byteLength) break;
    const type = String.fromCharCode(bytes[pos + 4], bytes[pos + 5], bytes[pos + 6], bytes[pos + 7]);
    boxes.push({ type, offset: pos, size });
    pos += size;
  }
  return boxes;
}

test('getDescriptiveVideoFileName sanitizes title, quality, and subject into .mp4', () => {
  assert.equal(
    getDescriptiveVideoFileName({
      title: 'Fundamentals of Partnership | L2.mp4',
      subjectName: 'Accounts/Class 12',
      quality: '720p',
    }),
    'Fundamentals_of_Partnership_L2_720p_Accounts.mp4',
  );
  assert.equal(getDescriptiveVideoFileName(null), 'Lecture.mp4');
});

test('parseLocalHlsPlaylist sums durations and normalizes segment paths', () => {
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
    /Encrypted HLS/,
  );
});

test('uint8ArrayToBase64 and base64ToUint8Array round-trip arbitrary binary payloads', () => {
  const sample = new Uint8Array(70000);
  for (let i = 0; i < sample.length; i++) sample[i] = i & 0xff;
  const decoded = base64ToUint8Array(uint8ArrayToBase64(sample));
  assert.deepEqual(decoded, sample);
});

test('createTsToMp4Remuxer produces valid ftyp+moov+moof+mdat MP4 with patched duration across multiple segments', async () => {
  const seg0 = buildSyntheticTsSegment(90000);
  const seg1 = buildSyntheticTsSegment(270000); // +2 seconds
  assert.equal(isMpegTsBuffer(seg0), true);

  const chunks = [];
  const remuxer = createTsToMp4Remuxer({
    durationSec: 4,
    onChunk: (chunk) => chunks.push(chunk),
  });

  await remuxer.pushSegment(seg0);
  await remuxer.pushSegment(seg1);
  const result = await remuxer.finish();

  assert.equal(result.wroteInit, true);
  assert.ok(result.totalBytesOut > 100);

  const totalLen = chunks.reduce((sum, c) => sum + c.byteLength, 0);
  const mp4Bytes = new Uint8Array(totalLen);
  let offset = 0;
  for (const c of chunks) {
    mp4Bytes.set(c, offset);
    offset += c.byteLength;
  }

  const topBoxes = listMp4Boxes(mp4Bytes);
  const boxTypes = topBoxes.map((b) => b.type);
  assert.equal(boxTypes[0], 'ftyp');
  assert.equal(boxTypes[1], 'moov');
  assert.ok(boxTypes.includes('moof'));
  assert.ok(boxTypes.includes('mdat'));
  assert.equal(boxTypes.filter((t) => t === 'ftyp').length, 1);
  assert.equal(boxTypes.filter((t) => t === 'moov').length, 1);

  // Verify mvhd inside moov has patched duration (4s * 90000 = 360000) rather than 0xFFFFFFFF
  const moovBox = topBoxes[1];
  const view = new DataView(mp4Bytes.buffer, mp4Bytes.byteOffset, mp4Bytes.byteLength);
  let mvhdPos = moovBox.offset + 8;
  const mvhdType = String.fromCharCode(
    mp4Bytes[mvhdPos + 4],
    mp4Bytes[mvhdPos + 5],
    mp4Bytes[mvhdPos + 6],
    mp4Bytes[mvhdPos + 7],
  );
  assert.equal(mvhdType, 'mvhd');
  const mvhdDuration = view.getUint32(mvhdPos + 24, false);
  assert.equal(mvhdDuration, 360000);
});
