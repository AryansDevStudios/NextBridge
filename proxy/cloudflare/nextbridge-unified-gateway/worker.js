/**
 * ============================================================================
 * NextBridge — Unified Cloudflare Edge Gateway (V8 Isolates)
 * ============================================================================
 * 
 * Combines both NextToppers (NT) and Physics Wallah (PW) real-time gateways
 * into a single high-performance edge server.
 * 
 * Routes:
 *   /nt/...       -> NextToppers Engine (folder contents, real-time sync, PDF resolver)
 *   /pw/...       -> Physics Wallah Engine (batch data RPC, manifest rewriter, segment streamer, DRM)
 *   /api/...      -> Direct backward compatibility fallback (auto-dispatches to NT or PW)
 *   /manifest/... -> PW video stream manifest & segment proxy
 */

// ─── SHARED CONFIGURATION & CORS ──────────────────────────────────────────────

const WORKER_VERSION = '1.0.1';

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, HEAD, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization, Range, If-Range, X-Requested-With, Origin, Accept, *',
  'Access-Control-Expose-Headers': 'Content-Length, Content-Range, Accept-Ranges, Content-Type, Content-Disposition, *',
  'Access-Control-Max-Age': '86400',
};

function jsonResponse(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      ...CORS_HEADERS,
      'Content-Type': 'application/json',
      ...extraHeaders,
      'X-NextBridge-Worker-Version': WORKER_VERSION,
    },
  });
}

// ─── NEXTTOPPERS (NT) ENGINE CONFIGURATION ────────────────────────────────────

const NEXTTOPPERS_API = 'https://course.nexttoppers.com/course/all-content';
const CONTENT_DETAILS_API = 'https://course.nexttoppers.com/course/content-details';
const NT_CLASSES_API = 'https://course.nexttoppers.com/course/classes';
const NT_HOME_API = 'https://home.nexttoppers.com/home/content';
const EDUVIBE_API_BASE = 'https://api.eduvibe.cc.cd/nt';
const EDUVIBE_SITE = 'https://nt.eduvibe.cc.cd';
const EDUVIBE_ALL_CONTENT_API = `${EDUVIBE_API_BASE}/course.nexttoppers.com/course/all-content`;
const EDUVIBE_VIDEO_DETAILS_API = `${EDUVIBE_API_BASE}/video-details`;
const EDUVIBE_CLASSES_API = `${EDUVIBE_API_BASE}/course.nexttoppers.com/course/classes`;
const EDUVIBE_HOME_API = `${EDUVIBE_API_BASE}/home.nexttoppers.com/home/content`;
const FIREBASE_DB_URL = 'https://nxttopperindexdb-default-rtdb.asia-southeast1.firebasedatabase.app';

const EDUAUTH_FIRESTORE_URL =
  'https://firestore.googleapis.com/v1/projects/eduauth-sync/databases/(default)/documents/edu_auth_sync/nexttoppers';
const EDUAUTH_TOKEN_TTL_MS = 30 * 60 * 1000;
const tokenCache = { token: '', userId: '0', lastFetched: 0 };
let tokenRefreshPromise = null;

// EduVibe video-details responses contain an encrypted data payload.
const EDUVIBE_AES_KEY = 'Ch@tS3cr3tK3y!16';
const EDUVIBE_AES_IV = 'Ch@tIV#16Bytes!!';

// ─── PHYSICS WALLAH (PW) ENGINE CONFIGURATION ─────────────────────────────────

const LX_ORIGIN = 'https://www.learnxpw.site';
const DEFAULT_CF_HOST = 'd1d34p8vz63oiq.cloudfront.net';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';

// Known folder fallback signatures (when upstream API signature endpoint throttles)
const FALLBACK_SIGNATURES = {
  'a558fffd-9f3f-4334-ac96-50c13dd2cfc7':
    'Signature=jNepjtfmz52QXRhnbc6fpfUzjhRJrHDPwrRYYh9crNIgJvqy3cmNSfCiNsaiPmQEHFa6EJ8tKNBPlUufLmbSNugAsyFjW5yRJixcxLF0QWcjvEy~lUd9dPNXMZ0ZCGq7cCiOjxPn200yPolUMpQlfnzVTks3~cAFFiwUZS9dvZ5ssTOpmIJoDsuCqbvEqnYl1-JWIHuRfGO3sVAjl1Mm-cEbbavfCc5Lavgwa9YieCV~opvKuLW8HqEytkZE2yzjZkVEughljmlL-jFIonuSNUNZrhlRtg7aX31xjENZ4lRj2-EqGoXezLr4WDzTqilIHV9pZ~uWDrtlAqlD0efXGg__&Key-Pair-Id=APKAXVKMENFCRKTG5XE2&Policy=eyJTdGF0ZW1lbnQiOlt7IlJlc291cmNlIjoiaHR0cHM6Ly9kMWQzNHA4dno2M29pcS5jbG91ZGZyb250Lm5ldC9hNTU4ZmZmZC05ZjNmLTQzMzQtYWM5Ni01MGMxM2RkMmNmYzcvKiIsIkNvbmRpdGlvbiI6eyJEYXRlTGVzc1RoYW4iOnsiQVdTOkVwb2NoVGltZSI6MTc4ODcyNjMyN30sIkRhdGVHcmVhdGVyVGhhbiI6eyJBV1M6RXBvY2hUaW1lIjo1NzY2ODAxMX19fV19',
  'dd3326fa-0ece-4bfe-8972-032cf2e46e04':
    'Signature=PRPN2G6cgfE7rk4sAaft2dq9fRbnrBdRvx2-jSdYvjQHcKml2yiV4g7sKE5Rgv86e13BlDX-xBkmS19SEpA-TV8Vg~YeT6sO-lEYLXkyU-KOq1XdJ2YUPMmrxbJYF4Db3yORDM23kGVc17o9QM5~5DapMH5OMB2z2c9AajcHQC7qZ~KF5TwgYM-~kmaM8WaztUKhLHBeZfmWN1dJCIWyshaNlyZm2s18vqFLT8KNCrfiGG414LNEdugx4ZsisLY5Uksozpr-knfd428syuZdARMpyUcmj4enndJMnpcARF2iUr-pEUfaSeX3kXC6j9E8JJSFqidsVPPBcMqxqRxWaw__&Key-Pair-Id=APKAXVKMENFCRKTG5XE2&Policy=eyJTdGF0ZW1lbnQiOlt7IlJlc291cmNlIjoiaHR0cHM6Ly9kMWQzNHA4dno2M29pcS5jbG91ZGZyb250Lm5ldC9kZDMzMjZmYS0wZWNlLTRiZmUtODk3Mi0wMzJjZjJlNDZlMDQvKiIsIkNvbmRpdGlvbiI6eyJEYXRlTGVzc1RoYW4iOnsiQVdTOkVwb2NoVGltZSI6MTc4OTU4OTU5OX0sIkRhdGVHcmVhdGVyVGhhbiI6eyJBV1M6RXBvY2hUaW1lIjoxNTc5ODk3NDA1fX19XX0_',
  'c698a999-5b4a-4540-8a90-d460815da0f2':
    'Signature=EZ3a4a-tzKdYeL6hBA~WT64jrScnuiyqL3q2x94ly3IylCxHIxYdyeMI4qytvjXI2qZQAUHWL3rmb4Hk2CjbJV9PMQIRG4BNoNrJSo4uvLIU4tjbu56gjqFJdt2Q0o8b4qinjLW-tBjzSV6TQXbTCH4u08kVDcKpK9-LHatjGvKn1AYhbg-6GLxOTNbS6aNZuRFzA4KqCTd4nXIclsImL2Qr5T3Yr9ZFv9mS1AKgFFAOV0O0-GAOHAbRXjoRd3k6Xes0dfvrffu~0VcWn8n3AShtSw5zTk7BSlI-dNpd1fgxEqsPj4JliR8~VgKdLDj3wY0q9~8Xat2yZ3KQrN9ZkQ__&Key-Pair-Id=APKAXVKMENFCRKTG5XE2&Policy=eyJTdGF0ZW1lbnQiOlt7IlJlc291cmNlIjoiaHR0cHM6Ly9kMWQzNHA4dno2M29pcS5jbG91ZGZyb250Lm5ldC9jNjk4YTk5OS01YjRhLTQ1NDAtOGE5MC1kNDYwODE1ZGEwZjIvKiIsIkNvbmRpdGlvbiI6eyJEYXRlTGVzc1RoYW4iOnsiQVdTOkVwb2NoVGltZSI6MTc5MDcxMjYxMX0sIkRhdGVHcmVhdGVyVGhhbiI6eyJBV1M6RXBvY2hUaW1lIjoyMDk1MDc4OTR9fX1dfQ__',
};

const PENPENCIL_GUEST_TOKEN = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.e30.t-IDcSemACt8x4iTMCda8Yhe3iZaWbvV5XKSTbuAn0M';

// ─── FIREBASE CLOUD SIGNATURE CACHE ──────────────────────────────────────────

async function getCachedSignature(folder) {
  if (!folder) return null;
  if (FALLBACK_SIGNATURES[folder]) return FALLBACK_SIGNATURES[folder];
  try {
    const res = await fetch(`${FIREBASE_DB_URL}/pw_signatures/${encodeURIComponent(folder)}.json`, {
      headers: { 'User-Agent': UA }
    });
    if (res.ok) {
      const data = await res.json();
      if (data?.signedQuery) {
        return data.signedQuery;
      }
    }
  } catch (_) {}
  return null;
}

function saveCachedSignature(folder, signedQuery, ctx) {
  if (!folder || !signedQuery || !signedQuery.includes('Signature=')) return;
  const clean = signedQuery.replace(/^\?/, '');
  const promise = fetch(`${FIREBASE_DB_URL}/pw_signatures/${encodeURIComponent(folder)}.json`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ signedQuery: clean, updatedAt: Date.now() })
  }).catch(() => {});
  if (ctx && typeof ctx.waitUntil === 'function') {
    ctx.waitUntil(promise);
  }
}

// ─── FIREBASE MANAGED NEXTHOPE AUTH COOKIE ───────────────────────────────────

let cachedAuthCookie = null;
let cachedAuthCookieExpiry = 0;

async function getPwAuthCookie() {
  const now = Date.now();
  if (cachedAuthCookie && now < cachedAuthCookieExpiry) {
    return cachedAuthCookie;
  }
  try {
    const res = await fetch(`${FIREBASE_DB_URL}/pw_auth.json`, {
      headers: { 'User-Agent': UA }
    });
    if (res.ok) {
      const data = await res.json();
      if (data?.cookie) {
        cachedAuthCookie = data.cookie;
        cachedAuthCookieExpiry = now + 5 * 60 * 1000; // Cache 5 min at edge
        return cachedAuthCookie;
      }
    }
  } catch (_) {}
  return cachedAuthCookie || '';
}

// ─── MAIN ROUTER & EVENT DISPATCHER ──────────────────────────────────────────

