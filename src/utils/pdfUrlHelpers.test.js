import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  buildWorkerAttachmentDownloadUrl,
  getPdfProxyCandidatesForUrl,
  hasPdfMagicBytes,
  isDirectPdfSourceUrl,
  isEphemeralOrLocalPdfUrl,
  isUnresolvedDynamicPdfUrl,
  normalizePdfTitleFilename,
  parseLxPdfParams,
  probePdfUrlCandidate,
  unwrapProxiedPdfUrl,
} from './pdfUrlHelpers.js';

test('unwrapProxiedPdfUrl strips nested worker proxies and pw-static paths', () => {
  const direct = 'https://static.pw.live/files/biology/ch1.pdf';
  const nested = `https://nextbridgeapi.adsbackend01.workers.dev/api/proxy?url=${encodeURIComponent(
    `https://corsproxy-bppd.onrender.com/proxy?url=${encodeURIComponent(direct)}`
  )}`;

  assert.equal(unwrapProxiedPdfUrl(nested), direct);
  assert.equal(
    unwrapProxiedPdfUrl('https://nextbridgeweb.netlify.app/api/pw-static/files/biology/ch1.pdf'),
    direct
  );
  assert.equal(unwrapProxiedPdfUrl('blob:https://example.com/123'), 'blob:https://example.com/123');
});

test('isDirectPdfSourceUrl rejects dynamic links, blob URLs, /api/lxpdf, and bare domains', () => {
  assert.equal(isDirectPdfSourceUrl('https://static.pw.live/notes/lecture1.pdf'), true);
  assert.equal(isDirectPdfSourceUrl('https://d2bps9p1kiy4ka.cloudfront.net/docs/sample.pdf?Expires=999'), true);
  assert.equal(
    isDirectPdfSourceUrl('https://nextbridgeapi.adsbackend01.workers.dev/api/proxy?url=https%3A%2F%2Fstatic.pw.live%2Fa%2Fb.pdf'),
    true
  );

  assert.equal(isDirectPdfSourceUrl('https://nexttoppers.com/dl/r/opaque123'), false);
  assert.equal(isDirectPdfSourceUrl('https://nextbridgeapi.adsbackend01.workers.dev/pw/api/lxpdf?batchId=1&subjectId=2&pdfId=3'), false);
  assert.equal(isDirectPdfSourceUrl('https://static.pw.live/'), false);
  assert.equal(isDirectPdfSourceUrl('blob:https://nextbridge.app/550e8400'), false);
  assert.equal(isDirectPdfSourceUrl('/_capacitor_file_/data/doc.pdf'), false);
  assert.equal(isDirectPdfSourceUrl('/sw-pdf/item1/document_item1.pdf'), false);

  assert.equal(isEphemeralOrLocalPdfUrl('blob:https://nextbridge.app/550e8400'), true);
  assert.equal(isUnresolvedDynamicPdfUrl('https://nexttoppers.com/dl/r/token'), true);
});

test('parseLxPdfParams extracts batchId, subjectId, pdfId, attachmentId', () => {
  const parsed = parseLxPdfParams('https://nextbridgeapi.adsbackend01.workers.dev/pw/api/lxpdf?batchId=b1&subjectId=s2&pdfId=p3&attachmentId=');
  assert.deepEqual(parsed, {
    batchId: 'b1',
    subjectId: 's2',
    pdfId: 'p3',
    attachmentId: '',
  });
  assert.equal(parseLxPdfParams('https://static.pw.live/files/ch1.pdf'), null);
});

test('getPdfProxyCandidatesForUrl avoids bogus /api/lxpdf/<encoded> URLs and orders workers cleanly', () => {
  const target = 'https://static.pw.live/5eb393/ch2.pdf';
  const candidates = getPdfProxyCandidatesForUrl(
    `https://nextbridgeapi.adsbackend02.workers.dev/api/proxy?url=${encodeURIComponent(target)}`,
    ['https://w1.workers.dev', 'https://w2.workers.dev'],
    { isNative: false, origin: 'https://nextbridge.netlify.app' }
  );

  assert.equal(candidates.some((u) => u.includes('/api/lxpdf/')), false);
  assert.equal(candidates[0], `https://w1.workers.dev/api/proxy?url=${encodeURIComponent(target)}`);
  assert.equal(candidates[1], `https://w2.workers.dev/api/proxy?url=${encodeURIComponent(target)}`);
  assert.ok(candidates.includes('https://nextbridge.netlify.app/api/pw-static/5eb393/ch2.pdf'));
  assert.equal(candidates.at(-1), target);
});

