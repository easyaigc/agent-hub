package com.agenthub.android

import androidx.activity.compose.setContent
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.darkColorScheme
import androidx.compose.material3.lightColorScheme
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.test.*
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.compose.ui.text.TextLayoutResult
import androidx.compose.ui.unit.Density
import androidx.compose.ui.unit.dp
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TestRule

/**
 * Real-emulator acceptance for F15 (Android project picker full directory path wrapping):
 * - Long directory paths differing only in their tail wrap completely without 2-line ellipsis
 * - Narrow viewport (280dp) + large font scale (1.6x) renders >= 3 lines with zero visual overflow
 * - Same-named projects remain distinguishable and select their exact respective IDs in light & dark themes
 */
class ProjectPickerFullPathAcceptanceTest {
    @get:Rule(order = 0)
    val foreground: TestRule = NativeTestForeground()

    @get:Rule(order = 1)
    val ui = createAndroidComposeRule<MainActivity>()

    private fun layoutOf(tag: String): TextLayoutResult {
        val node = ui.onNodeWithTag(tag, useUnmergedTree = true).assertExists()
        var layout: TextLayoutResult? = null
        node.performSemanticsAction(SemanticsActions.GetTextLayoutResult) { get ->
            val out = mutableListOf<TextLayoutResult>()
            get(out)
            layout = out.single()
        }
        return checkNotNull(layout)
    }

    @Test
    fun narrowLargeFontWrapsFullLongPathsWithoutTruncationInLightAndDark() {
        val pathA = "/Users/developer/workspaces/organization-alpha/services/platform/team-east/shared-workspace-prod-release-v2"
        val pathB = "/Users/developer/workspaces/organization-alpha/services/platform/team-west/shared-workspace-staging-canary-v9"
        val projA = MobileProject("proj-a", "host-1", "shared-workspace", listOf(pathA))
        val projB = MobileProject("proj-b", "host-1", "shared-workspace", listOf(pathB))

        val picked = mutableListOf<String>()
        var darkTheme by mutableStateOf(false)

        ui.activityRule.scenario.onActivity { activity ->
            activity.setContent {
                val baseDensity = LocalDensity.current
                val largeFontDensity = Density(density = baseDensity.density, fontScale = 1.6f)
                val colors = if (darkTheme) {
                    darkColorScheme(background = Color.Black, surface = Color(0xFF1C1C1E), onSurface = Color.White)
                } else {
                    lightColorScheme(background = Color.White, surface = Color.White, onSurface = Color.Black)
                }
                CompositionLocalProvider(LocalDensity provides largeFontDensity) {
                    MaterialTheme(colorScheme = colors) {
                        Surface {
                            Column(Modifier.width(280.dp).verticalScroll(rememberScrollState())) {
                                ProjectChoiceRow(projA, recent = true, enabled = true) { picked.add("recent-a") }
                                ProjectChoiceRow(projA, recent = false, enabled = true) { picked.add(projA.id) }
                                ProjectChoiceRow(projB, recent = false, enabled = true) { picked.add(projB.id) }
                            }
                        }
                    }
                }
            }
        }

        for (dark in listOf(false, true)) {
            ui.runOnIdle { darkTheme = dark }
            ui.waitForIdle()

            val recentLayout = layoutOf("choose-recent-project-root-proj-a-0")
            val layoutA = layoutOf("choose-project-root-proj-a-0")
            val layoutB = layoutOf("choose-project-root-proj-b-0")

            assertEquals(pathA, recentLayout.layoutInput.text.text)
            assertEquals(pathA, layoutA.layoutInput.text.text)
            assertEquals(pathB, layoutB.layoutInput.text.text)

            assertFalse("Recent project path must not visually overflow (dark=$dark)", recentLayout.hasVisualOverflow)
            assertFalse("Project A path must not visually overflow (dark=$dark)", layoutA.hasVisualOverflow)
            assertFalse("Project B path must not visually overflow (dark=$dark)", layoutB.hasVisualOverflow)

            assertTrue("Expected >= 3 wrapped lines under narrow 280dp + 1.6x font, got ${layoutA.lineCount}", layoutA.lineCount >= 3)
            assertTrue("Expected >= 3 wrapped lines under narrow 280dp + 1.6x font, got ${layoutB.lineCount}", layoutB.lineCount >= 3)
        }

        ui.onNodeWithTag("choose-project-proj-a").performScrollTo().performClick()
        ui.onNodeWithTag("choose-project-proj-b").performScrollTo().performClick()
        ui.onNodeWithTag("choose-recent-project-proj-a").performScrollTo().performClick()
        assertEquals(listOf("proj-a", "proj-b", "recent-a"), picked)
    }
}