export default {
  async fetch(request, env, ctx) {
    // 1. CORS Preflight
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }

    const url = new URL(request.url);
    const pathname = url.pathname;

    try {
      // 2. Health & Status
      if (pathname === '/' || pathname === '/health') {
        return jsonResponse({
          status: 'ok',
          version: WORKER_VERSION,
          service: 'NextBridge Unified Edge Gateway',
          edgeLocation: request.cf?.colo || 'EDGE',
          country: request.cf?.country || 'GLOBAL',
          modules: {
            nexttoppers: {
              prefix: '/nt',
              upstream: NEXTTOPPERS_API,
              fallback: EDUVIBE_ALL_CONTENT_API,
            },
            physicswallah: {
              prefix: '/pw',
              upstream: LX_ORIGIN,
              features: ['CORS-Segment-Proxying', 'ClearKey-DRM', 'Direct-PDF-302', 'Zero-Cache-Real-Time']
            }
          },
          timestamp: Date.now()
        });
      }

      // 3. Route by explicit prefix: /nt/...
      if (pathname.startsWith('/nt/') || pathname === '/nt') {
        const subPath = pathname.replace(/^\/nt/, '') || '/';
        return routeNt(subPath, url, request, env, ctx);
      }

      // 4. Route by explicit prefix: /pw/...
      if (pathname.startsWith('/pw/') || pathname === '/pw') {
        const subPath = pathname.replace(/^\/pw/, '') || '/';
        return routePw(subPath, url, request, env, ctx, '/pw');
      }

      // 5. Direct / Legacy Fallback Routes (Unprefixed compatibility)
      // PW Manifest Rewriting and Segment Streaming
      if (pathname.startsWith('/manifest/')) {
        return handlePwManifest(url, request, env, ctx, '');
      }

      // PW Data RPC
      if (pathname === '/api/data' && request.method === 'POST') {
        const body = await request.json().catch(() => ({}));
        return handlePwDataRpc(body, request, env, ctx, '');
      }

      // PW Segment Relay
      if (pathname.startsWith('/api/pw/')) {
        return handlePwRelay(pathname, url, request);
      }

      // PW PDF Redirection
      if (pathname === '/api/lxpdf' || pathname.startsWith('/api/lxpdf/')) {
        return handlePwPdfRedirect(url);
      }

      // PW Batch Catalog & Search
      if (pathname === '/api/AllBatches' || pathname === '/api/searchBatch') {
        const targetUrl = `${LX_ORIGIN}${pathname}${url.search}`;
        return fetchUpstream(targetUrl, { ttl: 300 });
      }

      // PW ClearKey OTP
      if (pathname === '/api/get-otp') {
        const kid = url.searchParams.get('kid');
        if (!kid) return jsonResponse({ success: false, error: 'kid is required' }, 400);
        return fetchUpstream(`${LX_ORIGIN}/api/get-otp?kid=${encodeURIComponent(kid)}`, { ttl: 86400 });
      }

      // NT Folder Exploration
      if (pathname === '/api/folder' || pathname === '/api/content') {
        return handleNtFolder(url);
      }

      // NT PDF Resolver
      if (pathname === '/api/resolve-pdf') {
        return handleNtResolvePdf(url);
      }

      // NT Video Resolver (for hlsUrl: null / live lectures)
      if (pathname === '/api/resolve-video') {
        return handleNtResolveVideo(url, request, env, ctx);
      }

      // NT Live & Upcoming Classes
      if (pathname === '/api/live') {
        return handleNtLive(url, request, env, ctx);
      }

      // Universal Wildcard CORS Proxy
      if (pathname === '/api/proxy') {
        return handleUniversalProxy(url, request);
      }

      return jsonResponse({ error: `Endpoint not found: ${pathname}` }, 404);
    } catch (err) {
      return jsonResponse({ success: false, error: err.message || 'Internal Edge Error' }, 500);
    }
  }
};

// ─── NEXTTOPPERS (NT) ROUTE DISPATCHER ─────────────────────────────────────────

async function routeNt(subPath, url, request, env, ctx) {
  if (subPath === '/' || subPath === '/health') {
    return jsonResponse({
      status: 'ok',
      version: WORKER_VERSION,
      service: 'NextBridge NextToppers Module',
      region: request.cf?.colo || 'EDGE',
      upstream: NEXTTOPPERS_API,
      fallback: EDUVIBE_ALL_CONTENT_API,
    });
  }

  if (subPath === '/api/folder' || subPath === '/api/content') {
    return handleNtFolder(url);
  }

  if (subPath === '/api/resolve-pdf') {
    return handleNtResolvePdf(url);
  }

  if (subPath === '/api/resolve-video') {
    return handleNtResolveVideo(url, request, env, ctx);
  }

  if (subPath === '/api/live') {
    return handleNtLive(url, request, env, ctx);
  }

  if (subPath === '/api/proxy') {
    return handleUniversalProxy(url, request);
  }

  return jsonResponse({ error: `NT endpoint not found: ${subPath}` }, 404);
}

// ─── PHYSICS WALLAH (PW) ROUTE DISPATCHER ─────────────────────────────────────

async function routePw(subPath, url, request, env, ctx, prefix = '/pw') {
  if (subPath === '/' || subPath === '/health') {
    return jsonResponse({
      status: 'ok',
      version: WORKER_VERSION,
      service: 'NextBridge Physics Wallah Module',
      region: request.cf?.colo || 'EDGE',
      upstream: LX_ORIGIN,
    });
  }

  if (subPath === '/api/data' && request.method === 'POST') {
    const body = await request.json().catch(() => ({}));
    return handlePwDataRpc(body, request, env, ctx, prefix);
  }

  if (subPath.startsWith('/manifest/')) {
    return handlePwManifest(url, request, env, ctx, prefix);
  }

  if (subPath.startsWith('/api/pw/')) {
    return handlePwRelay(subPath, url, request);
  }

  if (subPath === '/api/lxpdf' || subPath.startsWith('/api/lxpdf/')) {
    return handlePwPdfRedirect(url);
  }

  if (subPath === '/api/AllBatches' || subPath === '/api/searchBatch') {
    const targetUrl = `${LX_ORIGIN}${subPath}${url.search}`;
    return fetchUpstream(targetUrl, { ttl: 300 });
  }

  if (subPath === '/api/get-otp') {
    const kid = url.searchParams.get('kid');
    if (!kid) return jsonResponse({ success: false, error: 'kid is required' }, 400);
    return fetchUpstream(`${LX_ORIGIN}/api/get-otp?kid=${encodeURIComponent(kid)}`, { ttl: 86400 });
  }

  if (subPath === '/api/proxy') {
    return handleUniversalProxy(url, request);
  }

  return jsonResponse({ error: `PW endpoint not found: ${subPath}` }, 404);
}

// ─── NEXTTOPPERS HANDLERS ─────────────────────────────────────────────────────

async function handleNtFolder(url) {
  const courseId = url.searchParams.get('courseId') || url.searchParams.get('course_id');
  const folderId = url.searchParams.get('folderId') || url.searchParams.get('folder_id') || '0';
  const parentCourseId = url.searchParams.get('parentCourseId') || '0';
  const page = url.searchParams.get('page') || '1';
  const limit = url.searchParams.get('limit') || '200';

  if (!courseId) {
    return jsonResponse({ success: false, error: 'Missing courseId parameter' }, 400);
  }

  try {
    const payload = {
      course_id: String(courseId),
      folder_id: String(folderId),
      parent_course_id: String(parentCourseId),
      page: String(page),
      limit: String(limit),
      keyword: '',
      is_free: '',
    };

    const { data, source } = await fetchNtJsonWithEduVibeFallback(
      NEXTTOPPERS_API,
      EDUVIBE_ALL_CONTENT_API,
      payload
    );
    const rawItems = Array.isArray(data?.data) ? data.data : [];

    const folders = [];
    const items = [];

    for (const raw of rawItems) {
      if (!raw) continue;
      const dataObj = raw.data || raw;
      const itemId = String(dataObj.id || raw.id || raw.entity_id);
      const title = (raw.title || dataObj.title || '').trim();

      const isFolder =
        raw.type === 'folder' ||
        raw.file_type === 3 ||
        dataObj.file_type === 3 ||
        dataObj.type === 'folder' ||
        Boolean(dataObj.content_counts?.folders !== undefined);

      if (isFolder) {
        folders.push({
          id: itemId,
          title,
          isFolder: true,
          folderId: itemId,
          courseId,
          itemCount: dataObj.content_counts?.total ?? dataObj.items_count ?? 0,
          videoCount: dataObj.content_counts?.video?.paid ?? 0,
          pdfCount: dataObj.content_counts?.pdf?.paid ?? 0,
        });
      } else {
        let primaryUrl = dataObj.file_url || dataObj.video_url || dataObj.download_url || dataObj.url || '';
        let resolvedHlsUrl = null;

        const isPdf =
          dataObj.file_type === 1 ||
          dataObj.file_type === 4 ||
          raw.type === 'notes' ||
          raw.type === 'pdf' ||
          raw.type === 'document' ||
          primaryUrl.toLowerCase().includes('.pdf') ||
          /notes|dpp|worksheet|assignment|sample paper|formula/i.test(title);

        if (isPdf) {
          const isRealPdfUrl = primaryUrl.toLowerCase().includes('.pdf') && !primaryUrl.includes('/dl/r/');
          const directPdfUrl = isRealPdfUrl ? primaryUrl : null;
          const dynamicLink = dataObj.dynamic_link || (primaryUrl.includes('/dl/r/') ? primaryUrl : '');

          items.push({
            id: itemId,
            title,
            type: 'pdf',
            url: directPdfUrl || dynamicLink || primaryUrl,
            rawFileUrl: directPdfUrl,
            courseId,
            contentId: itemId,
            isLocked: dataObj.is_locked ?? 0,
            needsResolve: !isRealPdfUrl,
          });
        } else {
          let parsedDownloadUrls = null;
          if (dataObj.download_urls) {
            try {
              parsedDownloadUrls = typeof dataObj.download_urls === 'string'
                ? JSON.parse(dataObj.download_urls)
                : dataObj.download_urls;
            } catch (_) {}
          }

          const thumbUrl = dataObj.thumbnail || '';
          const isYouTube =
            primaryUrl.includes('youtube.com') ||
            primaryUrl.includes('youtu.be') ||
            dataObj.video_type === 2 ||
            (!primaryUrl && thumbUrl.includes('ytimg.com/vi/'));

          const liveStatus = (dataObj.live_status != null && dataObj.live_status !== '') ? Number(dataObj.live_status) : null;
          if (isYouTube) {
            const m = (primaryUrl || thumbUrl).match(/(?:v=|\/vi\/|youtu\.be\/|\/v\/)([a-zA-Z0-9_-]{11})/);
            const ytId = m ? m[1] : null;
            primaryUrl = ytId ? `https://www.youtube.com/watch?v=${ytId}` : primaryUrl;
          } else {
            let bestMp4 = null;
            if (Array.isArray(parsedDownloadUrls) && parsedDownloadUrls.length > 0) {
              bestMp4 = parsedDownloadUrls[0]?.url;
            }
            const derivedHls = deriveHlsStream(dataObj, primaryUrl);
            resolvedHlsUrl = appendMediaPackageTimeWindow(derivedHls, dataObj.live_from, dataObj.live_to, liveStatus);
            const windowedPrimary = appendMediaPackageTimeWindow(primaryUrl, dataObj.live_from, dataObj.live_to, liveStatus);
            primaryUrl = resolvedHlsUrl || bestMp4 || windowedPrimary;
          }

          items.push({
            id: itemId,
            title,
            type: 'video',
            url: primaryUrl,
            hlsUrl: resolvedHlsUrl,
            downloadUrls: parsedDownloadUrls,
            thumbnail: dataObj.thumbnail || null,
            duration: Number(dataObj.duration || 0),
            courseId,
            isLocked: dataObj.is_locked ?? 0,
            videoType: Number(dataObj.video_type ?? 0),
            liveStatus,
            liveFrom: dataObj.live_from || null,
            liveTo: dataObj.live_to || null,
            isLive: liveStatus === 1,
            needsVideoResolve: !isYouTube && (
              (!(resolvedHlsUrl && resolvedHlsUrl.includes('.m3u8')) && !(primaryUrl && primaryUrl.includes('.m3u8'))) ||
              isMediaPackageUrlMissingStart(resolvedHlsUrl || primaryUrl)
            ),
          });
        }
      }
    }

    const resultPayload = {
      success: true,
      courseId,
      folderId,
      folders,
      items,
      total: folders.length + items.length,
      source,
      timestamp: Date.now(),
    };

    return new Response(JSON.stringify(resultPayload), {
      status: 200,
      headers: {
        ...CORS_HEADERS,
        'Content-Type': 'application/json',
        'Cache-Control': 'no-store, no-cache, must-revalidate, max-age=0',
        'Pragma': 'no-cache',
      },
    });
  } catch (err) {
    return jsonResponse({ success: false, error: err.message }, 500);
  }
}

