package com.agenthub.android

import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.test.*
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withContext
import org.json.JSONArray
import org.json.JSONObject
import org.junit.*
import org.junit.Assert.*

/** Exercise one growing reply in an isolated session, preserving the installed profile. */
class MobileMarkdownFollowTest {
    @get:Rule(order=0) val foreground: org.junit.rules.TestRule=NativeTestForeground()
    @get:Rule(order=1) val ui=createAndroidComposeRule<MainActivity>()
    private var owned: OwnedControlAcceptance?=null
    private val session get()=checkNotNull(owned).session
    private fun main(block: suspend ()->Unit)=runBlocking { withContext(Dispatchers.Main) { block() } }

    @Before fun setUp() {
        ui.waitUntil(30_000) { !ui.activity.session.restoring }
        ui.runOnIdle {
            owned=OwnedControlAcceptance(ui.activity,"markdown-follow")
            session.resetAcceptance()
        }
    }

    @After fun verifyStorage() {
        owned?.let { control -> main { control.session.leaveForeground();control.verifyDefault() } }
    }

    @Test fun longMarkdownFollowsOnlyWhileReadingLatest() {
        ExecutionFixture().use { f ->
            val list=ui.onNodeWithTag("message-list")
            val latest=ui.onNodeWithTag("scroll-latest")
            val message=ui.onNodeWithTag("message-long-markdown")
            fun body(lines: Int)=(1..lines).joinToString("\n\n") { "## Section $it\n\nReading **paragraph** `$it`." }
            fun update(lines: Int, running: Boolean) {
                f.state=if(running) "running" else "idle"
                f.turn=if(running) "read-turn" else null
                f.planMessages=JSONArray().put(JSONObject().put("id","long-markdown").put("role","assistant")
                    .put("text",body(lines)).put("status",if(running)"streaming" else "completed"))
                f.eventCursor++
                if(lines==36) {
                    main { session.connect("Markdown test",f.server.endpoint,"") }
                    ui.waitUntil(10_000) { !session.loading && session.hasClient }
                    ui.runOnIdle { session.selectThread(session.threads.first()) }
                } else main { session.loadHistory(userInitiated=true)?.join() }
                ui.waitUntil(10_000) { !session.historyLoading && session.messages.lastOrNull()?.text==body(lines) && session.running==running }
                ui.waitForIdle()
            }
            fun atEnd() {
                val range=list.fetchSemanticsNode().config[SemanticsProperties.VerticalScrollAxisRange]
                assertEquals("Expected the native list to be at the bottom",range.maxValue(),range.value(),.01f)
                latest.assertDoesNotExist()
            }
            update(36,true);atEnd()
            update(42,true)
            atEnd()
            list.performTouchInput { swipeDown() }
            ui.waitForIdle()
            latest.assertIsDisplayed()
            val top=message.getUnclippedBoundsInRoot().top.value
            assertTrue(top<0f)
            fun retained() {
                latest.assertIsDisplayed()
                assertEquals(top,message.getUnclippedBoundsInRoot().top.value,1f)
            }
            update(46,true);retained()
            update(48,false);retained()
            update(50,false);retained()
            latest.performClick()
            ui.waitForIdle()
            update(52,false);atEnd()
            list.performTouchInput { swipeDown() }
            ui.waitForIdle()
            latest.assertIsDisplayed()
            repeat(4) {
                if(ui.onAllNodesWithTag("scroll-latest").fetchSemanticsNodes().isNotEmpty()) {
                    list.performTouchInput { swipeUp() }
                    ui.waitForIdle()
                }
            }
            atEnd()
            update(54,false);atEnd()
        }
    }
}
