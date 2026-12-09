package io.github.sayach.dshmobile

import org.json.JSONObject
import java.io.ByteArrayOutputStream
import java.net.HttpURLConnection
import java.net.URL

/** The published App descriptor, as served from the release bucket. */
internal data class AppUpdateInfo(
    val version: String,
    val versionCode: Int,
    val releaseTag: String,
    val compatibilityUrl: String,
    val irohUrl: String,
) {
    /** Exact download URL for this build lane; lanes never cross. */
    fun apkUrl(irohFull: Boolean): String = if (irohFull) irohUrl else compatibilityUrl
}

/**
 * Reads the App release descriptor from the public release bucket.
 *
 * The descriptor is independent of a paired gateway and of the plugin's own update
 * state: a phone whose computer is offline can still learn about a newer signed App.
 * Every download URL comes from the descriptor, so the App never builds asset names
 * or release paths itself.
 */
internal object AppUpdatePolicy {
    const val DESCRIPTOR_URL = "https://mauwork-dl.zrshuiwu.com/updates/android/latest.json"

    /** A foreground entry checks at most this often, so returns from other screens stay quiet. */
    const val AUTOMATIC_CHECK_INTERVAL_MS = 30 * 60 * 1000L
    private const val DOWNLOAD_ORIGIN = "mauwork-dl.zrshuiwu.com"
    private const val RELEASE_PAGE_PREFIX = "https://github.com/Viin-zx/dsh-mobile/releases/tag/"
    private const val MAX_DESCRIPTOR_BYTES = 16 * 1024
    private val VERSION = Regex("^\\d+\\.\\d+\\.\\d+(?:[-+][0-9A-Za-z.-]+)?$")
    private val RELEASE_TAG = Regex("^android-v\\d+\\.\\d+\\.\\d+(?:[-+][0-9A-Za-z.-]+)?$")

    /** Public download page for one published Android tag. */
    fun releasePageUrl(releaseTag: String): String = RELEASE_PAGE_PREFIX + releaseTag

    /** A published descriptor only updates the App when its build number is higher. */
    fun isNewer(published: AppUpdateInfo, currentVersionCode: Int): Boolean = published.versionCode > currentVersionCode

    /**
     * Whether an entry check is due. The first entry always checks; a backwards clock
     * counts as due so a corrected clock cannot suppress updates indefinitely.
     */
    fun isAutomaticCheckDue(nowMs: Long, lastAttemptMs: Long): Boolean =
        lastAttemptMs <= 0L || nowMs < lastAttemptMs || nowMs - lastAttemptMs >= AUTOMATIC_CHECK_INTERVAL_MS

    /** Parse a bounded descriptor, rejecting incomplete, inconsistent or oversized payloads. */
    fun parseDescriptor(bytes: ByteArray): AppUpdateInfo? {
        if (bytes.isEmpty() || bytes.size > MAX_DESCRIPTOR_BYTES) return null
        val json = runCatching { JSONObject(String(bytes, Charsets.UTF_8)) }.getOrNull() ?: return null
        val version = json.optString("version")
        val versionCode = json.optInt("versionCode", -1)
        val releaseTag = json.optString("releaseTag")
        if (!VERSION.matches(version) || versionCode <= 0 || !RELEASE_TAG.matches(releaseTag)) return null
        if (releaseTag != "android-v$version") return null
        val files = json.optJSONObject("files") ?: return null
        val compatibilityUrl = apkUrl(files.optString("compatibility")) ?: return null
        val irohUrl = apkUrl(files.optString("iroh")) ?: return null
        return AppUpdateInfo(
            version = version,
            versionCode = versionCode,
            releaseTag = releaseTag,
            compatibilityUrl = compatibilityUrl,
            irohUrl = irohUrl,
        )
    }

    /** Accept only an absolute HTTPS APK URL on the release origin. */
    private fun apkUrl(value: String): String? {
        if (value.isEmpty()) return null
        val uri = runCatching { java.net.URI(value) }.getOrNull() ?: return null
        if (uri.scheme != "https" || uri.host != DOWNLOAD_ORIGIN) return null
        if (uri.rawUserInfo != null || uri.rawFragment != null) return null
        if (!uri.path.orEmpty().endsWith(".apk")) return null
        return value
    }

    /** Fetch the descriptor bytes. Callers must run this off the main thread. */
    fun fetchDescriptor(): ByteArray {
        val connection = URL(DESCRIPTOR_URL).openConnection() as HttpURLConnection
        return try {
            connection.connectTimeout = 8_000
            connection.readTimeout = 8_000
            connection.instanceFollowRedirects = true
            connection.requestMethod = "GET"
            connection.setRequestProperty("Accept", "application/json")
            connection.setRequestProperty("User-Agent", "dsh-mobile-android")
            val status = connection.responseCode
            if (status != HttpURLConnection.HTTP_OK) throw IllegalStateException("descriptor_http_$status")
            val output = ByteArrayOutputStream()
            connection.inputStream.use { input ->
                val buffer = ByteArray(4_096)
                var total = 0
                while (true) {
                    val read = input.read(buffer)
                    if (read < 0) break
                    total += read
                    if (total > MAX_DESCRIPTOR_BYTES) throw IllegalStateException("descriptor_too_large")
                    output.write(buffer, 0, read)
                }
            }
            output.toByteArray()
        } finally {
            connection.disconnect()
        }
    }
}
