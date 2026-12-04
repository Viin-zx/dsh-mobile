/** Release bucket paths for the Android App; the bucket's bound domain serves the APKs. */
export const ANDROID_APP_BASE_URL = 'https://mauwork-dl.zrshuiwu.com/updates/android'

/** Manifest naming the current App version and its APK URLs. */
export const ANDROID_RELEASE_MANIFEST_URL = `${ANDROID_APP_BASE_URL}/latest.json`

/** Canonical download URL of the compatibility APK for an App version. */
export function androidAppApkUrl(version: string): string {
  return `${ANDROID_APP_BASE_URL}/dsh-mobile-android-v${version}.apk`
}