async function handleNtResolvePdf(url) {
  const contentId = url.searchParams.get('contentId') || url.searchParams.get('content_id') || url.searchParams.get('id');
  const courseId = url.searchParams.get('courseId') || url.searchParams.get('course_id');

  if (!contentId || !courseId) {
    return jsonResponse({ success: false, error: 'Both contentId and courseId are required' }, 400, { 'Cache-Control': 'no-store' });
  }

  let upstreamErrors = [];
  const pdfSources = [
    { source: 'eduvibe', fetch: () => fetchEduVibeContentObj(contentId, courseId) },
    { source: 'nexttoppers', fetch: () => fetchNativeContentObj(contentId, courseId) },
  ];

  for (const pdfSource of pdfSources) {
    try {
      const details = await pdfSource.fetch();
      const directUrl =
        details?.file_url ||
        details?.download_url ||
        details?.pdf_url ||
        details?.document_url ||
        details?.url ||
        '';
      if (!directUrl) {
        throw new Error(`${pdfSource.source} returned no PDF URL`);
      }

      if (String(directUrl).toLowerCase().includes('/dl/r/')) {
        throw new Error(`${pdfSource.source} returned an unresolved dynamic link`);
      }

      const pdfUrl = new URL(directUrl);
      if (pdfUrl.protocol !== 'https:') {
        throw new Error(`${pdfSource.source} returned a non-HTTPS PDF URL`);
      }

      return jsonResponse({
        success: true,
        contentId,
        courseId,
        url: pdfUrl.toString(),
        source: pdfSource.source,
        timestamp: Date.now(),
      }, 200, { 'Cache-Control': 'no-store' });
    } catch (err) {
      upstreamErrors.push(`${pdfSource.source}: ${err.message}`);
    }
  }

  return jsonResponse({
    success: false,
    error: `PDF resolution failed. ${upstreamErrors.join('; ')}`,
  }, 502, { 'Cache-Control': 'no-store' });
}

function buildResolvedVideoPayload(details, contentId, courseId, source) {
  const candidateUrls = [
    details.hls_url,
    details.hlsUrl,
    details.video_url,
    details.file_url,
    details.url,
  ]
    .map((v) => String(v || '').trim())
    .filter(Boolean);

  const rawUrl = candidateUrls.find((v) => v.includes('.m3u8')) || candidateUrls[0] || '';
  const thumbUrl = String(details.thumbnail || '').trim();
  const liveStatus = (details.live_status != null && details.live_status !== '') ? Number(details.live_status) : null;
  const isLive = liveStatus === 1;

  // Normalize bare 11-char YouTube IDs or thumbnails
  let ytId = null;
  if (/^[a-zA-Z0-9_-]{11}$/.test(rawUrl)) {
    ytId = rawUrl;
  } else {
    const m = (rawUrl || thumbUrl).match(/(?:v=|\/vi\/|youtu\.be\/|\/v\/)([a-zA-Z0-9_-]{11})/);
    if (m && (rawUrl.includes('youtube.com') || rawUrl.includes('youtu.be') || Number(details.video_type) === 1 || Number(details.video_type) === 2 || !rawUrl)) {
      ytId = m[1];
    }
  }

  const rawHls = rawUrl.includes('.m3u8') ? rawUrl : deriveHlsStream(details, rawUrl);
  const hlsUrl = appendMediaPackageTimeWindow(rawHls, details.live_from, details.live_to, liveStatus);
  const windowedRawUrl = appendMediaPackageTimeWindow(rawUrl, details.live_from, details.live_to, liveStatus);
  const finalUrl = ytId ? `https://www.youtube.com/watch?v=${ytId}` : (hlsUrl || windowedRawUrl);

  return {
    success: true,
    contentId: String(contentId),
    courseId: String(courseId),
    url: finalUrl,
    hlsUrl: hlsUrl || null,
    isYouTube: Boolean(ytId),
    ytId,
    isLive,
    liveStatus,
    liveFrom: details.live_from || null,
    liveTo: details.live_to || null,
    videoType: Number(details.video_type ?? 0),
    duration: Number(details.duration || 0),
    thumbnail: thumbUrl || null,
    source,
    timestamp: Date.now(),
  };
}

/**
 * Resolves NextToppers video URLs on demand (fixes video_type: 4 / live lectures where all-content omits download_urls)
 */
async function handleNtResolveVideo(url, request, env, ctx) {
  const contentId = url.searchParams.get('contentId') || url.searchParams.get('content_id');
  const courseId = url.searchParams.get('courseId') || url.searchParams.get('course_id');

  if (!contentId || !courseId) {
    return jsonResponse({ success: false, message: 'Missing contentId or courseId parameter' }, 400);
  }

  let nativePayload = null;
  let nativeError = null;
  try {
    const details = await fetchNativeContentObj(contentId, courseId);
    if (!details.file_url && !details.video_url && !details.url && !details.download_urls && !details.hls_url) {
      throw new Error('NextToppers returned no video URL');
    }
    const candidate = buildResolvedVideoPayload(details, contentId, courseId, 'nexttoppers');
    if (candidate.isYouTube || (candidate.hlsUrl && candidate.hlsUrl.includes('.m3u8'))) {
      return jsonResponse(candidate, 200, {
        'Cache-Control': (candidate.liveStatus === 0 || candidate.liveStatus === 1) ? 'no-store, no-cache' : 'public, max-age=3600',
      });
    }
    nativePayload = candidate;
  } catch (err) {
    nativeError = err;
  }

  let fallbackError = null;
  try {
    const details = await fetchEduVibeContentObj(contentId, courseId);
    if (!details.file_url && !details.video_url && !details.url && !details.download_urls && !details.hls_url) {
      throw new Error('EduVibe returned no video URL');
    }
    const eduVibePayload = buildResolvedVideoPayload(details, contentId, courseId, 'eduvibe');
    if (eduVibePayload.url) {
      return jsonResponse(eduVibePayload, 200, {
        'Cache-Control': (eduVibePayload.liveStatus === 0 || eduVibePayload.liveStatus === 1) ? 'no-store, no-cache' : 'public, max-age=3600',
      });
    }
  } catch (err) {
    fallbackError = err;
  }

  if (nativePayload?.url) {
    return jsonResponse(nativePayload, 200, {
      'Cache-Control': (nativePayload.liveStatus === 0 || nativePayload.liveStatus === 1) ? 'no-store, no-cache' : 'public, max-age=3600',
    });
  }

  if (nativeError || fallbackError) {
    return jsonResponse({
      success: false,
      message: `Video resolution failed. NextToppers: ${nativeError?.message || 'no playable stream'}; EduVibe: ${fallbackError?.message || 'no playable stream'}`,
    }, 502);
  }

  return jsonResponse({ success: false, message: 'Video stream URL not yet published' }, 404);
}

/**
 * Queries live (type=1) and upcoming (type=0) classes for NextToppers
 */
async function handleNtLive(url) {
  const courseId = url.searchParams.get('courseId') || url.searchParams.get('course_id') || '0';

  const mapLiveItem = (raw, fallbackStatus) => {
    const id = String(raw.video_id || raw.content_id || raw.id || '');
    const cId = String(raw.course_id || courseId || '0');
    const rawUrl = String(raw.file_url || raw.video_url || raw.url || '').trim();
    const thumb = String(raw.thumbnail || '').trim();
    const isYtBare = /^[a-zA-Z0-9_-]{11}$/.test(rawUrl);
    const ytMatch = (rawUrl || thumb).match(/(?:v=|\/vi\/|youtu\.be\/|\/v\/)([a-zA-Z0-9_-]{11})/);
    const ytId = isYtBare ? rawUrl : (ytMatch && (rawUrl.includes('youtube') || rawUrl.includes('youtu.be') || !rawUrl) ? ytMatch[1] : null);
    const rawHlsUrl = rawUrl.includes('.m3u8') ? rawUrl : deriveHlsStream(raw, rawUrl);
    const liveStatus = (raw.live_status != null && raw.live_status !== '') ? Number(raw.live_status) : fallbackStatus;
    const hlsUrl = appendMediaPackageTimeWindow(rawHlsUrl, raw.live_from, raw.live_to, liveStatus);
    const windowedRawUrl = appendMediaPackageTimeWindow(rawUrl, raw.live_from, raw.live_to, liveStatus);

    return {
      id,
      contentId: id,
      courseId: cId,
      title: (raw.title || 'Live Class').trim(),
      type: 'video',
      url: ytId ? `https://www.youtube.com/watch?v=${ytId}` : (hlsUrl || windowedRawUrl),
      hlsUrl: hlsUrl || null,
      thumbnail: thumb || null,
      duration: Number(raw.duration || 0),
      liveStatus,
      isLive: liveStatus === 1,
      liveFrom: raw.live_from || null,
      liveTo: raw.live_to || null,
      isDynamicNt: true,
      needsVideoResolve: !ytId && ((!hlsUrl && !windowedRawUrl) || isMediaPackageUrlMissingStart(hlsUrl || windowedRawUrl)),
    };
  };

  try {
    const [liveRes, upRes, homeRes] = await Promise.all([
      fetchNtJsonWithEduVibeFallback(
        NT_CLASSES_API,
        EDUVIBE_CLASSES_API,
        { course_id: String(courseId), type: '1', page: '1', limit: '20' }
      ),
      fetchNtJsonWithEduVibeFallback(
        NT_CLASSES_API,
        EDUVIBE_CLASSES_API,
        { course_id: String(courseId), type: '0', page: '1', limit: '20' }
      ),
      fetchNtJsonWithEduVibeFallback(
        NT_HOME_API,
        EDUVIBE_HOME_API,
        { page: '1', limit: '30' }
      ),
    ]);

    const liveList = [];
    const upcomingList = [];
    const seenLive = new Set();
    const seenUp = new Set();

    if (liveRes?.data) {
      const arr = Array.isArray(liveRes.data.data) ? liveRes.data.data : [];
      for (const item of arr) {
        const mapped = mapLiveItem(item, 1);
        if (courseId && courseId !== '0' && mapped.courseId && mapped.courseId !== '0' && mapped.courseId !== String(courseId)) {
          continue;
        }
        if (mapped.id && !seenLive.has(mapped.id)) {
          seenLive.add(mapped.id);
          liveList.push(mapped);
        }
      }
    }

    if (upRes?.data) {
      const arr = Array.isArray(upRes.data.data) ? upRes.data.data : [];
      for (const item of arr) {
        const mapped = mapLiveItem(item, 0);
        if (courseId && courseId !== '0' && mapped.courseId && mapped.courseId !== '0' && mapped.courseId !== String(courseId)) {
          continue;
        }
        if (mapped.id && !seenUp.has(mapped.id)) {
          seenUp.add(mapped.id);
          upcomingList.push(mapped);
        }
      }
    }

    if (homeRes?.data) {
      const liveSection = Array.isArray(homeRes.data.data)
        ? homeRes.data.data.find((s) => s?.layout_type === 'layout_live_class')
        : null;
      const arr = Array.isArray(liveSection?.list) ? liveSection.list : [];
      for (const item of arr) {
        const mapped = mapLiveItem(item, 1);
        if (mapped.id && (!courseId || courseId === '0' || mapped.courseId === String(courseId))) {
          if (mapped.liveStatus === 0) {
            if (!seenUp.has(mapped.id)) {
              seenUp.add(mapped.id);
              upcomingList.push(mapped);
            }
          } else if (!seenLive.has(mapped.id)) {
            seenLive.add(mapped.id);
            liveList.push(mapped);
          }
        }
      }
    }

    return jsonResponse({
      success: true,
      courseId: String(courseId),
      live: liveList,
      upcoming: upcomingList,
      timestamp: Date.now(),
    }, 200, { 'Cache-Control': 'no-store, no-cache' });
  } catch (err) {
    return jsonResponse({ success: false, live: [], upcoming: [], error: err.message }, 502);
  }
}

