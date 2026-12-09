package io.github.sayach.dshmobile

import java.io.File
import org.junit.Assert.assertTrue
import org.junit.Test

/** Source checks lock the entry-check wiring that keyless JVM tests cannot execute. */
class AppUpdateEntryWiringTest {
    @Test
    fun enteringTheAppRunsASilentUpdateCheck() {
        val activity = activitySource()
        assertTrue(activity.contains("maybeCheckForAppUpdateOnEntry()"))
        assertTrue(activity.contains("AppUpdatePolicy.isAutomaticCheckDue("))
        assertTrue(activity.contains("checkForAppUpdate(interactive = false)"))
        assertTrue(activity.contains("PREFERENCE_LAST_UPDATE_CHECK_AT"))
    }

    @Test
    fun theEntryCheckOnlySurfacesANewerBuild() {
        val activity = activitySource()
        assertTrue(activity.contains("if (!interactive) return@runOnUiThread"))
        assertTrue(activity.contains("if (!interactive && (!activityResumed || isInPictureInPictureMode)) return@runOnUiThread"))
        assertTrue(activity.contains("if (!updateDownloadInFlight) showUpdateAvailable(published)"))
    }

    private fun activitySource(): String = resFile("java/io/github/sayach/dshmobile/MainActivity.kt").readText()

    private fun resFile(path: String): File {
        val directories = listOf("src/main", "app/src/main", "apps/mobile/android/app/src/main")
        return generateSequence(File(requireNotNull(System.getProperty("user.dir")))) { it.parentFile }
            .flatMap { base -> directories.asSequence().map { File(base, "$it/$path") } }
            .first { it.isFile }
    }
}
