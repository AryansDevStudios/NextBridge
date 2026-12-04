/**
 * ============================================================
 * NextBridge — App Version & Update Utility
 * ============================================================
 *
 * HOW VERSION NUMBERS WORK
 * ─────────────────────────
 * APP_VERSION      → Native Android APK version
 * APP_VERSION_CODE → Native Android APK code: MAJOR*10000 + MINOR*100 + PATCH
 * OTA_VERSION      → Web/PWA bundle version and Android OTA bundle version
 * OTA_VERSION_CODE → Numeric code for the OTA bundle
 *
 * WHEN TO BUMP THESE
 * ─────────────────────────────────────────────────────────────
 * ✅ OTA (web bundle only — no APK needed):
 *   • Bump OTA_VERSION/OTA_VERSION_CODE, package.json, and public/sw.js cache version
 *   • Rebuild web app and deploy the OTA package
 *
 * ⚠️  APK REQUIRED (cannot be pushed via OTA):
 *   • New Android permissions (AndroidManifest.xml)
 *   • New Java plugin methods (DownloadServicePlugin.java, etc.)
 *   • PiP / foreground service / manifest config changes
 *   • New Capacitor plugins (requires `cap sync android`)
 *   → Bump MINOR or MAJOR here AND in build.gradle
 *   → Build new APK → admin sets forced-update lockout with APK URL
 *
 * ⚠️  SYNC RULE — CRITICAL:
 *   APP_VERSION/APP_VERSION_CODE here and the latest-version constants in
 *   admin-panel/src/utils/version.js describe the native APK and must match.
 *   OTA_VERSION is independent and can advance without an APK release.
 *   They are separate Vite projects with no shared package.
 *   If you forget to update the admin panel copy after an APK release:
 *     - Admin sees ALL students as "Outdated"
 *     - Default lockout messages show wrong version
 *     - "Outdated Only" broadcast targets the wrong students
 *
 * See UPDATING.md at the project root for the full release checklist.
 * ============================================================
 */

import { Capacitor } from '@capacitor/core';
import { App as CapApp } from '@capacitor/app';

// ─── Native APK version: bump only for a native APK release ─
export const APP_VERSION = '3.4.1';
export const APP_VERSION_CODE = 30401;
// ─── Frontend/OTA version: bump for every web bundle release ─
export const OTA_VERSION = '3.5.10';
export const OTA_VERSION_CODE = 30510;
// ───────────────────────────────────────────────────────────

/**
 * Resolves the true runtime version information:
 * - On native Android: queries CapApp.getInfo() for the physical APK versionName & versionCode
 * - On web: uses the static OTA_VERSION and OTA_VERSION_CODE
 * - Tracks otaVersion (the web bundle version) separately
 *
 * @returns {Promise<{
 *   appVersion: string,
 *   versionCode: number,
 *   otaVersion: string,
 *   otaVersionCode: number,
 *   platform: 'android' | 'web',
 *   isNative: boolean
 * }>}
 */
export async function getRuntimeVersionInfo() {
  const isNative = Capacitor.isNativePlatform();
  let appVersion = isNative ? APP_VERSION : OTA_VERSION;
  let versionCode = isNative ? APP_VERSION_CODE : OTA_VERSION_CODE;

  if (isNative) {
    try {
      const info = await CapApp.getInfo();
      if (info?.version) {
        appVersion = String(info.version).trim();
      }
      if (info?.build) {
        const parsedCode = parseInt(info.build, 10);
        if (!isNaN(parsedCode) && parsedCode > 0) {
          versionCode = parsedCode;
        }
      }
    } catch (e) {
      console.warn('[Version] CapApp.getInfo() failed, fallback to bundle version:', e);
    }
  }

  return {
    appVersion,
    versionCode,
    otaVersion: OTA_VERSION,
    otaVersionCode: OTA_VERSION_CODE,
    platform: isNative ? 'android' : 'web',
    isNative
  };
}

/**
 * Strips timestamp/prerelease suffixes from compound OTA version strings.
 * e.g. "2.4.9-1789976471117" → "2.4.9",  "v2.7.0-beta.1" → "2.7.0"
 * Plain semvers like "2.7.2" pass through unchanged.
 *
 * @param {string} v
 * @returns {string}
 */
export function extractCleanVersion(v) {
  if (!v) return '0';
  return String(v).trim().replace(/^v/i, '').split('-')[0];
}

/**
 * Compare two semantic version strings.
 * Supports "2.7.0", "v2.6.6", "2.7", and OTA compound strings like "2.4.9-1789976471117".
 *
 * @param {string} v1
 * @param {string} v2
 * @returns {number} -1 if v1 < v2, 1 if v1 > v2, 0 if v1 === v2
 */
export function compareSemver(v1, v2) {
  if (!v1 && !v2) return 0;
  if (!v1) return -1;
  if (!v2) return 1;

  const normalize = (v) =>
    extractCleanVersion(v)
      .split('.')
      .map(part => parseInt(part, 10) || 0);

  const p1 = normalize(v1);
  const p2 = normalize(v2);
  const maxLen = Math.max(p1.length, p2.length);

  for (let i = 0; i < maxLen; i++) {
    const num1 = p1[i] || 0;
    const num2 = p2[i] || 0;
    if (num1 < num2) return -1;
    if (num1 > num2) return 1;
  }
  return 0;
}

/**
 * Check if a forced update lockout should be enforced.
 *
 * @param {Object|null} forcedUpdate - The forcedUpdate configuration object from student document
 * @param {string} currentVersion - The running version (defaults to OTA_VERSION)
 * @param {number} currentCode - The running code (defaults to OTA_VERSION_CODE)
 * @param {boolean} isNative - Whether running on native Capacitor Android
 * @returns {boolean}
 */
export function isUpdateRequired(forcedUpdate, currentVersion = OTA_VERSION, currentCode = OTA_VERSION_CODE, isNative = false) {
  if (!forcedUpdate || !forcedUpdate.enabled) {
    return false;
  }

  const currentPlatform = isNative ? 'android' : 'web';
  const targetPlatform = forcedUpdate.targetPlatform || 'all';

  if (targetPlatform !== 'all' && targetPlatform !== currentPlatform) {
    return false;
  }

  // 1. Check SemVer (clean comparison, tolerant of OTA compound strings)
  if (forcedUpdate.minVersion) {
    if (compareSemver(currentVersion, forcedUpdate.minVersion) < 0) {
      return true;
    }
  }

  // 2. Check Version Code (native only)
  if (isNative && forcedUpdate.minVersionCode) {
    const minCode = Number(forcedUpdate.minVersionCode);
    if (!isNaN(minCode) && currentCode < minCode) {
      return true;
    }
  }

  return false;
}