// ─── PHYSICS WALLAH (PW) HANDLERS ─────────────────────────────────────────────

async function fetchDirect(targetUrl, options = {}) {
  const reqHeaders = new Headers(options.headers || {});
  reqHeaders.set('User-Agent', UA);
  reqHeaders.set('Origin', LX_ORIGIN);
  reqHeaders.set('Referer', `${LX_ORIGIN}/study/batches`);
  const fetchOpts = {
    method: options.method || 'GET',
    headers: reqHeaders,
    body: options.body
  };

  // Retry up to 3 times on transient upstream errors (401/429/5xx)
  for (let attempt = 1; attempt <= 3; attempt++) {
    const res = await fetch(targetUrl, fetchOpts);
    if (res.ok || attempt === 3) return res;
    const s = res.status;
    if (s !== 401 && s !== 429 && s < 500) return res; // non-transient error, don't retry
    await new Promise(r => setTimeout(r, 150 * attempt));
  }
}

async function handlePwDataRpc(body, request, env, ctx, prefix = '') {
  try {
    const action = String(body.action || '').trim();
    const rawParams = (body.params && typeof body.params === 'object') ? body.params : {};
    const params = { ...body, ...rawParams };

    switch (action) {
    case 'pw_btch_dtl': {
      const batchId = String(params.batchId || params.batch_id || '').trim();
      if (!batchId) return jsonResponse({ success: false, error: 'batchId required' }, 400);

      const targetUrl = `${LX_ORIGIN}/api/BatchInfo?BatchId=${encodeURIComponent(batchId)}&Type=details`;
      const res = await fetchDirect(targetUrl);
      if (!res.ok) return jsonResponse({ success: false, error: 'Batch not found' }, res.status);

      const json = await res.json();
      const d = json?.data;
      if (!d) return jsonResponse({ success: false, error: 'Invalid batch response' }, 502);

      const exams = Array.isArray(d.exam)
        ? d.exam.map(e => (typeof e === 'string' ? e : e?.name || '')).filter(Boolean)
        : [];
      const subjects = Array.isArray(d.subjects) ? d.subjects : [];

      return jsonResponse({
        success: true,
        data: {
          _id: d._id || batchId,
          id: d.slug || batchId,
          name: d.name || 'Batch',
          byName: d.byName || '',
          description: typeof d.description === 'string' ? d.description : '',
          imageUrl: d.previewImage || d.previewImageUrl || '',
          exams,
          language: d.language || '',
          className: typeof d.class === 'string' ? d.class : Array.isArray(d.class) ? d.class.join(', ') : '',
          amount: typeof d.feeTotal === 'number' ? d.feeTotal : null,
          startDate: d.startDate || '',
          endDate: d.endDate || '',
          subjects: subjects.map(s => ({
            _id: s.slug || s.subjectId || s._id || '',
            subject: s.subject || '',
            subjectId: s.slug || s.subjectId || '',
            batchSubjectId: s._id || '',
            masterId: s.subjectId || ''
          }))
        }
      });
    }

    case 'pw_sub_topics': {
      const batchId = String(params.batchId || params.batch_id || '').trim();
      const subjectId = String(params.subjectId || params.subject_id || '').trim();
      const page = Math.max(1, Number(params.page) || 1);
      if (!batchId || !subjectId) return jsonResponse({ success: true, data: { data: [] } });

      const targetUrl = `${LX_ORIGIN}/api/SubjectInfo?BatchId=${encodeURIComponent(batchId)}&SubjectId=${encodeURIComponent(subjectId)}&page=${page}`;
      const res = await fetchDirect(targetUrl);
      if (!res.ok) return jsonResponse({ success: false, error: `Upstream error ${res.status}`, status: res.status }, 502);

      const json = await res.json();
      const chapters = Array.isArray(json?.data) ? json.data : [];
      const data = chapters.map((c, i) => ({
        _id: c._id || '',
        name: c.name || 'Chapter',
        typeId: subjectId,
        notes: Number(c.notes || 0),
        videos: Number(c.videos || c.lectureVideos || 0),
        exercises: Number(c.exercises || 0),
        order: Number.isFinite(c.displayOrder) ? Number(c.displayOrder) : (i + 1)
      }));

      return jsonResponse({ success: true, data: { data } });
    }

    case 'pw_res_topics': {
      return jsonResponse({ success: true, data: { data: [] } });
    }

    case 'pw_sch_cntnt': {
      const batchId = String(params.batchId || params.batch_id || '').trim();
      const subjectId = String(params.subjectId || params.subject_id || '').trim();
      const tagId = String(params.tagId || params.tag_id || params.topicId || params.topic_id || '').trim();
      const contentType = String(params.contentType || params.cntnt_type || 'LECTURE').toUpperCase();
      const page = Math.max(1, Number(params.page) || 1);

      if (!batchId || !subjectId || !tagId) {
        return jsonResponse({ success: true, data: [] });
      }

      let upstreamType = 'videos';
      if (contentType === 'NOTES') upstreamType = 'notes';
      else if (contentType === 'DPP_PDF') upstreamType = 'DppNotes';
      else if (contentType === 'DPP_VIDEOS') upstreamType = 'DppVideos';

      const targetUrl = `${LX_ORIGIN}/api/TopicInfo?BatchId=${encodeURIComponent(batchId)}&SubjectId=${encodeURIComponent(subjectId)}&TopicId=${encodeURIComponent(tagId)}&ContentType=${upstreamType}&page=${page}`;
      const res = await fetchDirect(targetUrl);
      if (!res.ok) return jsonResponse({ success: false, error: `Upstream error ${res.status}`, status: res.status }, 502);

      const json = await res.json();
      const rawItems = Array.isArray(json?.data) ? json.data : [];

      const nodes = rawItems.map(item => {
        const id = item._id || '';
        const vd = item.videoDetails;

        let homeworkIds = [];
        if (Array.isArray(item.homeworkIds)) {
          homeworkIds = item.homeworkIds;
        } else if (item.dpp?.homeworkIds) {
          homeworkIds = item.dpp.homeworkIds;
        }

        if (homeworkIds.length > 0) {
          homeworkIds = homeworkIds.map(hw => ({
            ...hw,
            attachmentIds: (hw.attachmentIds || []).map(att => {
              let direct = '';
              if (att.baseUrl && att.key) {
                direct = `${att.baseUrl.replace(/\/+$/, '')}/${att.key.replace(/^\/+/, '')}`;
              } else if (att.baseUrl && att.baseUrl.includes('.pdf')) {
                direct = att.baseUrl;
              } else if (att.url && att.url.includes('.pdf')) {
                direct = att.url;
              }
              return {
                _id: att._id || '',
                baseUrl: direct || `${prefix}/api/lxpdf?batchId=${encodeURIComponent(batchId)}&subjectId=${encodeURIComponent(subjectId)}&pdfId=${encodeURIComponent(id)}&attachmentId=${encodeURIComponent(att._id || '')}`,
                key: att.key || '',
                name: att.name || hw.topic || 'Document'
              };
            })
          }));
        }

        return {
          _id: id,
          data: {
            _id: id,
            topic: item.topic || item.name || (contentType === 'NOTES' ? 'Class Notes' : 'Lecture'),
            date: item.date || item.startTime || '',
            startTime: item.startTime || '',
            endTime: item.endTime || '',
            videoDetails: vd ? {
              _id: vd._id || vd.id || id,
              name: vd.name || item.topic || '',
              image: vd.image || item.previewImageUrl || '',
              duration: vd.duration || '00:00:00',
              status: vd.status || 'Ready',
              types: vd.types || ['DASH', 'HLS']
            } : null,
            homeworkIds,
            attachmentIds: item.attachmentIds || []
          }
        };
      });

      return jsonResponse({ success: true, data: nodes });
    }

    case 'pw_sch_dtl': {
      const batchId = String(params.batchId || params.batch_id || '').trim();
      const scheduleId = String(params.scheduleId || params.schedule_id || params.contentId || params.content_id || '').trim();
      const subjectId = String(params.subjectId || params.subject_id || '').trim();
      if (!batchId || !scheduleId || !subjectId) return jsonResponse({ success: true, data: null });

      const targetUrl = `${LX_ORIGIN}/api/Schedule?BatchId=${encodeURIComponent(batchId)}&SubjectId=${encodeURIComponent(subjectId)}&ContentId=${encodeURIComponent(scheduleId)}`;
      const res = await fetchDirect(targetUrl);
      if (!res.ok) return jsonResponse({ success: false, error: `Upstream error ${res.status}`, status: res.status }, 502);

      const json = await res.json();
      const detail = json?.data;
      if (!detail) return jsonResponse({ success: true, data: null });

      const rawHw = [...(detail.homeworkIds || []), ...(detail.dpp?.homeworkIds || [])];
      const homeworkIds = rawHw.map(hw => ({
        _id: hw._id || '',
        topic: hw.topic || 'Class Note',
        attachmentIds: (hw.attachmentIds || []).map(att => {
          let direct = '';
          if (att.baseUrl && att.key) {
            direct = `${att.baseUrl.replace(/\/+$/, '')}/${att.key.replace(/^\/+/, '')}`;
          } else if (att.baseUrl && att.baseUrl.includes('.pdf')) {
            direct = att.baseUrl;
          } else if (att.url && att.url.includes('.pdf')) {
            direct = att.url;
          }
          return {
            _id: att._id || '',
            baseUrl: direct || `${prefix}/api/lxpdf?batchId=${encodeURIComponent(batchId)}&subjectId=${encodeURIComponent(subjectId)}&pdfId=${encodeURIComponent(detail._id || scheduleId)}&attachmentId=${encodeURIComponent(att._id || '')}`,
            key: att.key || ''
          };
        })
      }));

      return jsonResponse({
        success: true,
        data: {
          _id: detail._id || scheduleId,
          topic: detail.topic || detail.name || '',
          startTime: detail.startTime || '',
          endTime: detail.endTime || '',
          urlType: detail.urlType || '',
          homeworkIds,
          exerciseIds: []
        }
      });
    }

    case 'pw_dpp_lst': {
      const batchId = String(params.batchId || '').trim();
      const batchSubjectId = String(params.batchSubjectId || '').trim();
      const chapterId = String(params.chapterId || '').trim();
      const page = Math.max(1, Number(params.page) || 1);
      const limit = Math.min(50, Math.max(1, Number(params.limit) || 20));

      if (!batchId || !batchSubjectId || !chapterId) {
        return jsonResponse({ success: true, data: { data: [] } });
      }

      const targetUrl = `${LX_ORIGIN}/api/dpp-list?batchId=${encodeURIComponent(batchId)}&batchSubjectId=${encodeURIComponent(batchSubjectId)}&chapterId=${encodeURIComponent(chapterId)}&page=${page}&limit=${limit}`;
      const res = await fetchDirect(targetUrl);
      if (!res.ok) return jsonResponse({ success: false, error: `Upstream error ${res.status}`, status: res.status }, 502);

      const json = await res.json();
      const items = Array.isArray(json?.data) ? json.data : [];
      const data = items.map(it => {
        const q = it.dppQuizDetails;
        const t = q?.test;
        if (!t?._id) return null;
        return {
          _id: t._id,
          name: t.name || 'DPP Quiz',
          totalQuestions: Number(t.totalQuestions || 0),
          totalMarks: Number(t.totalMarks || 0),
          duration: (Number(t.maxDuration || 0) * 60) || 1800,
          testActivityStatus: 'Not Started',
          testStudentMapping: null,
          dppQuizDetails: {
            contentId: q?.contentId || t._id,
            scheduleId: q?.scheduleId || '',
            test: {
              _id: t._id,
              name: t.name || 'DPP Quiz',
              totalQuestions: Number(t.totalQuestions || 0),
              totalMarks: Number(t.totalMarks || 0)
            },
            testStudentMapping: { testActivityStatus: q?.tag || 'Start' }
          }
        };
      }).filter(Boolean);

      return jsonResponse({ success: true, data: { data } });
    }

    case 'pw_tdy_sch': {
      const batchId = String(params.batchId || '').trim();
      if (!batchId) return jsonResponse({ success: true, data: [] });

      const res = await fetch(`${LX_ORIGIN}/api/todays-schedule`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'User-Agent': UA, 'Origin': LX_ORIGIN, 'Referer': `${LX_ORIGIN}/study/batches` },
        body: JSON.stringify({ batchId })
      }).catch(() => null);

      if (!res || !res.ok) return jsonResponse({ success: true, data: [] });
      const json = await res.json().catch(() => ({}));
      const items = Array.isArray(json?.data) ? json.data : Array.isArray(json?.data?.data) ? json.data.data : [];
      return jsonResponse({ success: true, data: items });
    }

    case 'pw_notifs': {
      const batchId = String(params.batchId || '').trim();
      const page = Math.max(1, Number(params.page) || 1);
      if (!batchId) return jsonResponse({ success: true, data: [] });

      const targetUrl = `${LX_ORIGIN}/api/BatchInfo?BatchId=${encodeURIComponent(batchId)}&Type=announcement&page=${page}`;
      const res = await fetchDirect(targetUrl);
      if (!res.ok) return jsonResponse({ success: false, error: `Upstream error ${res.status}`, status: res.status }, 502);
      const json = await res.json();
      return jsonResponse({ success: true, data: Array.isArray(json?.data) ? json.data : [] });
    }

    case 'pw_tchr_dtl': {
      return jsonResponse({ success: true, data: null });
    }

    case 'parcham_vid': {
      return handleParchamVid(params, request, prefix, env, ctx);
    }

    case 'pw_auth_info': {
      try {
        const res = await fetch(`${FIREBASE_DB_URL}/pw_auth.json`, { headers: { 'User-Agent': UA } });
        const data = res.ok ? await res.json() : null;
        return jsonResponse({ success: true, data });
      } catch (e) {
        return jsonResponse({ success: false, error: e.message }, 500);
      }
    }

    case 'pw_save_auth': {
      try {
        const cookieStr = String(params.cookie || '').trim();
        if (!cookieStr) return jsonResponse({ success: false, error: 'Cookie is required' }, 400);
        const anon_id = (cookieStr.match(/anon_id=([0-9a-fA-F-]+)/) || [])[1] || '';
        const bodyData = {
          cookie: cookieStr,
          anon_id,
          updatedAt: Date.now(),
          updatedBy: params.updatedBy || 'Admin'
        };
        const res = await fetch(`${FIREBASE_DB_URL}/pw_auth.json`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(bodyData)
        });
        cachedAuthCookie = cookieStr;
        cachedAuthCookieExpiry = Date.now() + 5 * 60 * 1000;
        return jsonResponse({ success: res.ok, data: bodyData });
      } catch (e) {
        return jsonResponse({ success: false, error: e.message }, 500);
      }
    }

    default:
      return jsonResponse({ success: false, error: `Unknown RPC action: ${action}` }, 400);
    }
  } catch (err) {
    return jsonResponse({ success: false, error: err.message || 'Internal action error' }, 500);
  }
}

