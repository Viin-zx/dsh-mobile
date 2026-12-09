package io.github.sayach.dshmobile

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class AppUpdateCheckerTest {
    private val compatUrl =
        "https://mauwork-dl.zrshuiwu.com/updates/android/android-v0.7.5/dsh-mobile-android-v0.7.5.apk"
    private val irohUrl =
        "https://mauwork-dl.zrshuiwu.com/updates/android/android-v0.7.5/dsh-mobile-android-v0.7.5-iroh.apk"
    private val filesJson = """{"compatibility":"$compatUrl","iroh":"$irohUrl"}"""

    private fun descriptor(
        version: String = "0.7.5",
        versionCode: Int = 90,
        releaseTag: String = "android-v0.7.5",
        files: String = filesJson,
    ): ByteArray = """{"version":"$version","versionCode":$versionCode,"releaseTag":"$releaseTag","files":$files}""".toByteArray()

    private fun info(versionCode: Int = 90): AppUpdateInfo =
        AppUpdateInfo("0.7.5", versionCode, "android-v0.7.5", compatUrl, irohUrl)

    @Test
    fun parsesACompletePublishedDescriptor() {
        assertEquals(
            AppUpdateInfo("0.7.5", 90, "android-v0.7.5", compatUrl, irohUrl),
            AppUpdatePolicy.parseDescriptor(descriptor()),
        )
    }

    @Test
    fun keepsTheTwoBuildLanesOnTheirOwnUrls() {
        val published = requireNotNull(AppUpdatePolicy.parseDescriptor(descriptor()))
        assertEquals(compatUrl, published.apkUrl(irohFull = false))
        assertEquals(irohUrl, published.apkUrl(irohFull = true))
    }

    @Test
    fun rejectsIncompleteOrInconsistentDescriptors() {
        assertNull(AppUpdatePolicy.parseDescriptor("""{"versionCode":90,"releaseTag":"android-v0.7.5"}""".toByteArray()))
        assertNull(AppUpdatePolicy.parseDescriptor(descriptor(versionCode = 0)))
        assertNull(AppUpdatePolicy.parseDescriptor(descriptor(versionCode = -3)))
        assertNull(AppUpdatePolicy.parseDescriptor(descriptor(releaseTag = "android-v0.7.4")))
        assertNull(AppUpdatePolicy.parseDescriptor(descriptor(releaseTag = "v0.7.5")))
        assertNull(AppUpdatePolicy.parseDescriptor(descriptor(version = "0.7")))
        assertNull(AppUpdatePolicy.parseDescriptor("not json".toByteArray()))
        assertNull(AppUpdatePolicy.parseDescriptor(ByteArray(0)))
    }

    @Test
    fun rejectsDescriptorsWithoutDownloadableApkUrls() {
        assertNull(AppUpdatePolicy.parseDescriptor(
            """{"version":"0.7.5","versionCode":90,"releaseTag":"android-v0.7.5"}""".toByteArray(),
        ))
        assertNull(AppUpdatePolicy.parseDescriptor(descriptor(files = """{"compatibility":"$compatUrl"}""")))
        assertNull(AppUpdatePolicy.parseDescriptor(descriptor(
            files = """{"compatibility":"http://mauwork-dl.zrshuiwu.com/a.apk","iroh":"$irohUrl"}""",
        )))
        assertNull(AppUpdatePolicy.parseDescriptor(descriptor(
            files = """{"compatibility":"https://evil.example/a.apk","iroh":"$irohUrl"}""",
        )))
        assertNull(AppUpdatePolicy.parseDescriptor(descriptor(
            files = """{"compatibility":"https://mauwork-dl.zrshuiwu.com/a.html","iroh":"$irohUrl"}""",
        )))
        assertNull(AppUpdatePolicy.parseDescriptor(descriptor(files = """{"compatibility":"$compatUrl","iroh":""}""")))
    }

    @Test
    fun rejectsAnOversizedDescriptor() {
        val oversized = ByteArray(17 * 1024) { ' '.code.toByte() }
        assertNull(AppUpdatePolicy.parseDescriptor(oversized))
    }

    @Test
    fun onlyAHigherBuildNumberIsAnUpdate() {
        assertTrue(AppUpdatePolicy.isNewer(info(versionCode = 90), 89))
        assertFalse(AppUpdatePolicy.isNewer(info(versionCode = 90), 90))
        assertFalse(AppUpdatePolicy.isNewer(info(versionCode = 90), 91))
    }

    @Test
    fun opensThePublishedReleasePage() {
        assertEquals(
            "https://github.com/Viin-zx/dsh-mobile/releases/tag/android-v0.7.5",
            AppUpdatePolicy.releasePageUrl("android-v0.7.5"),
        )
    }

    @Test
    fun entryChecksAreDueOnFirstEntryAndAfterTheInterval() {
        val now = 1_000_000_000L
        val interval = AppUpdatePolicy.AUTOMATIC_CHECK_INTERVAL_MS
        assertTrue(AppUpdatePolicy.isAutomaticCheckDue(now, lastAttemptMs = 0L))
        assertFalse(AppUpdatePolicy.isAutomaticCheckDue(now, lastAttemptMs = now))
        assertFalse(AppUpdatePolicy.isAutomaticCheckDue(now, lastAttemptMs = now - interval + 1))
        assertTrue(AppUpdatePolicy.isAutomaticCheckDue(now, lastAttemptMs = now - interval))
        // A clock that moved backwards must not suppress the check indefinitely.
        assertTrue(AppUpdatePolicy.isAutomaticCheckDue(now, lastAttemptMs = now + 1))
    }
}
