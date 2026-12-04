# NextBridge — Final Implementation Plan (Next Toppers + PW EduVibe + Single Worker)

## 1. HAR Analysis Summary (`pw.eduvibe.cc.cd.har`)

Inspecting the captured network traffic from `https://pw.eduvibe.cc.cd` confirmed:

1. **No Login Needed (Guest Bypass):**
   - `POST https://auth.penpencil.cc.cd/bypass` returns `200 OK` with an `Auth Token` JWT (`id: -1, role: "bypass"`), refreshable via `POST https://auth.penpencil.cc.cd/refresh`.
2. **Batch, Chapter & Content APIs (`api.penpencil.cc.cd`):**
   - Batch details: `GET /home/batch-details/{batchId}` and `GET /batches/details/{batchId}`
   - Topics/Chapters: `GET /topic/list/{batchId}/{subjectId}?batchTagType=UNITS&page=1&limit=50`
   - Lectures/Content: `GET /content/list/{batchId}/{subjectId}?skip=0&limit=20&contentType=LECTURES&contentFilter=ALL&tagId={topicId}`
   - Schedule details: `GET /schedule-details/{batchId}/subject/{subjectId}/schedule/{scheduleId}`
   - DPP Quizzes: `GET /content/dpp-list?...` and `GET /dpp-quiz?...`
3. **Unencrypted HLS Video Streams (No ClearKey DRM Required):**
   - `GET https://video.penpencil.cc.cd/video-url-details?batchId=...&subjectId=...&topicId=...` returns:
     `https://d3v9t4r6w1y8n.cloudfront.us.ci/{scheduleId}/master.m3u8`
   - That URL `302` redirects to `https://stream.eduvibe.workers.dev/{scheduleId}/master.m3u8`, which serves a plain `#EXTM3U` playlist of **unencrypted `video/MP2T` segments (`chunck_0.ts`, `chunck_1.ts`, ...)**.
4. **CORS Requirement (Why Worker Proxying Is Mandatory):**
   - `api.penpencil.cc.cd`, `video.penpencil.cc.cd`, `auth.penpencil.cc.cd`, and `stream.eduvibe.workers.dev` all return `Access-Control-Allow-Origin: https://pw.eduvibe.cc.cd` (and `master.m3u8` returned `CORS=null` after the `302` redirect).
   - Direct browser requests from `nextbridgeweb.netlify.app` will be blocked by CORS unless proxied through our Cloudflare Worker with `Origin: https://pw.eduvibe.cc.cd` and `Referer: https://pw.eduvibe.cc.cd/`, returning `Access-Control-Allow-Origin: *`.
5. **What Was Missing in the HAR Capture:**
   - Only `LECTURES` video playback and `DPP_QUIZ` JSON were triggered—no `.pdf` file download was captured. (Notes/DPP PDFs in PW typically come from `static.pw.live` inside `schedule-details` / `content/list` with `contentType=NOTES`, which NextBridge already proxies.)

---

## 2. Implementation Plan

### Phase 1 — Backend Cleanup & Next Toppers Video Fix ([worker.js](file:///d:/NextBridge/proxy/cloudflare/nextbridge-unified-gateway/worker.js))
1. **Remove Dead PDF Fallback:**
   - Remove `NEXTHOPE_API` and `resolveNextHopeContent` (`nt.nexthope.site` is `404`).
   - Keep the working 3-source PDF pipeline:
     1. Firebase `pdf_index` (`nxttopperindexdb`)
     2. Direct Next Toppers (`dl/dynamic-link` for purchased batches + `course/content-details` + AES-128-CBC decrypt for all classes)
     3. `https://api.eduvibe.cc.cd/nt/video-details` + AES-128-CBC decrypt
2. **Add `/nt/api/resolve-video` for `hlsUrl: null` Lectures:**
   - Add `GET /nt/api/resolve-video?contentId=&courseId=` using `resolveNextToppersContentDetails` → `resolveEduVibeContent` + AES decrypt so `video_type: 4` lectures (like `35015` in batch `249`) resolve their direct CloudFront `.m3u8` stream on demand.
3. **Add PW EduVibe Proxy & Stream Routes (`/pw/eduvibe/...`):**
   - Cache and auto-refresh the `auth.penpencil.cc.cd/bypass` JWT in Worker memory.
   - Add `/pw/eduvibe/stream/*` to proxy `stream.eduvibe.workers.dev/{scheduleId}/master.m3u8` and `chunck_X.ts` segments with `Origin: https://pw.eduvibe.cc.cd` and `Access-Control-Allow-Origin: *`.
   - Add `/pw/eduvibe/video-url` and `/pw/eduvibe/api/*` (proxying `api.penpencil.cc.cd` / `video.penpencil.cc.cd` with the bypass token) as a fallback/alternative to `learnxpw.site` without needing ClearKey DRM.

### Phase 2 — Consolidate to Single Cloudflare Worker (`adsbackend01`)
Update the gateway lists in:
- [NtApiService.js](file:///d:/NextBridge/src/services/NtApiService.js)
- [PwApiService.js](file:///d:/NextBridge/src/services/PwApiService.js)
- [YouTubePlayerCore.jsx](file:///d:/NextBridge/src/components/YouTubePlayerCore.jsx)

to use only **`https://nextbridgeapi.adsbackend01.workers.dev`** instead of maintaining 6 separate Cloudflare accounts (`adsbackend01`–`06`).

### Phase 3 — Frontend Wiring ([NtApiService.js](file:///d:/NextBridge/src/services/NtApiService.js) & [VideoPlayer.jsx](file:///d:/NextBridge/src/components/VideoPlayer.jsx))
- Add `ntApiService.resolveVideoUrl(itemOrId, courseId)` and call it automatically when a Next Toppers video has empty `url` and `hlsUrl: null`.
- Wire PW EduVibe fallback into [PwApiService.js](file:///d:/NextBridge/src/services/PwApiService.js) when ready to enable PW alongside Next Toppers.

### Phase 4 — Deploy & Verify
1. Deploy [worker.js](file:///d:/NextBridge/proxy/cloudflare/nextbridge-unified-gateway/worker.js) to **`AryansDevStudios` (`84bc7812b41cd68e12e1b3592c0371b7`)**:
   ```powershell
   $env:CLOUDFLARE_ACCOUNT_ID="84bc7812b41cd68e12e1b3592c0371b7"
   npx wrangler deploy
   ```
2. Verify `/nt/api/resolve-video?contentId=35015&courseId=249` and `/nt/api/resolve-pdf?contentId=30483&courseId=227` return `200 OK`.
3. Build and deploy NextBridge to Netlify (using `--no-build` so admin credentials remain unmasked):
   ```powershell
   npm run build:deploy
   npx netlify deploy --prod --dir=deploy_dist --no-build --site=4d0438b0-8c05-4466-8e01-73132eb44ed1
   ```