async function handleParchamVid(params, request, prefix = '', env = null, ctx = null) {
  const childId = String(params.childId || '').trim();
  const videoId = String(params.videoId || '').trim();
  const vUrl = String(params.vUrl || '').trim();
  const batchId = String(params.batchId || '').trim();
  const subjectId = String(params.subjectId || '').trim();

  const targetId = childId || videoId;
  if (!targetId && !vUrl) {
    return jsonResponse({ success: false, error: 'childId or videoId required' }, 400);
  }

  // Tier 1: Query LearnxPW for signed video URL
  let videoInfo = null;
  const idsToTry = [childId, videoId].filter(Boolean);

  for (const cid of idsToTry) {
    if (videoInfo?.url) break;
    try {
      const lxRes = await fetch(`${LX_ORIGIN}/api/video-url?batch_id=${encodeURIComponent(batchId)}&subject_id=${encodeURIComponent(subjectId)}&video_id=${encodeURIComponent(cid)}`, {
        headers: { 'User-Agent': UA, 'Origin': LX_ORIGIN, 'Referer': `${LX_ORIGIN}/study/batches` }
      });
      if (lxRes.ok) {
        const body = await lxRes.json();
        if (body?.success && body?.data?.url) {
          videoInfo = body.data;
          break;
        }
      }
    } catch (_) {}

    // Tier 1b: Try get-video-url
    if (!videoInfo?.url) {
      try {
        const lxRes2 = await fetch(`${LX_ORIGIN}/api/get-video-url?batchId=${encodeURIComponent(batchId)}&subjectId=${encodeURIComponent(subjectId)}&childId=${encodeURIComponent(cid)}`, {
          headers: { 'User-Agent': UA, 'Origin': LX_ORIGIN, 'Referer': `${LX_ORIGIN}/study/batches` }
        });
        if (lxRes2.ok) {
          const body = await lxRes2.json();
          if (body?.data?.url) {
            videoInfo = body.data;
            break;
          }
        }
      } catch (_) {}
    }

    // Tier 1c: Try NextHope container orchestrator pool with Firebase-managed auth cookie
    if (!videoInfo?.url) {
      const authCookie = await getPwAuthCookie();
      const nhHeaders = {
        'User-Agent': UA,
        'Origin': 'https://pw.nexthope.site',
        'Referer': `https://pw.nexthope.site/watch?batchId=${encodeURIComponent(batchId)}&SubjectId=${encodeURIComponent(subjectId)}&ChildId=${encodeURIComponent(cid)}&Type=penpencilvdo`
      };
      if (authCookie) {
        nhHeaders['Cookie'] = authCookie;
      }

      for (let c = 1; c <= 4; c++) {
        try {
          const nhRes = await fetch(`https://pw.nexthope.site/api/get-video-url?batchId=${encodeURIComponent(batchId)}&subjectId=${encodeURIComponent(subjectId)}&childId=${encodeURIComponent(cid)}&containerNum=${c}&topicId=all`, {
            headers: nhHeaders
          });
          if (nhRes.ok) {
            const nhJson = await nhRes.json();
            const targetUrl = nhJson?.data?.directUrl || nhJson?.directUrl || nhJson?.data?.streamUrl || nhJson?.data?.url || nhJson?.streamUrl || nhJson?.url;
            if (nhJson?.success && targetUrl) {
              const sigPart = nhJson.data?.signedUrl || nhJson.signedUrl || (targetUrl.includes('?') ? targetUrl.slice(targetUrl.indexOf('?')) : '');
              videoInfo = {
                url: targetUrl,
                signedUrl: sigPart,
                clearKeys: nhJson.data?.clearKeys || nhJson.clearKeys || null
              };
              break;
            }
          }
        } catch (_) {}
      }
    }

    // Tier 2 Fallback: Query PenPencil / StudySpark with guest JWT
    if (!videoInfo?.url) {
      try {
        const nsRes = await fetch(`https://api.studyspark.study/api/penpencil/v1/videos/${encodeURIComponent(cid)}`, {
          headers: {
            'Authorization': `Bearer ${PENPENCIL_GUEST_TOKEN}`,
            'client-type': 'WEB',
            'User-Agent': UA
          }
        });
        if (nsRes.ok) {
          const body = await nsRes.json();
          if (body?.success && body?.data?.videoUrl) {
            videoInfo = { url: body.data.videoUrl, signedUrl: '' };
            break;
          }
        }
      } catch (_) {}
    }
  }

  // Tier 3: Schedule API direct lookup (resolves underlying CloudFront stream URL)
  if (!videoInfo?.url && batchId && subjectId && targetId) {
    try {
      const schedRes = await fetch(`${LX_ORIGIN}/api/Schedule?BatchId=${encodeURIComponent(batchId)}&SubjectId=${encodeURIComponent(subjectId)}&ContentId=${encodeURIComponent(targetId)}`, {
        headers: { 'User-Agent': UA, 'Origin': LX_ORIGIN, 'Referer': `${LX_ORIGIN}/study/batches` }
      });
      if (schedRes.ok) {
        const schedJson = await schedRes.json();
        const schedData = schedJson?.data;
        const sUrl = schedData?.url || schedData?.videoDetails?.videoUrl;
        if (sUrl) {
          videoInfo = { url: sUrl, signedUrl: '' };
        }
      }
    } catch (_) {}
  }

  // Tier 4: If vUrl was passed directly from schedule item
  if (!videoInfo?.url && vUrl && (vUrl.includes('.mpd') || vUrl.includes('.m3u8'))) {
    videoInfo = { url: vUrl, signedUrl: '' };
  }

  if (!videoInfo?.url) {
    return jsonResponse({
      success: false,
      error: 'Lecture stream is currently gated or unavailable.'
    }, 404);
  }

  const rawUrl = videoInfo.url;
  const folder = extractFolder(rawUrl);
  const host = extractHost(rawUrl) || DEFAULT_CF_HOST;
  let signedQuery = videoInfo.signedUrl || '';

  // If no signed query was returned from API, check fallback constants and Firebase cache
  if (!signedQuery && folder) {
    if (FALLBACK_SIGNATURES[folder]) {
      signedQuery = FALLBACK_SIGNATURES[folder];
    } else {
      const cached = await getCachedSignature(folder);
      if (cached) signedQuery = cached;
    }
  }

  // Clean signed query format
  if (signedQuery && !signedQuery.startsWith('?')) {
    signedQuery = `?${signedQuery}`;
  }

  // If a valid signed query was acquired, cache it to Firebase RTDB in the background
  if (folder && signedQuery && signedQuery.includes('Signature=')) {
    saveCachedSignature(folder, signedQuery, ctx);
  }

  // Resolve ClearKeys from master.mpd if available
  let clearKeys = videoInfo.clearKeys || null;
  if (!clearKeys && rawUrl.includes('.mpd')) {
    try {
      const probeUrl = `https://${host}/${folder}/master.mpd${signedQuery}`;
      let probeRes = await fetch(probeUrl, {
        headers: { 'User-Agent': UA }
      }).catch(() => null);

      if (!probeRes || !probeRes.ok) {
        probeRes = await fetch(`https://bidweb.lol/${host}/${folder}/master.mpd${signedQuery}`, {
          headers: { 'User-Agent': UA }
        }).catch(() => null);
      }

      if (probeRes && probeRes.ok) {
        const mpdText = await probeRes.text();
        const kidMatch = mpdText.match(/default_KID="([0-9a-fA-F-]+)"/i) || mpdText.match(/cenc:default_KID="([0-9a-fA-F-]+)"/i);
        if (kidMatch) {
          const kidRaw = kidMatch[1];
          const kidClean = kidRaw.replace(/-/g, '').toLowerCase();

          // 1. Try LearnxPW get-otp with clean kid
          let otpRes = await fetch(`${LX_ORIGIN}/api/get-otp?kid=${encodeURIComponent(kidClean)}`, {
            headers: { 'User-Agent': UA }
          }).catch(() => null);

          // 2. If LearnxPW fails, try NextHope get-otp with clean kid
          if (!otpRes || !otpRes.ok) {
            otpRes = await fetch(`https://pw.nexthope.site/api/get-otp?kid=${encodeURIComponent(kidClean)}&batchId=${encodeURIComponent(batchId)}`, {
              headers: { 'User-Agent': UA }
            }).catch(() => null);
          }

          if (otpRes && otpRes.ok) {
            const otpJson = await otpRes.json().catch(() => ({}));
            if (otpJson?.clearKeys) {
              clearKeys = otpJson.clearKeys;
            }
          }
        }
      }
    } catch (_) {}
  }

  // Preserve HLS / live streams (.m3u8) instead of forcing DASH MPD
  if (rawUrl.includes('.m3u8')) {
    const hlsDirect = signedQuery && !rawUrl.includes('Signature=') ? `${rawUrl}${signedQuery}` : rawUrl;
    return jsonResponse({
      success: true,
      data: {
        kind: 'hls',
        url: hlsDirect,
        clearKeys: null,
        isLive: Boolean(videoInfo.isLive || rawUrl.toLowerCase().includes('live')),
        poster: '',
        drmDetails: null
      }
    });
  }

  // Build the Smart Direct-CloudFront Manifest URL
  const sigParam = signedQuery ? encodeURIComponent(signedQuery.replace(/^\?/, '')) : '';
  const manifestPath = `/manifest/${folder}/master.mpd?sig=${sigParam}&host=${encodeURIComponent(host)}`;

  return jsonResponse({
    success: true,
    data: {
      kind: 'dash',
      url: manifestPath,
      clearKeys,
      poster: '',
      drmDetails: null
    }
  });
}

