import assert from 'node:assert/strict';
import { test } from 'node:test';
import worker from '../worker.js';

const originalFetch = globalThis.fetch;

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function firestoreResponse() {
  return jsonResponse({
    fields: {
      cookies: {
        arrayValue: {
          values: [{
            mapValue: {
              fields: {
                name: { stringValue: 'access_token' },
                value: { stringValue: 'test-token' },
              },
            },
          }],
        },
      },
      localStorage: {
        mapValue: {
          fields: {
            cred: { stringValue: '{"id": "test-user"}' },
          },
        },
      },
    },
  });
}

test('nt resolve-pdf rejects unresolved /dl/r/ link from EduVibe and falls back to native', async () => {
  globalThis.fetch = async (input) => {
    const url = typeof input === 'string' ? input : input.url;
    if (url.includes('firestore.googleapis.com')) {
      return firestoreResponse();
    }
    if (url.includes('eduvibe')) {
      return jsonResponse({
        success: true,
        data: { file_url: 'https://nexttoppers.com/dl/r/opaque-token' },
      });
    }
    if (url.includes('content-details') || url.includes('content_details')) {
      return jsonResponse({
        success: true,
        data: { file_url: 'https://d2abcd.cloudfront.net/notes/chapter-1.pdf' },
      });
    }
    throw new Error(`Unexpected fetch: ${url}`);
  };

  try {
    const res = await worker.fetch(
      new Request('https://nextbridgeapi.adsbackend01.workers.dev/nt/api/resolve-pdf?contentId=101&courseId=202'),
      {}
    );
    const body = await res.json();
    assert.equal(res.status, 200);
    assert.equal(body.success, true);
    assert.equal(body.source, 'nexttoppers');
    assert.equal(body.url, 'https://d2abcd.cloudfront.net/notes/chapter-1.pdf');
    assert.equal(res.headers.get('Cache-Control'), 'no-store');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('nt folder keeps needsResolve=true and rawFileUrl=null for /dl/r/ PDF items', async () => {
  globalThis.fetch = async (input) => {
    const url = typeof input === 'string' ? input : input.url;
    if (url.includes('firestore.googleapis.com')) {
      return firestoreResponse();
    }
    if (url.includes('eduvibe')) {
      return jsonResponse({
        success: true,
        data: [
          {
            id: 'pdf-1',
            title: 'Dynamic PDF',
            file_type: 1,
            file_url: 'https://nexttoppers.com/dl/r/token-123',
            is_locked: 0,
          },
          {
            id: 'pdf-2',
            title: 'Direct PDF',
            file_type: 1,
            file_url: 'https://d2abcd.cloudfront.net/direct.pdf',
            is_locked: 0,
          },
        ],
      });
    }
    throw new Error(`Unexpected fetch: ${url}`);
  };

  try {
    const res = await worker.fetch(
      new Request('https://nextbridgeapi.adsbackend01.workers.dev/nt/api/folder?courseId=202&folderId=0'),
      {}
    );
    const body = await res.json();
    assert.equal(res.status, 200);
    const dynamicItem = body.items.find((item) => item.id === 'pdf-1');
    const directItem = body.items.find((item) => item.id === 'pdf-2');
    assert.equal(dynamicItem.rawFileUrl, null);
    assert.equal(dynamicItem.needsResolve, true);
    assert.equal(directItem.rawFileUrl, 'https://d2abcd.cloudfront.net/direct.pdf');
    assert.equal(directItem.needsResolve, false);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('pw lxpdf allows empty attachmentId, supports format=json, d.url fallback, and legacy encoded path', async () => {
  globalThis.fetch = async (input) => {
    const url = typeof input === 'string' ? input : input.url;
    if (url.includes('/api/GetPdf')) {
      return jsonResponse({
        data: { url: 'https://static.pw.live/files/notes/physics-ch1.pdf' },
      });
    }
    throw new Error(`Unexpected fetch: ${url}`);
  };

  try {
    const jsonRes = await worker.fetch(
      new Request('https://nextbridgeapi.adsbackend01.workers.dev/pw/api/lxpdf?batchId=b1&subjectId=s1&pdfId=p1&attachmentId=&format=json&download=1&filename=Physics%20Notes'),
      {}
    );
    const jsonBody = await jsonRes.json();
    assert.equal(jsonRes.status, 200);
    assert.equal(jsonBody.success, true);
    assert.equal(jsonBody.url, 'https://static.pw.live/files/notes/physics-ch1.pdf');
    assert.match(jsonBody.proxiedUrl, /\/api\/proxy\?url=https%3A%2F%2Fstatic\.pw\.live/);
    assert.match(jsonBody.proxiedUrl, /download=1/);
    assert.match(jsonBody.proxiedUrl, /filename=Physics\+Notes|filename=Physics%20Notes/);

    const encodedTarget = encodeURIComponent('https://static.pw.live/files/notes/direct.pdf');
    const legacyRes = await worker.fetch(
      new Request(`https://nextbridgeapi.adsbackend01.workers.dev/api/lxpdf/${encodedTarget}?format=json`),
      {}
    );
    const legacyBody = await legacyRes.json();
    assert.equal(legacyRes.status, 200);
    assert.equal(legacyBody.url, 'https://static.pw.live/files/notes/direct.pdf');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('universal proxy unwraps nested proxy URLs, sets identity encoding & attachment disposition, handles HEAD, and blocks SSRF', async () => {
  const seenRequests = [];
  globalThis.fetch = async (input, init = {}) => {
    const url = typeof input === 'string' ? input : input.url;
    seenRequests.push({ url, method: init.method, headers: new Headers(init.headers) });
    if (url.includes('missing.pdf')) {
      return new Response('Not Found', { status: 404 });
    }
    return new Response('%PDF-1.7\nhello', {
      status: 206,
      headers: {
        'Content-Type': 'application/octet-stream',
        'Content-Range': 'bytes 0-12/13',
      },
    });
  };

  try {
    const nestedTarget = 'https://other.workers.dev/api/proxy?url=' + encodeURIComponent('https://static.pw.live/big%20book.pdf');
    const proxyRes = await worker.fetch(
      new Request(
        `https://nextbridgeapi.adsbackend01.workers.dev/api/proxy?url=${encodeURIComponent(nestedTarget)}&download=1&filename=Big%20Book%2075MB`,
        { headers: { Range: 'bytes=0-1023', 'If-Range': '"etag-1"' } }
      ),
      {}
    );

    assert.equal(proxyRes.status, 206);
    assert.equal(seenRequests[0].url, 'https://static.pw.live/big%20book.pdf');
    assert.equal(seenRequests[0].headers.get('Accept-Encoding'), 'identity');
    assert.equal(seenRequests[0].headers.get('Range'), 'bytes=0-1023');
    assert.equal(seenRequests[0].headers.get('If-Range'), '"etag-1"');
    assert.equal(proxyRes.headers.get('Content-Type'), 'application/pdf');
    assert.match(proxyRes.headers.get('Content-Disposition'), /^attachment; filename="Big Book 75MB\.pdf"/);

    const headRes = await worker.fetch(
      new Request('https://nextbridgeapi.adsbackend01.workers.dev/api/proxy?url=' + encodeURIComponent('https://static.pw.live/file.pdf'), { method: 'HEAD' }),
      {}
    );
    assert.equal(headRes.body, null);

    const errRes = await worker.fetch(
      new Request('https://nextbridgeapi.adsbackend01.workers.dev/api/proxy?url=' + encodeURIComponent('https://static.pw.live/missing.pdf')),
      {}
    );
    assert.equal(errRes.status, 404);
    assert.equal(errRes.headers.get('Cache-Control'), 'no-store');

    const ssrfRes = await worker.fetch(
      new Request('https://nextbridgeapi.adsbackend01.workers.dev/api/proxy?url=' + encodeURIComponent('http://127.0.0.1:8080/secret')),
      {}
    );
    assert.equal(ssrfRes.status, 403);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
