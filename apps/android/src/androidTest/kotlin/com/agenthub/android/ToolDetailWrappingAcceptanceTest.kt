package com.agenthub.android

import android.content.ClipboardManager
import android.content.Context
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
 * Real-emulator acceptance for F20 (Android structured tool detail wrapping & verbatim copy):
 * - Structured JSON objects/arrays soft-wrap vertically under narrow 280dp + 1.4x font
 * - Verbatim raw text is preserved (no re-serialization) and copied unchanged to clipboard
 * - Command execution output and unified diffs keep horizontal scrolling (unwrapped lines)
 */
class ToolDetailWrappingAcceptanceTest {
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
    fun structuredWrappingPolicyMatchesPlatformContract() {
        assertTrue(shouldWrapToolDetail("mcpToolCall", "  {\"key\":\"value\"}"))
        assertTrue(shouldWrapToolDetail("webSearch", "\n[{\"title\":\"doc\"}]"))
        assertFalse(shouldWrapToolDetail("commandExecution", "{\"status\":\"ok\"}"))
        assertFalse(shouldWrapToolDetail("fileChange", "--- a/file.kt\n+++ b/file.kt\n@@ -1 +1 @@\n+hello"))
        assertFalse(shouldWrapToolDetail("mcpToolCall", "plain unstructured log line"))
        assertFalse(shouldWrapToolDetail("mcpToolCall", "   "))
        assertFalse(shouldWrapToolDetail("mcpToolCall", null))
    }

    @Test
    fun narrowScreenWrapsStructuredJsonCopiesVerbatimAndKeepsCommandDiffHorizontal() {
        val rawJson = "  {\"operation\":\"inspect_workspace_inventory\",\"target\":{\"hostId\":\"host-alpha-01\",\"path\":\"/Users/dev/projects/very-long-nested-directory/sub/module/config.json\"},\"rawSpacing\":  true}"
        val rawCmdOut = "{\"stdout\":\"this-is-a-very-long-single-line-command-json-output-that-must-stay-horizontally-scrollable-without-wrapping-in-command-mode\"}"
        val rawDiff = "--- a/apps/android/src/main/kotlin/com/agenthub/android/ToolContent.kt\n+++ b/apps/android/src/main/kotlin/com/agenthub/android/ToolContent.kt\n+val veryLongUnifiedDiffLineThatMustRemainUnwrappedForHorizontalDiffReading = true"

        val mcpMsg = MobileMessage(
            id = "mcp-json",
            role = "tool",
            text = "mcp: inspect_workspace_inventory",
            kind = "mcpToolCall",
            detail = rawJson,
            status = "completed",
        )
        val cmdMsg = MobileMessage(
            id = "cmd-json",
            role = "tool",
            text = "curl -s https://localhost:8796/health",
            kind = "commandExecution",
            detail = rawCmdOut,
            status = "completed",
        )
        val diffMsg = MobileMessage(
            id = "diff-1",
            role = "tool",
            text = "apps/android/ToolContent.kt",
            kind = "fileChange",
            detail = rawDiff,
            status = "completed",
        )

        var darkTheme by mutableStateOf(false)

        ui.activityRule.scenario.onActivity { activity ->
            activity.setContent {
                val baseDensity = LocalDensity.current
                val narrowFontDensity = Density(density = baseDensity.density, fontScale = 1.4f)
                val colors = if (darkTheme) {
                    darkColorScheme(background = Color.Black, surface = Color(0xFF1C1C1E), onSurface = Color.White)
                } else {
                    lightColorScheme(background = Color.White, surface = Color.White, onSurface = Color.Black)
                }
                CompositionLocalProvider(LocalDensity provides narrowFontDensity) {
                    MaterialTheme(colorScheme = colors) {
                        Surface {
                            Column(Modifier.width(280.dp).verticalScroll(rememberScrollState())) {
                                ToolGroup("g-mcp", listOf(mcpMsg))
                                ToolGroup("g-cmd", listOf(cmdMsg))
                                ToolGroup("g-diff", listOf(diffMsg))
                            }
                        }
                    }
                }
            }
        }

        // Expand all 3 tool items
        ui.onNodeWithTag("tool-toggle-mcp-json").performScrollTo().performClick()
        ui.onNodeWithTag("tool-toggle-cmd-json").performScrollTo().performClick()
        ui.onNodeWithTag("tool-toggle-diff-1").performScrollTo().performClick()

        for (dark in listOf(false, true)) {
            ui.runOnIdle { darkTheme = dark }
            ui.waitForIdle()

            // Structured JSON wraps vertically into >= 3 lines with zero visual overflow & exact verbatim text
            val mcpLayout = layoutOf("tool-output-content-mcp-json")
            assertEquals(rawJson, mcpLayout.layoutInput.text.text)
            assertFalse("Structured JSON must not visually overflow (dark=$dark)", mcpLayout.hasVisualOverflow)
            assertTrue("Structured JSON should wrap into >= 3 lines on 280dp narrow viewport, got ${mcpLayout.lineCount}", mcpLayout.lineCount >= 3)

            // Command execution stays single-line horizontal (not wrapped)
            val cmdLayout = layoutOf("tool-output-content-cmd-json")
            assertEquals(rawCmdOut, cmdLayout.layoutInput.text.text)
            assertEquals("Command output must remain horizontal (1 line)", 1, cmdLayout.lineCount)

            // File diff keeps exact original line count (3 lines, unwrapped horizontal)
            val diffLayout = layoutOf("tool-output-content-diff-1")
            assertEquals(rawDiff, diffLayout.layoutInput.text.text)
            assertEquals("Diff output must remain unwrapped horizontal (3 lines)", 3, diffLayout.lineCount)
        }

        // Copy full verbatim structured JSON and verify exact clipboard contents
        ui.onNodeWithTag("tool-copy-mcp-json").performScrollTo().performClick()
        ui.waitForIdle()
        val clipboard = ui.activity.getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager
        val copiedJson = clipboard.primaryClip?.getItemAt(0)?.coerceToText(ui.activity)?.toString()
        assertEquals(rawJson, copiedJson)

        // Copy command and verify exact command text
        ui.onNodeWithTag("tool-copy-cmd-json").performScrollTo().performClick()
        ui.waitForIdle()
        val copiedCmd = clipboard.primaryClip?.getItemAt(0)?.coerceToText(ui.activity)?.toString()
        assertEquals(cmdMsg.text, copiedCmd)
    }
}