/**
 * CORS-Safe Manifest Rewriter & Segment Proxy:
 *
 * PW's CloudFront distribution does NOT return Access-Control-Allow-Origin
 * headers on media segments, so Shaka Player cannot read segment data when
 * fetched cross-origin from the browser. All segments MUST route through
 * this worker which adds CORS headers on every response.
 *
 * Flow:
 *   1. Master MPD is fetched from CloudFront, rewritten so <BaseURL> points
 *      back to this worker (/manifest/:folder/), and CloudFront signature
 *      params are injected into SegmentTemplate initialization/media attrs.
 *   2. When Shaka Player requests each segment (init.mp4, 1.mp4, etc.),
 *      the request hits this worker → worker strips its own params, fetches
 *      from CloudFront, and returns with CORS + Range headers.
 */

async function handlePwManifest(url, request, env, ctx, prefix = '') {
  const parts = url.pathname.split('/').filter(Boolean);
  // Pattern: [prefix, 'manifest', :folder, ...] or ['manifest', :folder, ...]
  const manifestIdx = parts.indexOf('manifest');
  const folder = parts[manifestIdx + 1];
  if (!folder) return jsonResponse({ error: 'Folder required' }, 400);

  const assetParts = parts.slice(manifestIdx + 2);
  const assetPath = assetParts.join('/');

  const host = url.searchParams.get('host') || DEFAULT_CF_HOST;
  const rawSig = url.searchParams.get('sig') || '';
  let sigQuery = rawSig ? (rawSig.startsWith('?') ? rawSig : `?${decodeURIComponent(rawSig)}`) : '';

  if (!sigQuery && url.searchParams.has('Signature')) {
    const cfParams = new URLSearchParams();
    for (const [k, v] of url.searchParams) {
      if (k !== 'sig' && k !== 'host') cfParams.set(k, v);
    }
    sigQuery = cfParams.toString() ? `?${cfParams.toString()}` : '';
  }

  if (!sigQuery) {
    if (FALLBACK_SIGNATURES[folder]) {
      sigQuery = `?${FALLBACK_SIGNATURES[folder]}`;
    } else {
      const cached = await getCachedSignature(folder);
      if (cached) {
        sigQuery = cached.startsWith('?') ? cached : `?${cached}`;
      }
    }
  }

  // 1. Media Segment Proxying (init.mp4, 1.mp4, chunk.m4s, .ts, etc.)
  if (assetPath && !assetPath.endsWith('.mpd') && !assetPath.endsWith('.m3u8')) {
    const cfParams = new URLSearchParams();
    for (const [k, v] of url.searchParams) {
      if (k !== 'sig' && k !== 'host') cfParams.set(k, v);
    }
    let cfQuery = cfParams.toString() ? `?${cfParams.toString()}` : '';
    if (!cfQuery && sigQuery) cfQuery = sigQuery;

    const targetAssetUrl = `https://${host}/${folder}/${assetPath}${cfQuery}`;

    const forwardHeaders = new Headers();
    forwardHeaders.set('User-Agent', UA);
    const range = request.headers.get('range');
    if (range) forwardHeaders.set('range', range);

    const assetRes = await fetch(targetAssetUrl, { headers: forwardHeaders });
    const responseHeaders = new Headers(assetRes.headers);
    Object.entries(CORS_HEADERS).forEach(([k, v]) => responseHeaders.set(k, v));
    responseHeaders.set('Cache-Control', 'public, max-age=86400');

    return new Response(assetRes.body, {
      status: assetRes.status,
      headers: responseHeaders
    });
  }

  // 2. MPD Manifest Rewriting
  const upstreamMpdUrl = `https://${host}/${folder}/master.mpd${sigQuery}`;
  const upstreamRes = await fetch(upstreamMpdUrl, {
    headers: { 'User-Agent': UA }
  });

  if (!upstreamRes.ok) {
    return new Response(`Upstream CloudFront error: ${upstreamRes.status}`, {
      status: upstreamRes.status,
      headers: CORS_HEADERS
    });
  }

  let text = await upstreamRes.text();
  text = text.replace(/<BaseURL[\s\S]*?<\/BaseURL>/gi, '');

  const workerBase = `${url.origin}${prefix}/manifest/${folder}/`;
  if (/<MPD[^>]*>/i.test(text)) {
    text = text.replace(/(<MPD[^>]*>)/i, `$1\n  <BaseURL>${workerBase}</BaseURL>`);
  } else {
    text = `<BaseURL>${workerBase}</BaseURL>\n` + text;
  }

  if (sigQuery) {
    const qClean = sigQuery.replace(/^\?/, '');
    const hostParam = host !== DEFAULT_CF_HOST ? `&host=${encodeURIComponent(host)}` : '';
    const qXml = (qClean + hostParam).replace(/&(?!(amp|lt|gt|quot|apos);)/g, '&amp;');
    text = text.replace(/initialization="([^"?]+)"/g, (_m, p1) => `initialization="${p1}?${qXml}"`);
    text = text.replace(/media="([^"?]+)"/g, (_m, p1) => `media="${p1}?${qXml}"`);
    text = text.replace(/sourceURL="([^"?]+)"/g, (_m, p1) => `sourceURL="${p1}?${qXml}"`);
  }

  // Ensure all remaining bare ampersands inside attributes in the XML document are safely escaped
  text = text.replace(/&(?!(amp|lt|gt|quot|apos);)/g, '&amp;');

  return new Response(text, {
    status: 200,
    headers: {
      ...CORS_HEADERS,
      'Content-Type': 'application/dash+xml',
      'Cache-Control': 'no-store, no-cache, must-revalidate'
    }
  });
}

