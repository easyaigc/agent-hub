package com.agenthub.android

import androidx.test.platform.app.InstrumentationRegistry
import com.agenthub.core.TargetScope
import kotlinx.coroutines.runBlocking
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test
import java.util.UUID

class AntigravityAndroidBoundaryTest {
    private val target = TargetScope("antigravity", null, null, "host-android", "workspace", "runtime")
    private val client = MobileClient("host-android", "Synthetic", target, "https://example.invalid", true)
    private val reader = "a".repeat(64)
    private val position = ThreadReadPosition(4, "m", "b".repeat(64))
    private val original = NativePendingRead(target, "thread-android", reader, position)

    private fun receipt(request: NativePendingRead = original) = JSONObject()
        .put("hostId", request.target.hostId).put("target", CodexCommandCodec.target(request.target))
        .put("threadId", request.threadId).put("readerId", request.readerId).put("read", request.position.json())

    @Test fun utf8SourceDigestOnlyAppliesToTheRenderedBody() {
        val projection = antigravityReadProjection(MobileMessage("m", "assistant", "好🙂"))
        assertEquals("3b8af91be7a8ec6199ab3a01a6c8a9006981dacd1221a296db23a24c04cc7ce8", projection.sourceVersion)
        val host = position.copy(contentVersion = projection.sourceVersion)
        assertTrue(host.matches("m", "好🙂", null, projection))
        assertFalse(host.matches("m", "好", null, projection))
        assertFalse(host.matches("m", "好🙂", "running", projection))
        assertFalse(host.matches("m", "好🙂", null))
    }

    @Test fun extendedAcknowledgementMustProveTheSameRead() {
        val projection = ThreadReadState(position, reader, position)
        fun extended(state: ThreadReadState = projection) = receipt().put("readState", state.json())
        fun accept(value: JSONObject) = NativeThreadReadingWire.acknowledgement(original, value)
        assertEquals(5, accept(receipt()).length())
        assertEquals(5, accept(extended()).length())
        assertEquals(5, accept(extended(projection.copy(latest = position.copy(revision = 5)))).length())
        for (invalid in listOf(
            extended().put("threadId", "other"), extended().put("hostId", "other"),
            extended().put("target", CodexCommandCodec.target(TargetScope("antigravity", null, null, "host-android", "workspace", "other"))),
            extended().put("read", position.copy(messageId = "other").json()),
            extended().put("unexpected", true), extended(projection.copy(readerId = "c".repeat(64))),
            extended(projection.copy(latest = position.copy(messageId = "other"))),
            extended(projection.copy(read = null))
        )) assertTrue(runCatching { accept(invalid) }.isFailure)
        val codex = original.copy(target = TargetScope("codex", null, null, "host-android", "workspace", "runtime"))
        assertTrue(runCatching {
            NativeThreadReadingWire.acknowledgement(codex, receipt(codex).put("readState", projection.json()))
        }.isFailure)
    }

    @Test fun staleActiveListCannotDropTheRestoreEntryOrUndoAnUnarchive() {
        var time = 0L
        val directory = AntigravityArchiveDirectory { time }
        val row = MobileThread("thread-android", "host-android", "name", "idle", archived = false)
        val active = MobileWorkspace("host-android", "host-android", "machine-v2", emptyList(), listOf(row), null, null, target, emptyList(), "")
        val empty = active.copy(threads = emptyList())
        val archived = active.copy(threads = listOf(row.copy(archived = true)))
        val request = ChatActionRequest("host-android", target, "thread-android", UUID.randomUUID().toString(), "archive")
        directory.confirmed(request)
        val stale = directory.merge(archived, active.copy(threads = listOf(row.copy(title = "updated"))))
        assertEquals(true, stale.threads.single().archived)
        assertEquals("updated", stale.threads.single().title)
        assertEquals(true, directory.merge(stale, empty).threads.single().archived)
        val other = TargetScope("antigravity", null, null, "host-android", "workspace", "other")
        assertTrue(directory.merge(stale, empty.copy(scope = other)).threads.isEmpty())
        time += 4_000_000_000
        assertEquals(false, directory.merge(archived, active).threads.single().archived)
        directory.confirmed(request.copy(action = "unarchive"))
        assertEquals(false, directory.merge(active, empty).threads.single().archived)
        time += 4_000_000_000
        assertTrue(directory.merge(active, empty).threads.isEmpty())
    }

    @Test fun renameKeepsTheOriginalTargetAndTitleAcrossJournalReopen() = runBlocking {
        assertNull(antigravityChatTitle("   "))
        assertNull(antigravityChatTitle("a\nb"))
        assertNull(antigravityChatTitle("🙂".repeat(61)))
        val name = "🙂".repeat(60)
        assertEquals(name, antigravityChatTitle("  $name  "))
        val request = ChatActionRequest(client.id, target, "thread-android", UUID.randomUUID().toString(), "rename", name)
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        val namespace = "agy-actions-" + UUID.randomUUID()
        fun journal() = NativeOperationJournal(NativeSessionStorage(context, namespace))
        val saved = journal().prepare(client, null, "chat-action", request.body(), "key", "1")
        val restored = journal().records(saved.target).single()
        assertEquals(request.body().toString(), ChatActionCodec.request(JSONObject(restored.intent)).body().toString())
        assertFalse(restored.submissionAttempted)
    }
}