test('buildWorkerAttachmentDownloadUrl creates direct streaming download URL with sanitized filename', () => {
  const url = buildWorkerAttachmentDownloadUrl(
    'https://nextbridgeapi.adsbackend01.workers.dev/api/proxy?url=https%3A%2F%2Fstatic.pw.live%2Fa%2Fbig.pdf',
    'Ch:1 <Physics> / Notes',
    'https://w1.workers.dev'
  );
  assert.equal(normalizePdfTitleFilename('Ch:1 <Physics> / Notes'), 'Ch_1 _Physics_ _ Notes.pdf');
  assert.ok(url.startsWith('https://w1.workers.dev/api/proxy?'));
  assert.ok(url.includes('download=1'));
  assert.ok(url.includes('url=https%3A%2F%2Fstatic.pw.live%2Fa%2Fbig.pdf'));
});

test('probePdfUrlCandidate verifies %PDF magic bytes with Range request and cancels stream without reading full body', async () => {
  let canceled = false;
  let requestedRange = '';
  const mockFetch = async (_url, init) => {
    requestedRange = new Headers(init.headers).get('Range');
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('%PDF-1.7\n1 0 obj'));
      },
      cancel() {
        canceled = true;
      },
    });
    return new Response(stream, {
      status: 206,
      headers: {
        'Content-Type': 'application/pdf',
        'Content-Range': 'bytes 0-15/78643200',
      },
    });
  };

  const result = await probePdfUrlCandidate('https://w1.workers.dev/api/proxy?url=https%3A%2F%2Fstatic.pw.live%2F75mb.pdf', {
    fetchImpl: mockFetch,
  });

  assert.equal(result.ok, true);
  assert.equal(result.contentLength, 78643200);
  assert.equal(result.magicValid, true);
  assert.equal(requestedRange, 'bytes=0-1023');
  assert.equal(canceled, true);
  assert.equal(hasPdfMagicBytes(new TextEncoder().encode('  \n%PDF-1.5')), true);
  assert.equal(hasPdfMagicBytes(new TextEncoder().encode('<!DOCTYPE html>')), false);
});

test('probePdfUrlCandidate rejects HTML error pages even on HTTP 200', async () => {
  const mockFetch = async () => new Response('<html>blocked</html>', {
    status: 200,
    headers: { 'Content-Type': 'text/html' },
  });

  const result = await probePdfUrlCandidate('https://example.com/bad.pdf', { fetchImpl: mockFetch });
  assert.equal(result.ok, false);
});

test('probePdfUrlCandidate skips GET when preferHeadFirst sees large PDF without byte ranges', async () => {
  const methods = [];
  const mockFetch = async (_url, init) => {
    methods.push(init.method);
    return new Response(null, {
      status: 200,
      headers: {
        'Content-Type': 'application/pdf',
        'Content-Length': String(80 * 1024 * 1024),
      },
    });
  };

  const result = await probePdfUrlCandidate('https://cdn.example/huge.pdf', {
    fetchImpl: mockFetch,
    preferHeadFirst: true,
  });
  assert.equal(result.ok, true);
  assert.equal(result.contentLength, 80 * 1024 * 1024);
  assert.deepEqual(methods, ['HEAD']);
});
