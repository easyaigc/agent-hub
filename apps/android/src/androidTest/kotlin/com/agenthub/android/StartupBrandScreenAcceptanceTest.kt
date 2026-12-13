package com.agenthub.android

import android.os.ParcelFileDescriptor
import androidx.activity.compose.setContent
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.darkColorScheme
import androidx.compose.material3.lightColorScheme
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.test.*
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.lifecycle.Lifecycle
import androidx.test.platform.app.InstrumentationRegistry
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TestRule

/**
 * Real-emulator acceptance for F01 Android branded launch/recovery screen:
 * - Light & dark themes render brand logo, Agent Hub title, and localized recovery copy
 * - System reduced-motion (animator_duration_scale=0) disables breathing & hides decorative spinner
 * - Activity backgrounding (ON_STOP) pauses animation and foreground return (ON_RESUME) restores it
 * - Real cold-launch / reopen transitions smoothly into main product surface once ready
 */
class StartupBrandScreenAcceptanceTest {
    @get:Rule(order = 0)
    val foreground: TestRule = NativeTestForeground()

    @get:Rule(order = 1)
    val ui = createAndroidComposeRule<MainActivity>()

    private var savedAnimatorScale: String? = null

    private fun runShell(cmd: String): String {
        val pfd = InstrumentationRegistry.getInstrumentation().uiAutomation.executeShellCommand(cmd)
        return ParcelFileDescriptor.AutoCloseInputStream(pfd).bufferedReader().use { it.readText().trim() }
    }

    @After
    fun restoreAnimatorScale() {
        savedAnimatorScale?.let { original ->
            val value = if (original.isBlank() || original == "null") "1.0" else original
            runShell("settings put global animator_duration_scale $value")
        }
    }

    @Test
    fun motionPolicyRespectsReducedMotionAndLifecycle() {
        assertTrue(StartupMotionPolicy.shouldAnimate(reduceMotion = false, lifecycleActive = true))
        assertFalse(StartupMotionPolicy.shouldAnimate(reduceMotion = true, lifecycleActive = true))
        assertFalse(StartupMotionPolicy.shouldAnimate(reduceMotion = false, lifecycleActive = false))
        assertFalse(StartupMotionPolicy.shouldAnimate(reduceMotion = true, lifecycleActive = false))
    }

    @Test
    fun coldLaunchReachesMainSurfaceAndReopenPreservesReadyState() {
        ui.waitUntil(30_000) { !ui.activity.session.restoring }
        ui.onNodeWithTag("product-surface").assertIsDisplayed()
        ui.onAllNodesWithTag("app-startup-loading").assertCountEquals(0)

        // Simulate background -> foreground reopen
        ui.activityRule.scenario.moveToState(Lifecycle.State.CREATED)
        ui.activityRule.scenario.moveToState(Lifecycle.State.RESUMED)
        ui.waitUntil(15_000) { !ui.activity.session.restoring }
        ui.onNodeWithTag("product-surface").assertIsDisplayed()
    }

    @Test
    fun brandLaunchScreenHonorsLightDarkReducedMotionAndBackgroundPause() {
        savedAnimatorScale = runShell("settings get global animator_duration_scale")
        runShell("settings put global animator_duration_scale 1.0")

        val trace = mutableListOf<Triple<Boolean, Boolean, Boolean>>()
        var darkTheme by mutableStateOf(false)

        ui.activityRule.scenario.onActivity { activity ->
            activity.setContent {
                val colors = if (darkTheme) {
                    darkColorScheme(background = Color.Black, onBackground = Color.White)
                } else {
                    lightColorScheme(background = Color.White, onBackground = Color.Black)
                }
                MaterialTheme(colorScheme = colors) {
                    AppStartupBrandScreen(
                        onMotionStateChange = { reduce, active, animates ->
                            trace.add(Triple(reduce, active, animates))
                        },
                    )
                }
            }
        }

        // Light mode with normal motion: logo, title, recovery copy & spinner visible, animating = true
        ui.waitUntil(10_000) {
            ui.onAllNodesWithTag("app-startup-loading").fetchSemanticsNodes().isNotEmpty()
        }
        ui.onNodeWithTag("startup-brand-logo", useUnmergedTree = true).assertExists()
        ui.onNodeWithTag("startup-brand-title").assertIsDisplayed().assertTextEquals("Agent Hub")
        ui.onNodeWithTag("startup-status-text", useUnmergedTree = true).assertExists()
        ui.onNodeWithTag("startup-progress-spinner", useUnmergedTree = true).assertExists()
        ui.waitUntil(5_000) { trace.lastOrNull() == Triple(false, true, true) }

        // Dark mode keeps brand screen visible
        ui.runOnIdle { darkTheme = true }
        ui.onNodeWithTag("app-startup-loading").assertIsDisplayed()
        ui.onNodeWithTag("startup-brand-title").assertIsDisplayed()

        // Real Activity background pauses breathing animation; foreground return resumes it
        ui.activityRule.scenario.moveToState(Lifecycle.State.CREATED)
        ui.waitUntil(5_000) { trace.any { !it.second && !it.third } }
        ui.activityRule.scenario.moveToState(Lifecycle.State.RESUMED)
        ui.waitUntil(5_000) { trace.lastOrNull() == Triple(false, true, true) }

        // Real system reduced motion (animator_duration_scale = 0) stops breathing & removes decorative spinner
        runShell("settings put global animator_duration_scale 0")
        ui.waitUntil(5_000) { trace.lastOrNull() == Triple(true, true, false) }
        ui.onAllNodesWithTag("startup-progress-spinner", useUnmergedTree = true).assertCountEquals(0)
        ui.onNodeWithTag("startup-brand-title").assertIsDisplayed()

        // Restoring normal motion brings spinner & animation back cleanly
        runShell("settings put global animator_duration_scale 1.0")
        ui.waitUntil(5_000) { trace.lastOrNull() == Triple(false, true, true) }
        ui.onNodeWithTag("startup-progress-spinner", useUnmergedTree = true).assertExists()
        assertEquals(Triple(false, true, true), trace.last())
    }
}
