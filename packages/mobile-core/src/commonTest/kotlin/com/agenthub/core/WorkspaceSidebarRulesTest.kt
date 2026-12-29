package com.agenthub.core

import kotlin.io.encoding.Base64
import kotlin.test.*
import kotlinx.serialization.json.*

class WorkspaceSidebarRulesTest {
    @Test fun backgroundJobsAreIndependentOfForegroundControlsAndCountOnce() {
        val rules = WorkspaceSidebarRules
        assertEquals("background",rules.displayState("idle",2))
        for (state in listOf("running","waiting-for-approval","unknown","failed"))
            assertEquals(state,rules.displayState(state,2))
        assertEquals("idle",rules.displayState("idle",0))
        val rows = listOf(ConversationActivity("a","h","background"),ConversationActivity("a","h","running"),
            ConversationActivity("b","h","background"),ConversationActivity("c","other","background"))
        assertEquals(2,rules.runningCount("h",true,false,true,"desktop-runtime",rows))
        assertEquals("background",ChatManagementRules.taskStatus("background","completed",false,true,false).code)
    }

    @Test fun elapsedTimeUsesWholeUnitsAndNeverHidesALiveStatus() {
        val stamp = "2026-12-10T08:00:00.000+08:00"
        val start = kotlin.time.Instant.parse(stamp).toEpochMilliseconds()
        fun label(seconds: Int, state: String = "idle", status: String? = null, time: String? = stamp) =
            WorkspaceSidebarRules.elapsedLabel(state,status,time,start+seconds*1000L)
        assertNull(label(-1))
        assertNull(label(0,time="bad"))
        assertNull(label(0,time=null))
        assertEquals("<1m",label(59))
        assertEquals("1m",label(60))
        assertEquals("32m",label(32*60))
        assertEquals("59m",label(3599))
        assertEquals("1h",label(3600))
        assertEquals("23h",label(86399))
        assertEquals("1d",label(86400))
        assertEquals("2d",label(172800,"unknown","completed"))
        for (state in listOf("unknown","running","waiting-for-approval","background","failed"))
            assertNull(label(60,state))
        for (status in listOf("inProgress","failed","interrupted")) assertNull(label(60,status=status))
    }

    @Test fun pendingProjectsRemainAccessibleWithoutBecomingCurrentDesktopFoldersOrPins() {
        val projects=listOf(SidebarProjectState("current","h"),SidebarProjectState("pending","h"),SidebarProjectState("foreign","other"))
        val source=SidebarSource(1,listOf(SidebarPinnedItem("project","pending")),emptyList(),listOf("pending","current"),
            emptyList(),listOf("pending","pending","missing","foreign"))
        val order=WorkspaceSidebarRules.order("h",emptyList(),projects,emptyList(),source)
        assertEquals(listOf("current"),order.projectIds)
        assertEquals(emptyList(),order.pinned)
        assertEquals(listOf("pending"),order.pendingProjectIds)
    }
    private val vectors=Json.parseToJsonElement(Base64.decode(stateVectorBase64).decodeToString()).jsonObject
    private fun JsonObject.text(key: String)=getValue(key).jsonPrimitive.content
    private fun JsonObject.strings(key: String)=getValue(key).jsonArray.map { it.jsonPrimitive.content }
    private fun source(value: JsonElement?): SidebarSource? {
        val row=value as? JsonObject ?: return null
        val version=row.getValue("version").jsonPrimitive.int
        if(version!=1)return SidebarSource(version,emptyList(),emptyList(),emptyList(),emptyList())
        return SidebarSource(version,row.getValue("pinned").jsonArray.map { it.jsonObject.let { p -> SidebarPinnedItem(p.text("kind"),p.text("id")) } },
            row.strings("recentThreadIds"),row.strings("projectIds"),row.getValue("projectThreadIds").jsonObject.map { (key,ids) ->
                SidebarProjectThreads(key,ids.jsonArray.map { it.jsonPrimitive.content }) })
    }
    @Test fun retainedGoldenOrdersExcludeWrongHostArchivedMissingAndDuplicateIds() {
        for(entry in vectors.getValue("sidebar").jsonArray) {
            val test=entry.jsonObject;val input=test.getValue("input").jsonObject
            val threads=input.getValue("threads").jsonArray.map { it.jsonObject.let { t -> SidebarThreadState(t.text("id"),t.text("hostId"),
                t["projectId"]?.jsonPrimitive?.contentOrNull,t.strings("projectIds"),t.getValue("archived").jsonPrimitive.boolean) } }
            val projects=input.getValue("projects").jsonArray.map { it.jsonObject.let { p -> SidebarProjectState(p.text("id"),p.text("hostId")) } }
            val actual=WorkspaceSidebarRules.order(input.text("hostId"),threads,projects,input.strings("pinnedThreadIds"),source(input["source"]))
            val json=buildJsonObject {
                put("pinned",JsonArray(actual.pinned.map { buildJsonObject { put("kind",it.kind);put("id",it.id) } }))
                put("recentThreadIds",JsonArray(actual.recentThreadIds.map(::JsonPrimitive)))
                put("projectIds",JsonArray(actual.projectIds.map(::JsonPrimitive)))
                put("projectThreadIds",buildJsonObject { actual.projectThreads.forEach { put(it.projectId,JsonArray(it.threadIds.map(::JsonPrimitive))) } })
            }
            assertEquals(test.getValue("expected"),json,test.text("name"))
        }
    }
    @Test fun searchExpansionAndFiveRowLimitNeverChangeTheSavedPreferenceOrInputList() {
        for(entry in vectors.getValue("sidebarVisibility").jsonArray) {
            val test=entry.jsonObject;val ids=test.strings("ids").toMutableList();val before=ids.toList()
            val expanded=test.getValue("expanded").jsonPrimitive.boolean;val searching=test.getValue("searching").jsonPrimitive.boolean
            assertEquals(test.getValue("expectedExpanded").jsonPrimitive.boolean,WorkspaceSidebarRules.expanded(expanded,searching),test.text("name"))
            assertEquals(test.strings("expected"),WorkspaceSidebarRules.visibleIds(ids,expanded,searching),test.text("name"))
            assertEquals(before,ids,test.text("name"))
        }
    }
    @Test fun runningCountsKeepUnknownSeparateAndLifecycleIndependent() {
        val rows=vectors.getValue("runningCounts").jsonArray
        for(entry in rows) {
            val row=entry.jsonObject;val input=row.getValue("input").jsonObject
            val conversations=input.getValue("conversations").jsonArray.map { it.jsonObject.let { t -> ConversationActivity(t.text("id"),t.text("hostId"),t.text("state")) } }
            val expected=row.getValue("expected").jsonPrimitive.intOrNull
            assertEquals(expected,WorkspaceSidebarRules.runningCount(input.text("hostId"),input.getValue("online").jsonPrimitive.boolean,
                input.getValue("demo").jsonPrimitive.boolean,input.getValue("workspaceAvailable").jsonPrimitive.boolean,
                input["connectionMode"]?.jsonPrimitive?.contentOrNull,conversations),row.text("name"))
        }
        assertEquals(11,rows.size)
    }

}
