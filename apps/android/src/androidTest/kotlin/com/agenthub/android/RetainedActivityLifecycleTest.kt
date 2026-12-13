package com.agenthub.android

import android.content.Intent
import androidx.test.core.app.ActivityScenario
import androidx.test.platform.app.InstrumentationRegistry
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotSame
import org.junit.Assert.assertSame
import org.junit.Assert.assertTrue
import org.junit.Test

class RetainedActivityLifecycleTest {
    @Test fun replacingTaskKeepsSessionActiveUntilLastActivityStops() {
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        fun launch() = ActivityScenario.launch<MainActivity>(
            Intent(context, MainActivity::class.java)
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TASK)
        )

        lateinit var first: MainActivity
        lateinit var shared: MobileSession
        launch().use { original ->
            original.onActivity {
                first = it
                shared = it.session
                assertTrue(shared.usageForeground)
            }
            val codexDiscovery = shared.discovery
            val easyWorkDiscovery = shared.easyWorkDiscovery
            launch().use { replacement ->
                val instrumentation = InstrumentationRegistry.getInstrumentation()
                // The outgoing Activity can receive onStop after the replacement resumes.
                val deadline = android.os.SystemClock.elapsedRealtime() + 10_000
                var destroyed = false
                while (!destroyed && android.os.SystemClock.elapsedRealtime() < deadline) {
                    instrumentation.runOnMainSync { destroyed = first.isDestroyed }
                    if (!destroyed) Thread.sleep(50)
                }
                assertTrue("Original Activity still running", destroyed)
                replacement.onActivity {
                    assertNotSame(first, it)
                    assertSame(shared, it.session)
                    assertTrue("Late onStop deactivated the visible session", shared.usageForeground)
                    assertSame(codexDiscovery, shared.discovery)
                    assertSame(easyWorkDiscovery, shared.easyWorkDiscovery)
                }
            }
        }
        assertFalse("Last owner must still stop foreground work", shared.usageForeground)
    }
}