async function handlePwRelay(path, url, request) {
  const parts = path.split('/').filter(Boolean);
  let host = DEFAULT_CF_HOST;
  let cursor = 0;
  const pwIdx = parts.indexOf('pw');
  cursor = pwIdx + 1;

  if (parts[cursor] === 'h' && parts[cursor + 1]) {
    host = decodeURIComponent(parts[cursor + 1]);
    cursor += 2;
  }

  const folder = parts[cursor];
  cursor++;
  let sig = '';
  if (parts[cursor] === 's' && parts[cursor + 1]) {
    sig = parts[cursor + 1];
    cursor += 2;
  }

  const assetParts = parts.slice(cursor);
  const assetPath = assetParts.join('/');
  if (!folder || !assetPath) return jsonResponse({ error: 'Invalid relay URL format' }, 400);

  let cfQuery = '';
  if (sig) {
    try {
      const decoded = atob(sig.replace(/-/g, '+').replace(/_/g, '/'));
      cfQuery = decoded.startsWith('?') ? decoded : `?${decoded}`;
    } catch (_) {}
  }
  if (!cfQuery) {
    if (FALLBACK_SIGNATURES[folder]) {
      cfQuery = `?${FALLBACK_SIGNATURES[folder]}`;
    } else {
      const cached = await getCachedSignature(folder);
      if (cached) {
        cfQuery = cached.startsWith('?') ? cached : `?${cached}`;
      }
    }
  }

  const targetUrl = `https://${host}/${folder}/${assetPath}${cfQuery}`;
  const fwdHeaders = new Headers();
  fwdHeaders.set('User-Agent', UA);
  const range = request.headers.get('range');
  if (range) fwdHeaders.set('range', range);

  const res = await fetch(targetUrl, { headers: fwdHeaders });
  const outHeaders = new Headers(res.headers);
  Object.entries(CORS_HEADERS).forEach(([k, v]) => outHeaders.set(k, v));
  outHeaders.set('Cache-Control', 'public, max-age=86400');

  return new Response(res.body, { status: res.status, headers: outHeaders });
}

function isBlockedProxyHostname(hostname) {
  const host = String(hostname || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!host) return true;
  if (host === 'localhost' || host === '0.0.0.0' || host === '::1' || host.endsWith('.local') || host.endsWith('.internal')) {
    return true;
  }
  if (/^(127\.|10\.|192\.168\.|169\.254\.|0\.)/.test(host)) return true;
  if (/^172\.(1[6-9]|2\d|3[01])\./.test(host)) return true;
  if (/^(fc|fd|fe80:)/i.test(host)) return true;
  return false;
}

function unwrapProxyTargetUrl(rawUrl) {
  let current = String(rawUrl || '').trim();
  for (let hop = 0; hop < 3 && current; hop += 1) {
    try {
      const parsed = new URL(current);
      if (parsed.pathname.endsWith('/api/proxy') && parsed.searchParams.has('url')) {
        const inner = parsed.searchParams.get('url');
        if (!inner || inner === current) break;
        current = inner.trim();
        continue;
      }
      break;
    } catch {
      break;
    }
  }
  return current;
}

