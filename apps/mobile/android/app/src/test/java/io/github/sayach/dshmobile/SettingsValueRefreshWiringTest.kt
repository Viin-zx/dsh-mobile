package io.github.sayach.dshmobile

import java.io.File
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * The settings list states each choice's current value. A sheet closes before its
 * listener runs, so a row that only reads the preference while the page is built
 * keeps showing the previous choice until the page is reopened.
 */
class SettingsValueRefreshWiringTest {
    private val source = sourceFile("java/io/github/sayach/dshmobile/MainActivity.kt").readText()

    @Test
    fun everySheetChoiceRefreshesItsOwnRow() {
        assertTrue(
            "picture-in-picture must update its row",
            methodBody("showPictureInPictureSettings")
                .contains("refreshSettingsValue(R.string.picture_in_picture_title, getString(pictureInPictureLabelResource()))"),
        )
        assertTrue(
            "the launcher icon choice must update its row",
            methodBody("applyAppIcon")
                .contains("refreshSettingsValue(R.string.icon_settings, getString(iconShortLabelResource(icon)))"),
        )
        assertTrue(
            "the automatic-switch choice must update its row",
            methodBody("saveSameHostMode")
                .contains("refreshSettingsValue(R.string.same_host_title, getString(sameHostLabelResource()))"),
        )
    }

    @Test
    fun theRowAndItsRefreshReadTheSameLabel() {
        val settings = methodBody("showSettings")
        assertTrue(settings.contains("getString(pictureInPictureLabelResource())"))
        assertTrue(settings.contains("getString(iconShortLabelResource(currentAppIcon()))"))
        assertTrue(settings.contains("getString(sameHostLabelResource())"))
    }

    @Test
    fun rowsAreRegisteredAndReleasedWithTheirPage() {
        val row = methodBody("settingsRow")
        assertTrue(row.contains("settingsValueViews[titleResource] = valueView"))
        assertTrue(
            "a replaced page must not leave the old labels reachable",
            methodBody("setPageContent").contains("settingsValueViews.clear()"),
        )
        val refresh = methodBody("refreshSettingsValue")
        assertTrue(refresh.contains("valueView.text = value"))
        assertTrue("the row keeps one accessibility phrase", refresh.contains("R.string.settings_row_accessibility"))
    }

    private fun methodBody(name: String): String {
        val start = source.indexOf("private fun $name(")
        assertTrue("$name not found", start >= 0)
        val next = Regex("\\n    (?:private|internal|protected|override|public) ")
            .find(source, start + 10) ?: return source.substring(start)
        return source.substring(start, next.range.first)
    }

    private fun sourceFile(path: String): File =
        generateSequence(File(requireNotNull(System.getProperty("user.dir")))) { it.parentFile }
            .flatMap { base ->
                listOf("src/main", "app/src/main", "apps/mobile/android/app/src/main").asSequence()
                    .map { File(base, "$it/$path") }
            }
            .first { it.isFile }
}
