import assert from 'node:assert/strict';
import { test } from 'node:test';
import worker from '../worker.js';

const originalFetch = globalThis.fetch;
const WORKER_VERSION = '1.0.1';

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

test('reports the release version on unified and module health routes', async () => {
  for (const pathname of ['/', '/health', '/nt/health', '/pw/health']) {
    const response = await worker.fetch(
      new Request(`https://worker.test${pathname}`),
      {},
      {},
    );
    const body = await response.json();

    assert.equal(response.status, 200);
    assert.equal(body.version, WORKER_VERSION);
    assert.equal(response.headers.get('x-nextbridge-worker-version'), WORKER_VERSION);
  }
});

test('falls back to EduVibe when success uses a provider-specific response code', async () => {
  const requestedUrls = [];
  let nativeHeaders;
  let eduVibeHeaders;
  globalThis.fetch = async (input, init = {}) => {
    const requestUrl = String(input);
    requestedUrls.push(requestUrl);

    if (requestUrl.includes('/documents/edu_auth_sync/nexttoppers')) {
      return firestoreResponse();
    }
    if (requestUrl === 'https://course.nexttoppers.com/course/all-content') {
      nativeHeaders = new Headers(init.headers);
      return jsonResponse({ success: false, responseCode: 401, message: 'Unauthorized' });
    }
    if (requestUrl === 'https://api.eduvibe.cc.cd/nt/course.nexttoppers.com/course/all-content') {
      eduVibeHeaders = new Headers(init.headers);
      return jsonResponse({
        success: true,
        responseCode: 3006,
        data: [{
          type: 'pdf',
          entity_id: '35048',
          title: 'Sample PDF',
          data: { id: '35048', file_type: 1 },
        }],
      });
    }
    throw new Error(`Unexpected upstream request: ${requestUrl}`);
  };

  try {
    const response = await worker.fetch(
      new Request('https://worker.test/nt/api/folder?courseId=264&folderId=23491'),
      {},
      {},
    );
    const body = await response.json();

    assert.equal(response.status, 200);
    assert.equal(body.source, 'eduvibe');
    assert.equal(body.items[0].id, '35048');
    assert.equal(body.items[0].type, 'pdf');
    assert.equal(nativeHeaders.get('authorization'), 'Bearer test-token');
    assert.equal(nativeHeaders.get('user_id'), 'test-user');
    assert.equal(eduVibeHeaders.get('app_id'), '1770981347');
    assert.equal(eduVibeHeaders.get('platform'), '3');
    assert.equal(eduVibeHeaders.get('user_id'), '0');
    assert.equal(eduVibeHeaders.get('referer'), 'https://nt.eduvibe.cc.cd/');
    assert.ok(requestedUrls.some((url) => url.startsWith('https://api.eduvibe.cc.cd/nt/')));
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('resolves PDFs through EduVibe before attempting native content details', async () => {
  const requestedUrls = [];
  globalThis.fetch = async (input) => {
    const requestUrl = String(input);
    requestedUrls.push(requestUrl);

    if (requestUrl.startsWith('https://api.eduvibe.cc.cd/nt/video-details?')) {
      return jsonResponse({
        success: true,
        responseCode: 3025,
        data: { file_url: 'https://cdn.example.test/sample.pdf' },
      });
    }
    throw new Error(`Unexpected upstream request: ${requestUrl}`);
  };

  try {
    const response = await worker.fetch(
      new Request('https://worker.test/nt/api/resolve-pdf?contentId=35048&courseId=264'),
      {},
      {},
    );
    const body = await response.json();

    assert.equal(response.status, 200);
    assert.equal(body.source, 'eduvibe');
    assert.equal(body.url, 'https://cdn.example.test/sample.pdf');
    assert.equal(requestedUrls.length, 1);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('derives valid HLS URLs for numeric channel VODs, avoids bogus video_VOD HLS, and keeps empty live_status null', async () => {
  globalThis.fetch = async (input) => {
    const requestUrl = String(input);
    if (requestUrl.includes('/documents/edu_auth_sync/nexttoppers')) {
      return firestoreResponse();
    }
    if (requestUrl === 'https://course.nexttoppers.com/course/all-content') {
      return jsonResponse({
        success: true,
        data: [
          {
            type: 'video',
            entity_id: '35013',
            title: 'Channel VOD 20-digit',
            data: {
              id: '35013',
              video_type: 4,
              live_status: '',
              duration: 6920,
              download_urls: JSON.stringify([
                {
                  title: '240',
                  url: 'https://dylnd2lqy6eys.cloudfront.net/file_library/videos/download/4942254/1796304750_8794749308695299/17963044795582694521_240',
                },
              ]),
            },
          },
          {
            type: 'video',
            entity_id: '34267',
            title: 'Uploaded VOD',
            data: {
              id: '34267',
              video_type: 4,
              live_status: null,
              duration: 140,
              download_urls: JSON.stringify([
                {
                  title: '240p30',
                  url: 'https://dylnd2lqy6eys.cloudfront.net/file_library/videos/download/4930705/1795191838_5109756400907026/1795175849634_428704373158664800_video_VOD240p30',
                },
              ]),
            },
          },
        ],
      });
    }
    throw new Error(`Unexpected upstream request: ${requestUrl}`);
  };

  try {
    const response = await worker.fetch(
      new Request('https://worker.test/nt/api/folder?courseId=248&folderId=23348'),
      {},
      {},
    );
    const body = await response.json();

    assert.equal(response.status, 200);
    assert.equal(body.items[0].hlsUrl, 'https://dbil3go8szhu6.cloudfront.net/file_library/videos/channel_vod_non_drm_hls/4942254/17963044795582694521/17963044795582694521_694521.m3u8');
    assert.equal(body.items[0].url, body.items[0].hlsUrl);
    assert.equal(body.items[0].liveStatus, null);
    assert.equal(body.items[0].needsVideoResolve, false);

    assert.equal(body.items[1].hlsUrl, null);
    assert.equal(body.items[1].liveStatus, null);
    assert.equal(body.items[1].needsVideoResolve, true);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('resolve-video falls back to EduVibe when native details lack a playable HLS URL', async () => {
  globalThis.fetch = async (input) => {
    const requestUrl = String(input);
    if (requestUrl.includes('/documents/edu_auth_sync/nexttoppers')) {
      return firestoreResponse();
    }
    if (requestUrl.startsWith('https://course.nexttoppers.com/course/content-details?')) {
      return jsonResponse({
        success: true,
        data: {
          id: '34267',
          video_type: 4,
          download_urls: JSON.stringify([
            {
              title: '240p30',
              url: 'https://dylnd2lqy6eys.cloudfront.net/file_library/videos/download/4930705/1795191838_5109756400907026/1795175849634_428704373158664800_video_VOD240p30',
            },
          ]),
        },
      });
    }
    if (requestUrl.startsWith('https://api.eduvibe.cc.cd/nt/video-details?')) {
      return jsonResponse({
        success: true,
        data: {
          id: '34267',
          video_type: 4,
          file_url: 'https://dylnd2lqy6eys.cloudfront.net/file_library/videos/vod_non_drm_ios/4930705/1795175862_6002354787888545/s/1795175849634_428704373158664800_video_VOD.m3u8',
        },
      });
    }
    throw new Error(`Unexpected upstream request: ${requestUrl}`);
  };

  try {
    const response = await worker.fetch(
      new Request('https://worker.test/nt/api/resolve-video?contentId=34267&courseId=248'),
      {},
      {},
    );
    const body = await response.json();

    assert.equal(response.status, 200);
    assert.equal(body.source, 'eduvibe');
    assert.equal(body.hlsUrl, 'https://dylnd2lqy6eys.cloudfront.net/file_library/videos/vod_non_drm_ios/4930705/1795175862_6002354787888545/s/1795175849634_428704373158664800_video_VOD.m3u8');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('resolve-video appends ?start=/?end= for MediaPackage DVR & past classes and folder flags bare /out/v1/ URLs', async () => {
  const nowSec = Math.floor(Date.now() / 1000);
  const liveFromActive = String(nowSec - 1800);
  const liveToActive = String(nowSec + 3600);
  const pastFrom = String(nowSec - 86400);
  const pastTo = String(nowSec - 80000);

  globalThis.fetch = async (input, init) => {
    const requestUrl = String(input);
    if (requestUrl.includes('/documents/edu_auth_sync/nexttoppers')) {
      return firestoreResponse();
    }
    if (requestUrl.startsWith('https://course.nexttoppers.com/course/all-content')) {
      return jsonResponse({
        success: true,
        data: [
          {
            type: 'content',
            entity_type: 'file',
            id: '35095',
            title: 'Real Numbers | L2',
            data: {
              id: '35095',
              file_type: 2,
              video_type: 3,
              file_url: 'https://d1oxe6vjn5slmc.cloudfront.net/out/v1/add3f5cf95c748ea91e6117fd6ca7607/index.m3u8',
            },
          },
        ],
      });
    }
    if (requestUrl.includes('content_id=35095')) {
      return jsonResponse({
        success: true,
        data: {
          id: '35095',
          video_type: 3,
          live_status: 1,
          live_from: liveFromActive,
          live_to: liveToActive,
          file_url: 'https://d1oxe6vjn5slmc.cloudfront.net/out/v1/add3f5cf95c748ea91e6117fd6ca7607/index.m3u8',
        },
      });
    }
    if (requestUrl.includes('content_id=35001')) {
      return jsonResponse({
        success: true,
        data: {
          id: '35001',
          video_type: 3,
          live_status: 2,
          live_from: pastFrom,
          live_to: pastTo,
          file_url: 'https://d1oxe6vjn5slmc.cloudfront.net/out/v1/add3f5cf95c748ea91e6117fd6ca7607/index.m3u8',
        },
      });
    }
    throw new Error(`Unexpected upstream request: ${requestUrl} (${init?.method || 'GET'})`);
  };

  try {
    const folderRes = await worker.fetch(
      new Request('https://worker.test/nt/api/folder?courseId=264&folderId=23537'),
      {},
      {},
    );
    const folderBody = await folderRes.json();
    assert.equal(folderRes.status, 200);
    assert.equal(folderBody.items[0].needsVideoResolve, true);

    const liveRes = await worker.fetch(
      new Request('https://worker.test/nt/api/resolve-video?contentId=35095&courseId=264'),
      {},
      {},
    );
    const liveBody = await liveRes.json();
    assert.equal(liveRes.status, 200);
    assert.equal(
      liveBody.hlsUrl,
      `https://d1oxe6vjn5slmc.cloudfront.net/out/v1/add3f5cf95c748ea91e6117fd6ca7607/index.m3u8?start=${liveFromActive}`,
    );

    const pastRes = await worker.fetch(
      new Request('https://worker.test/nt/api/resolve-video?contentId=35001&courseId=264'),
      {},
      {},
    );
    const pastBody = await pastRes.json();
    assert.equal(pastRes.status, 200);
    assert.equal(
      pastBody.hlsUrl,
      `https://d1oxe6vjn5slmc.cloudfront.net/out/v1/add3f5cf95c748ea91e6117fd6ca7607/index.m3u8?start=${pastFrom}&end=${pastTo}`,
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});