function buildSafeAttachmentDisposition(rawName) {
  const cleaned = String(rawName || 'document.pdf')
    .replace(/[\\/:*?"<>|\r\n\0]+/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 140) || 'document.pdf';
  const ensured = /\.[a-z0-9]{2,5}$/i.test(cleaned) ? cleaned : `${cleaned}.pdf`;
  const asciiFallback = ensured.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
  const encoded = encodeURIComponent(ensured);
  return {
    filename: ensured,
    header: `attachment; filename="${asciiFallback}"; filename*=UTF-8''${encoded}`,
  };
}

function buildProxyRedirectUrl(origin, targetUrl, sourceSearchParams) {
  const params = new URLSearchParams({ url: targetUrl });
  if (sourceSearchParams?.get('download') === '1') {
    params.set('download', '1');
    const filename = sourceSearchParams.get('filename');
    if (filename) params.set('filename', filename);
  }
  return `${origin}/api/proxy?${params.toString()}`;
}

async function handlePwPdfRedirect(url) {
  const suffixMatch = url.pathname.match(/\/api\/lxpdf\/(.+)$/);
  if (suffixMatch?.[1]) {
    try {
      const decodedTarget = unwrapProxyTargetUrl(decodeURIComponent(suffixMatch[1]));
      const parsed = new URL(decodedTarget);
      if ((parsed.protocol === 'https:' || parsed.protocol === 'http:') && !isBlockedProxyHostname(parsed.hostname)) {
        const proxiedUrl = buildProxyRedirectUrl(url.origin, parsed.toString(), url.searchParams);
        if (url.searchParams.get('format') === 'json') {
          return jsonResponse({ success: true, url: parsed.toString(), proxiedUrl }, 200, { 'Cache-Control': 'no-store' });
        }
        return new Response(null, { status: 302, headers: { ...CORS_HEADERS, Location: proxiedUrl, 'Cache-Control': 'no-store' } });
      }
    } catch {
      return jsonResponse({ success: false, error: 'Invalid encoded target URL' }, 400, { 'Cache-Control': 'no-store' });
    }
  }

  const batchId = url.searchParams.get('batchId') || '';
  const subjectId = url.searchParams.get('subjectId') || '';
  const pdfId = url.searchParams.get('pdfId') || '';
  const attachmentId = url.searchParams.get('attachmentId') || '';

  if (!batchId || !subjectId || !pdfId) {
    return jsonResponse({ success: false, error: 'Missing parameters' }, 400, { 'Cache-Control': 'no-store' });
  }

  try {
    const lxRes = await fetch(`${LX_ORIGIN}/api/GetPdf?BatchId=${encodeURIComponent(batchId)}&SubjectId=${encodeURIComponent(subjectId)}&PdfId=${encodeURIComponent(pdfId)}&AttachmentId=${encodeURIComponent(attachmentId)}`, {
      headers: { 'User-Agent': UA, 'Origin': LX_ORIGIN, 'Referer': `${LX_ORIGIN}/study/batches` }
    });

    if (lxRes.ok) {
      const body = await lxRes.json();
      const d = body?.data;
      let fullUrl = '';
      if (d?.baseUrl && d?.key) {
        fullUrl = `${d.baseUrl.replace(/\/+$/, '')}/${d.key.replace(/^\/+/, '')}`;
      } else if (d?.url && /^https?:\/\//i.test(d.url)) {
        fullUrl = d.url;
      } else if (d?.baseUrl && /^https?:\/\//i.test(d.baseUrl)) {
        fullUrl = d.baseUrl;
      }

      if (fullUrl) {
        const unproxied = unwrapProxyTargetUrl(fullUrl);
        const parsed = new URL(unproxied);
        if ((parsed.protocol === 'https:' || parsed.protocol === 'http:') && !isBlockedProxyHostname(parsed.hostname)) {
          const proxiedUrl = buildProxyRedirectUrl(url.origin, parsed.toString(), url.searchParams);
          if (url.searchParams.get('format') === 'json') {
            return jsonResponse({ success: true, url: parsed.toString(), proxiedUrl }, 200, { 'Cache-Control': 'no-store' });
          }
          return new Response(null, { status: 302, headers: { ...CORS_HEADERS, Location: proxiedUrl, 'Cache-Control': 'no-store' } });
        }
      }
    }
  } catch (_) {}

  return jsonResponse({ success: false, error: 'PDF not available' }, 404, { 'Cache-Control': 'no-store' });
}

// ─── UNIVERSAL WILDCARD CORS PROXY ───────────────────────────────────────────

async function handleUniversalProxy(url, request) {
  const rawTargetUrl = url.searchParams.get('url');
  if (!rawTargetUrl) return jsonResponse({ error: 'Missing ?url= query parameter' }, 400, { 'Cache-Control': 'no-store' });

  const unwrappedUrl = unwrapProxyTargetUrl(rawTargetUrl);
  let parsedTarget;
  try {
    parsedTarget = new URL(unwrappedUrl);
  } catch {
    return jsonResponse({ error: 'Invalid ?url= query parameter' }, 400, { 'Cache-Control': 'no-store' });
  }

  if (parsedTarget.protocol !== 'https:' && parsedTarget.protocol !== 'http:') {
    return jsonResponse({ error: 'Unsupported URL protocol' }, 400, { 'Cache-Control': 'no-store' });
  }
  if (isBlockedProxyHostname(parsedTarget.hostname)) {
    return jsonResponse({ error: 'Target host is not permitted' }, 403, { 'Cache-Control': 'no-store' });
  }

  try {
    const forwardHeaders = new Headers();
    forwardHeaders.set('User-Agent', UA);
    forwardHeaders.set('Accept', request.headers.get('Accept') || '*/*');
    forwardHeaders.set('Accept-Encoding', 'identity');

    const range = request.headers.get('Range');
    if (range) {
      forwardHeaders.set('Range', range);
    }
    const ifRange = request.headers.get('If-Range');
    if (ifRange) {
      forwardHeaders.set('If-Range', ifRange);
    }

    const proxyRes = await fetch(parsedTarget.toString(), {
      method: request.method,
      headers: forwardHeaders,
      redirect: 'follow',
    });

    const newHeaders = new Headers(proxyRes.headers);
    Object.entries(CORS_HEADERS).forEach(([k, v]) => newHeaders.set(k, v));
    newHeaders.delete('Content-Security-Policy');
    newHeaders.delete('X-Frame-Options');

    if (url.searchParams.get('download') === '1' && proxyRes.ok) {
      const disposition = buildSafeAttachmentDisposition(url.searchParams.get('filename') || 'document.pdf');
      newHeaders.set('Content-Disposition', disposition.header);
      newHeaders.set('X-Content-Type-Options', 'nosniff');
      const upstreamType = (newHeaders.get('Content-Type') || '').toLowerCase();
      if (!upstreamType || upstreamType.includes('octet-stream')) {
        if (disposition.filename.toLowerCase().endsWith('.pdf')) {
          newHeaders.set('Content-Type', 'application/pdf');
        }
      }
    }

    if (!proxyRes.ok) {
      newHeaders.set('Cache-Control', 'no-store');
    } else if (request.method === 'GET' && !range && url.searchParams.get('download') !== '1') {
      newHeaders.set('Cache-Control', 'public, max-age=86400');
    }

    return new Response(request.method === 'HEAD' ? null : proxyRes.body, {
      status: proxyRes.status,
      statusText: proxyRes.statusText,
      headers: newHeaders,
    });
  } catch (err) {
    return jsonResponse({ error: `Proxy fetch failed: ${err.message}` }, 502, { 'Cache-Control': 'no-store' });
  }
}

// ─── HELPER FUNCTIONS ─────────────────────────────────────────────────────────

async function getActiveAuthToken(forceRefresh = false) {
  const now = Date.now();
  if (!forceRefresh && tokenCache.token && now - tokenCache.lastFetched < EDUAUTH_TOKEN_TTL_MS) {
    return tokenCache;
  }

  if (!tokenRefreshPromise) {
    tokenRefreshPromise = (async () => {
      const response = await fetch(EDUAUTH_FIRESTORE_URL, {
        headers: { Accept: 'application/json' },
      });
      if (!response.ok) {
        throw new Error(`EduAuth Firestore returned HTTP ${response.status}`);
      }

      const document = await response.json();
      const fields = document?.fields || {};
      const cookieValues = fields.cookies?.arrayValue?.values || [];
      const accessToken = cookieValues
        .map((cookie) => cookie?.mapValue?.fields || {})
        .find((cookie) => cookie.name?.stringValue === 'access_token')
        ?.value?.stringValue || fields.access_token?.stringValue || '';
      if (!accessToken) {
        throw new Error('EduAuth Firestore document has no access_token');
      }

      let userId = '0';
      const credRaw = fields.localStorage?.mapValue?.fields?.cred?.stringValue || '';
      if (credRaw) {
        try {
          const cred = JSON.parse(credRaw);
          userId = String(cred.id || cred.user_id || userId);
        } catch {
          userId = '0';
        }
      }

      tokenCache.token = accessToken;
      tokenCache.userId = userId;
      tokenCache.lastFetched = Date.now();
      return tokenCache;
    })();
  }

  try {
    return await tokenRefreshPromise;
  } finally {
    tokenRefreshPromise = null;
  }
}

async function fetchNativeNtApi(url, options = {}) {
  for (let attempt = 0; attempt < 2; attempt++) {
    const auth = await getActiveAuthToken(attempt > 0);
    const headers = new Headers(options.headers || {});
    headers.set('Accept', 'application/json, text/plain, */*');
    headers.set('app_id', '1770981347');
    headers.set('platform', '3');
    headers.set('version', '1');
    headers.set('extra_value', 'NEXT400');
    headers.set('user_id', String(auth.userId || '0'));
    headers.set('authorization', `Bearer ${auth.token}`);
    const response = await fetch(url, { ...options, headers });
    if (response.status === 401 && attempt === 0) {
      tokenCache.lastFetched = 0;
      continue;
    }
    return response;
  }
  throw new Error('NextToppers authorization failed after token refresh');
}

async function readNtApiJson(response, provider) {
  if (!response.ok) {
    throw new Error(`${provider} returned HTTP ${response.status}`);
  }
  const json = await response.json();
  const responseCode = Number(json?.responseCode);
  const hasExplicitSuccess = typeof json?.success === 'boolean';
  const hasHttpErrorCode = Number.isFinite(responseCode) && responseCode >= 400 && responseCode < 600;
  if (!json || json.success === false || (!hasExplicitSuccess && hasHttpErrorCode)) {
    throw new Error(json?.message || `${provider} returned an unsuccessful response`);
  }
  return json;
}

async function fetchNtJsonWithEduVibeFallback(nativeUrl, eduVibeUrl, payload) {
  let nativeError;
  const body = JSON.stringify(payload);
  const postOptions = {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body,
  };

  try {
    const response = await fetchNativeNtApi(nativeUrl, postOptions);
    return {
      data: await readNtApiJson(response, 'NextToppers'),
      source: 'nexttoppers',
    };
  } catch (err) {
    nativeError = err;
  }

  try {
    const headers = new Headers(postOptions.headers);
    headers.set('Accept', 'application/json, text/plain, */*');
    headers.set('app_id', '1770981347');
    headers.set('platform', '3');
    headers.set('version', '1');
    headers.set('user_id', '0');
    headers.set('Origin', EDUVIBE_SITE);
    headers.set('Referer', `${EDUVIBE_SITE}/`);
    const response = await fetch(eduVibeUrl, {
      ...postOptions,
      headers,
    });
    return {
      data: await readNtApiJson(response, 'EduVibe'),
      source: 'eduvibe',
    };
  } catch (fallbackError) {
    throw new Error(`NextToppers failed: ${nativeError.message}; EduVibe fallback failed: ${fallbackError.message}`);
  }
}

function deriveHlsStream(dataObj, fallbackUrl) {
  if (fallbackUrl && fallbackUrl.includes('.m3u8')) return fallbackUrl;

  const candidateUrls = [];
  if (dataObj?.hls_url) candidateUrls.push(dataObj.hls_url);
  if (dataObj?.hlsUrl) candidateUrls.push(dataObj.hlsUrl);
  if (dataObj?.video_url) candidateUrls.push(dataObj.video_url);
  if (dataObj?.file_url) candidateUrls.push(dataObj.file_url);
  const downloadUrls = dataObj?.download_urls;
  if (downloadUrls) {
    try {
      const urls = typeof downloadUrls === 'string' ? JSON.parse(downloadUrls) : downloadUrls;
      if (Array.isArray(urls)) {
        for (const u of urls) {
          if (u?.url) candidateUrls.push(u.url);
        }
      }
    } catch (_) {}
  }
  if (dataObj?.download_url) candidateUrls.push(dataObj.download_url);
  if (fallbackUrl) candidateUrls.push(fallbackUrl);

  for (const raw of candidateUrls) {
    if (typeof raw !== 'string') continue;
    if (raw.includes('.m3u8')) return raw;

    const match3 = raw.match(
      /(?:file_library\/videos\/download|\/download\/)\/(\d+)\/[^/]+\/(\d{10,})(?:_(?:240|360|480|720|1080|auto))?(?:\.mp4)?$/i
    );
    if (match3) {
      const vdcPrefix = match3[1];
      const fileHash = match3[2];
      const suffix = fileHash.length >= 20 ? fileHash.slice(14) : fileHash.slice(-7);
      return `https://dbil3go8szhu6.cloudfront.net/file_library/videos/channel_vod_non_drm_hls/${vdcPrefix}/${fileHash}/${fileHash}_${suffix}.m3u8`;
    }

    const match2 = raw.match(
      /(?:file_library\/videos\/download|\/download\/)\/(\d+)\/(\d{10,})(?:_(?:240|360|480|720|1080|auto))?(?:\.mp4)?$/i
    );
    if (match2) {
      const vdcPrefix = match2[1];
      const fileHash = match2[2];
      const suffix = fileHash.length >= 20 ? fileHash.slice(14) : fileHash.slice(-7);
      return `https://dbil3go8szhu6.cloudfront.net/file_library/videos/channel_vod_non_drm_hls/${vdcPrefix}/${fileHash}/${fileHash}_${suffix}.m3u8`;
    }
  }

  return null;
}

function isMediaPackageUrlMissingStart(rawUrl) {
  return typeof rawUrl === 'string' && /\/out\/v1\/.*\.m3u8/i.test(rawUrl) && !/[?&]start=\d+/i.test(rawUrl);
}

function appendMediaPackageTimeWindow(rawUrl, liveFrom, liveTo = null, liveStatus = null) {
  if (!rawUrl || typeof rawUrl !== 'string' || !/\/out\/v1\/.*\.m3u8/i.test(rawUrl)) {
    return rawUrl;
  }
  const numFrom = Number(liveFrom);
  if (!Number.isFinite(numFrom) || numFrom <= 0) return rawUrl;
  const startSec = numFrom > 1e12 ? Math.floor(numFrom / 1000) : Math.floor(numFrom);
  if (startSec <= 1000000000) return rawUrl;

  const nowSec = Math.floor(Date.now() / 1000);
  if ((Number(liveStatus) === 0 && startSec > nowSec + 60) || nowSec < startSec - 60) {
    return rawUrl;
  }

  try {
    const u = new URL(rawUrl);
    if (!u.searchParams.has('start')) {
      u.searchParams.set('start', String(startSec));
    }
    const numTo = Number(liveTo);
    const endSec = (Number.isFinite(numTo) && numTo > 0)
      ? (numTo > 1e12 ? Math.floor(numTo / 1000) : Math.floor(numTo))
      : null;
    const isCurrentlyLive = liveStatus != null && liveStatus !== '' && Number(liveStatus) === 1;
    if (!isCurrentlyLive && endSec && endSec > startSec && nowSec > endSec + 120 && !u.searchParams.has('end')) {
      u.searchParams.set('end', String(endSec));
    }
    return u.toString();
  } catch {
    return rawUrl;
  }
}

async function parseContentDetailsResponse(res) {
  if (!res.ok) {
    throw new Error(`Content-details returned HTTP ${res.status}`);
  }

  const json = await res.json();
  const data = json?.data ?? json;
  if (data && typeof data === 'object') return data;
  if (typeof data === 'string') {
    try {
      return JSON.parse(data);
    } catch {
      const decrypted = await decryptEduVibePayload(data);
      if (decrypted) return decrypted;
    }
  }
  throw new Error('Content-details response did not contain usable data');
}

async function fetchNativeContentObj(contentId, courseId) {
  if (!contentId || !courseId) {
    throw new Error('Both contentId and courseId are required');
  }

  const res = await fetchNativeNtApi(
    `${CONTENT_DETAILS_API}?content_id=${encodeURIComponent(contentId)}&course_id=${encodeURIComponent(courseId)}`,
    { headers: { 'Content-Type': 'application/json' } }
  );
  return parseContentDetailsResponse(res);
}

async function fetchEduVibeContentObj(contentId, courseId) {
  if (!contentId || !courseId) {
    throw new Error('Both contentId and courseId are required');
  }

  const res = await fetch(
    `${EDUVIBE_VIDEO_DETAILS_API}?content_id=${encodeURIComponent(contentId)}&course_id=${encodeURIComponent(courseId)}`,
    {
      headers: {
        'Accept': 'application/json, text/plain, */*',
        'Origin': EDUVIBE_SITE,
        'Referer': `${EDUVIBE_SITE}/`,
      },
    }
  );
  return parseContentDetailsResponse(res);
}

async function decryptEduVibePayload(base64Str) {
  try {
    const keyBuf = new TextEncoder().encode(EDUVIBE_AES_KEY);
    const ivBuf = new TextEncoder().encode(EDUVIBE_AES_IV);
    const cipherBytes = Uint8Array.from(atob(base64Str), (c) => c.charCodeAt(0));
    const cryptoKey = await crypto.subtle.importKey('raw', keyBuf, { name: 'AES-CBC' }, false, ['decrypt']);
    const decryptedBuf = await crypto.subtle.decrypt({ name: 'AES-CBC', iv: ivBuf }, cryptoKey, cipherBytes);
    return JSON.parse(new TextDecoder().decode(decryptedBuf));
  } catch (_) {
    return null;
  }
}

function parseMpdDrm(text) {
  const kidMatch = text.match(/default_KID="([0-9a-fA-F-]{32,36})"/i);
  if (kidMatch) return kidMatch[1];
  const cencMatch = text.match(/<cenc:pssh[^>]*>([a-zA-Z0-9+/=]+)<\/cenc:pssh>/i);
  if (cencMatch) {
    try {
      const raw = atob(cencMatch[1]);
      if (raw.length >= 32) {
        const kidBytes = raw.slice(12, 28);
        return Array.from(kidBytes).map(b => b.charCodeAt(0).toString(16).padStart(2, '0')).join('');
      }
    } catch (_) {}
  }
  return null;
}

async function fetchUpstream(targetUrl, { ttl = 300 } = {}) {
  const reqHeaders = {
    'User-Agent': UA,
    'Origin': LX_ORIGIN,
    'Referer': `${LX_ORIGIN}/study/batches`
  };
  const res = await fetch(targetUrl, { headers: reqHeaders });
  const headers = new Headers(res.headers);
  Object.entries(CORS_HEADERS).forEach(([k, v]) => headers.set(k, v));
  headers.set('Cache-Control', 'no-store, no-cache, must-revalidate');
  return new Response(res.body, { status: res.status, headers });
}

function extractFolder(url) {
  try {
    const uuidMatch = url.match(/([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})/);
    if (uuidMatch) return uuidMatch[1];
    const u = new URL(url);
    const parts = u.pathname.split('/').filter(Boolean);
    return parts[0] || '';
  } catch {
    return '';
  }
}

function extractHost(url) {
  try {
    if (url.includes('cloudfront.net')) {
      const match = url.match(/([a-zA-Z0-9-]+\.cloudfront\.net)/i);
      if (match) return match[1];
    }
    return new URL(url).host || DEFAULT_CF_HOST;
  } catch {
    return DEFAULT_CF_HOST;
  }
}

