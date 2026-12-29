package com.agenthub.android

import androidx.compose.runtime.*
import com.agenthub.core.*
import kotlinx.coroutines.*
import org.json.JSONArray
import org.json.JSONObject
import java.util.UUID
import java.util.concurrent.atomic.AtomicLong

// Provider-neutral presentation data. Original IDs/content are retained for actions and recovery.
data class MobileMessage(val id: String, val role: String, val text: String, val status: String? = null,
    val kind: String? = null, val detail: String? = null, val runId: String? = null,
    val replyPhase: String? = null, val replyMessageId: String? = null, val files: List<String> = emptyList(),
    val attachments: List<MobileFile> = emptyList(), val blocks: String? = null, val createdAt: String? = null)
enum class ConnectionPhase { CONNECTING, WAITING, FAILED }
data class MobileClient(val id: String, val name: String, val scope: TargetScope? = null,
    val endpoint: String? = null, val online: Boolean = false, val mode: String = "history",
    val isDemo: Boolean = endpoint == null && scope == null, val readerId: String? = null,
    val requiresReadTarget: Boolean = false, val codexDirect: PairedCodexConnection? = null,
    val connectionPhase: ConnectionPhase = ConnectionPhase.CONNECTING,
    val agentConnection: AgentConnection? = null,
    val storageIdentity: MobileStorageIdentity? = null,
    val migrationEasyWork: MigratedEasyWorkConnection? = null,
    val relayRoute: RelayPeerRoute? = null,
    val authorization: ClientAuthorizationInfo? = null,
    val authorizationExpired: Boolean = false) {
    companion object {
        fun relaySyntheticEndpoint(hostId: String): String =
            "https://${hostId.lowercase()}.relay.agent-hub.internal"

        fun isRelaySyntheticEndpoint(endpoint: String?): Boolean {
            val host = try { endpoint?.let { java.net.URI(it).host?.lowercase() } } catch (_: Exception) { null }
            return host?.endsWith(".relay.agent-hub.internal") == true
        }
    }
    val isPureRelay: Boolean
        get() = relayRoute != null && (endpoint == null || isRelaySyntheticEndpoint(endpoint))
    fun isAuthorizationExpired(nowMillis: Long = System.currentTimeMillis()): Boolean =
        !isDemo && agentConnection == null && (authorizationExpired || authorization?.isExpired(nowMillis) == true)
    fun authorizationExpirySummary(nowMillis: Long = System.currentTimeMillis()): String? {
        if (isDemo || agentConnection != null) return null
        authorization?.let { return it.expirySummary(nowMillis, expiredOverride = authorizationExpired) }
        if (authorizationExpired) return "临时授权 · 已到期"
        return "永久授权"
    }
    val isAntigravityOnly: Boolean
        get() = authorization?.allowedAgents?.map { it.lowercase() }?.toSet() == setOf("antigravity")
    val isConnecting get() = migrationEasyWork==null && !isDemo && !online && !isAuthorizationExpired() && connectionPhase != ConnectionPhase.FAILED
    val connectionLabel get() = if(migrationEasyWork!=null) NativeMigrationEasyWorkGate.STATUS else if(isAuthorizationExpired()) "授权已到期" else if(online) "已连接" else if(isDemo) "离线 · 查看缓存" else when(connectionPhase) {
        ConnectionPhase.CONNECTING -> "正在连接…"
        ConnectionPhase.WAITING -> "正在重新连接…"
        ConnectionPhase.FAILED -> "连接未完成 · 查看缓存"
    }
    val sourceLabel get() = if (isDemo) "界面体验 · 本地示例" else when (mode) {
        "desktop-runtime" -> "原桌面连接"; "easywork-runtime" -> "EasyWork 连接"; "managed-runtime" -> "托管连接"; "shared-runtime" -> "共享连接"; "machine-v2" -> "Antigravity · 实时连接"; "bound-v1" -> "Antigravity · 绑定会话"; else -> "历史连接"
    }
}
data class PendingAgentLink(val presentation: String=UUID.randomUUID().toString(),val payload: String)
data class DraftDestination(val key: String,val selection: Long)
internal data class NativeConversationSnapshot(val client: MobileClient,val key: String,val threadId: String,
    val selection: Long,val navigation: Long,val connectionRevision: Long,val epoch: String?,val cursor: Long?,val historyRevision: Long?)
internal data class NewChatTarget(val client: MobileClient,val navigation: Long,val revision: Long,val selection: Long)
internal data class CreationWaitContext(val key: String,val record: SavedOperation,val client: MobileClient,val selection: Long,val navigation: Long,val revision: Long)
data class ComposerActionContext(val key: String,val client: MobileClient,val threadId: String,val selection: Long,
    val navigation: Long,val connectionRevision: Long,val turnId: String?,val state: String,val action: String,val draftVersion: String?,
    val taskUserMessageId: String?,val taskRunId: String?)
data class SidebarDisplayState(val recentExpanded: Boolean=false,val projectsExpanded: Boolean=true,val expandedLists: Set<String> = emptySet(),
    val pinnedSectionExpanded: Boolean=true,val recentSectionExpanded: Boolean=true)
data class ChatManagementContext(val key: String,val client: MobileClient,val thread: MobileThread,val selection: Long,val revision: Long)
data class MobileChatSearchContext(val key: String,val client: MobileClient,val threadId: String,val selection: Long,val revision: Long)
data class MobileChatSearchSelection(val context: MobileChatSearchContext,val message: MobileMessage,val query: String,
    val history: List<MobileMessage>,val complete: Boolean,val token: String=UUID.randomUUID().toString())

/** One bounded projection, including full content so reused IDs cannot hide edits. */
internal class NativeTimelineCache {
    private data class Input(val target: String, val messages: List<MobileMessage>, val limit: Int,
        val run: String?, val running: Boolean, val focus: String?)
    private var input: Input? = null
    private var value: TimelineProjection? = null
    fun project(target: String, messages: List<MobileMessage>, limit: Int, run: String?, running: Boolean, focus: String?): TimelineProjection {
        val next=Input(target,messages,limit,run,running,focus)
        if(input==next) value?.let { return it }
        val values=messages.map { it.timelineMessage() }
        val result=MessageProjection.focus(MessageProjection.project(values,limit,run,running),values,focus)
        input=next.copy(messages=messages.toList());value=result
        return result
    }
}

/** Main-thread native state; public rules and projection come from the shared core. */
@Stable
class MobileSession(private val storage: NativeSessionStorage? = null, reader: HostReads? = null, commandProvider: CodexCommands? = null) : NativePanelNoticeSession {
    companion object { const val P9_NOTIFICATION_COLD_PORT_HOOK = NativeChatNotificationColdStart.HOOK_VERSION }
    init { RelaySettingsStore.attach(storage) }
    var voice by mutableStateOf<VoiceInputController?>(null)
        private set
    internal var questionVoice by mutableStateOf<VoiceInputController?>(null);private set
    internal var questionVoiceKey by mutableStateOf<String?>(null);private set
    private var metadataEnqueueRevision=0L
    private var configuredVoiceDiscardPort: NativeVoiceDiscardPort?=null
    internal val voiceSettings by lazy { NativeVoiceSettings(tasks) }
    fun configureVoice(context: android.content.Context) {
        uploadContext=context.applicationContext // Memory-only; no new profile, identity, permission or background service.
        voiceSettings.inspector={ inspectNativeSystemVoice(context.applicationContext) }
        if(voice==null && storage!=null) voice=VoiceInputController(context.applicationContext,VoiceRecordingStore(context.applicationContext,storage)) { providers }
        if(questionVoice==null && storage!=null) questionVoice=VoiceInputController(context.applicationContext,VoiceRecordingStore(context.applicationContext,storage)) { providers }
        if(storage!=null) {
            voice?.let {if(it.localResultPort==null)it.localResultPort=NativeEncryptedVoiceLocalResultPort(storage)}
            questionVoice?.let {if(it.localResultPort==null)it.localResultPort=NativeEncryptedVoiceLocalResultPort(storage)}
        }
        configuredVoiceDiscardPort?.let { port ->
            voice?.let { if(it.discardPort==null)it.discardPort=port };questionVoice?.let { if(it.discardPort==null)it.discardPort=port }
        }
    }
    /** Storage owner supplies a durable local terminal writer; no Schema or remote cancellation here. */
    internal fun bindVoiceDiscardIfMissing(create: ()->NativeVoiceDiscardPort): Boolean {
        if(storage==null || configuredVoiceDiscardPort!=null)return false
        val port=create();configuredVoiceDiscardPort=port
        voice?.let { if(it.discardPort==null)it.discardPort=port };questionVoice?.let { if(it.discardPort==null)it.discardPort=port }
        return true
    }
    /** Parent supplies the storage-owner adapter. Retained Activity configure calls never create it twice. */
    internal fun bindVoicePreferencesIfMissing(create: ()->NativeVoicePreferenceStore): Boolean {
        if(storage==null)return false
        val attached=voiceSettings.bindIfMissing(localReady && foreground,create)
        if(localReady && foreground)voiceSettings.resumePreferences()
        return attached
    }
    internal fun bindStoredVoiceDiscardIfReady(context: android.content.Context): Boolean {
        val currentStorage=storage ?: return false
        if(!localReady || !foreground)return false
        return bindVoiceDiscardIfMissing { NativeEncryptedVoiceDiscardPort(VoiceRecordingStore(context.applicationContext,currentStorage)) }
    }
    internal fun bindStoredVoicePreferencesIfReady(): Boolean {
        val currentStorage=storage ?: return false
        return bindVoicePreferencesIfMissing { NativeEncryptedVoicePreferenceStore(currentStorage) }
    }
    val canUseVoice get()=canCompose && (!isAntigravityActive || "voice:target-bound:v1" in workspaceFor()?.capabilities.orEmpty()) && foreground && !selectedClient.isDemo && transferStatus==null && !importing && questionVoice?.active!=true
    private val desktopDictationPurpose get()=if(isAntigravityActive) "antigravity-dictation" else "codex-dictation"
    fun beginVoice(recoverSavedFile: Boolean=false) {
        val controller=voice ?: return
        if(!canUseVoice || controller.active) return
        val provider=if(recoverSavedFile)VoiceInputController.Provider.DESKTOP else voiceSettings.defaultProvider
        val dictationPurpose=desktopDictationPurpose
        val consent=if(recoverSavedFile)AISharingScope(selectedClient.scope ?: return,dictationPurpose)else if(provider==VoiceInputController.Provider.DESKTOP)requireSharing(dictationPurpose) ?: return
            else AISharingScope(selectedClient.scope ?: return,dictationPurpose)
        val original=VoiceDraft(selectedClient,consent,targetKey,version(targetKey),"voice-v1:"+voiceSHA((consent.key+"\u0000"+targetKey).toByteArray(Charsets.UTF_8)),selectedThread.takeIf { it.isNotEmpty() },text)
        val revision=revisions[selectedClient.id] ?: 0
        fun localCurrent()=localReady && foreground && targetKey==original.key && version(original.key)==original.version &&
            (revisions[original.client.id] ?: 0)==revision && selectedClient.id==original.client.id &&
            sameScope(selectedClient.scope,original.client.scope) && selectedClient.codexDirect?.fingerprint==original.certificate &&
            selectedClient.endpoint==original.client.endpoint && selectedClient.readerId==original.client.readerId && selectedClient.agentConnection==original.client.agentConnection
        fun current()=localCurrent() && (provider==VoiceInputController.Provider.SYSTEM || aiSharing.permits(consent))
        controller.start(original,allowed=::current,apply={ draft,transcript->
            if(current()) {
                val separator=if(draft.text.isEmpty() || draft.text.last().isWhitespace()) "" else "\n"
                text=draft.text+separator+transcript;true
            } else false
        },provider=provider,localAllowed=::localCurrent,localApply={draft,transcript ->
            if(!localCurrent())false else {val separator=if(draft.text.isEmpty()||draft.text.last().isWhitespace())""else "\n";text=draft.text+separator+transcript;true}
        },restoreOnly=recoverSavedFile,localDestination=voiceDraftDestination(::localCurrent))
    }
    internal fun questionVoiceIdentity(approval: MobileApproval,question: MobileQuestion,destination: DraftDestination)=
        NativeVoiceDestinationKeys.question(destination.key,approval.threadId,approval.turnId,approval.id,question.id)
    internal fun canBeginQuestionVoice(approval: MobileApproval,question: MobileQuestion,destination: DraftDestination)=
        localReady && foreground && !selectedClient.isDemo && approval.kind=="question" && question.custom && !question.secret && question in approval.questions &&
            canEditApproval(approval,destination) && voice?.active!=true && questionVoice?.active==false
    internal fun beginQuestionVoice(approval: MobileApproval,question: MobileQuestion,destination: DraftDestination,
        value: ()->String,change: (String)->Unit,recoverSavedFile: Boolean=false) {
        val controller=questionVoice ?: return
        if(!canBeginQuestionVoice(approval,question,destination))return
        val provider=if(recoverSavedFile)VoiceInputController.Provider.DESKTOP else voiceSettings.defaultProvider
        val consent=if(recoverSavedFile)AISharingScope(selectedClient.scope ?: return,desktopDictationPurpose)else if(provider==VoiceInputController.Provider.DESKTOP)requireSharing(desktopDictationPurpose) ?: return
            else AISharingScope(selectedClient.scope ?: return,desktopDictationPurpose)
        val client=selectedClient;val revision=revisions[client.id] ?: 0;val key=questionVoiceIdentity(approval,question,destination);val text=value()
        setQuestionVoiceDraft(approval,question,destination,text)
        val ownerKey=NativeVoiceDestinationKeys.owner(key);val draftRevision=version(ownerKey)
        val original=VoiceDraft(client,consent,key,draftRevision,"voice-v1:"+voiceSHA((consent.key+"\u0000"+key).toByteArray(Charsets.UTF_8)),approval.threadId,text)
        fun localCurrent()=localReady && foreground && questionVoiceKey==key && question.custom && !question.secret && question in approval.questions && canEditApproval(approval,destination) &&
            (revisions[client.id] ?: 0)==revision && selectedClient.id==client.id && sameScope(selectedClient.scope,client.scope) &&
            selectedClient.endpoint==client.endpoint && selectedClient.readerId==client.readerId && selectedClient.codexDirect?.fingerprint==original.certificate &&
            selectedClient.agentConnection==client.agentConnection && value()==text && version(ownerKey)==draftRevision
        fun current()=localCurrent() && (provider==VoiceInputController.Provider.SYSTEM || aiSharing.permits(consent))
        questionVoiceKey=key
        controller.start(original,::current,{ _,transcript ->
            if(!current())false else { val separator=if(text.isEmpty() || text.last().isWhitespace())"" else "\n";change(text+separator+transcript);true }
        },provider=provider,localAllowed=::localCurrent,localApply={_,transcript ->
            if(!localCurrent())false else {val separator=if(text.isEmpty()||text.last().isWhitespace())""else "\n";change(text+separator+transcript);true}
        },restoreOnly=recoverSavedFile,localDestination=voiceDraftDestination(::localCurrent) {change(it)})
    }
    internal fun questionVoiceDraft(approval: MobileApproval,question: MobileQuestion,destination: DraftDestination): String? {
        if(question.secret||!question.custom||!isCurrent(destination))return null
        return drafts[NativeVoiceDestinationKeys.owner(questionVoiceIdentity(approval,question,destination))]
    }
    internal fun setQuestionVoiceDraft(approval: MobileApproval,question: MobileQuestion,destination: DraftDestination,value: String) {
        if(question.secret||!question.custom||!canEditApproval(approval,destination)||!localReady||migrationPaused)return
        val key=NativeVoiceDestinationKeys.owner(questionVoiceIdentity(approval,question,destination))
        if(drafts[key]==value)return
        drafts[key]=value;draftVersions[key]=UUID.randomUUID().toString();persistMetadata()
    }
    private fun voiceDraftDestination(guard: ()->Boolean,questionChange: ((String)->Unit)?=null): NativeVoiceDraftDestinationPort? {
        val store=storage ?: return null
        return NativeEncryptedVoiceDraftDestinationPort(store,object: NativeVoiceDraftOwner {
            private var expected: NativeVoiceDraftWrite?=null
            private var preparedRevision=-1L
            override fun prepare(request: NativeVoiceDraftRequest): NativeVoiceDraftWrite {
                check(guard());preparedRevision=metadataEnqueueRevision
                return NativeVoiceDraftWrite.prepare(request,metadataSnapshot()).also {expected=it}
            }
            override fun publish(write: NativeVoiceDraftWrite): Boolean {
                if(expected!==write||preparedRevision!=metadataEnqueueRevision||!guard()||metadataSnapshot()!=write.before)return false
                val request=write.request;val key=request.ownerKey
                if(draftVersions[key]!=request.draft.version||drafts[key].orEmpty()!=request.draft.text)return false
                // This exact snapshot was already durably written/read back on the serial writer.
                // Publish without enqueueing an older in-memory metadata snapshot over that write.
                if(questionChange==null) {
                    easyWorkConnectionAuthority(this@MobileSession).invalidate()
                    if(suggestionUndo?.applied?.targetKey==key)suggestionUndo=null
                    textRevisions[key]=(textRevisions[key] ?: 0)+1
                }
                drafts[key]=request.text;draftVersions[key]=write.receipt.acceptedVersion
                questionChange?.invoke(request.text)
                return true
            }
        })
    }
    internal fun endQuestionVoice(key: String) {
        if(questionVoiceKey==key) { questionVoice?.cancel();questionVoiceKey=null }
    }
    val aiSharing=AISharingConsent(storage)
    var aiSharingRequest by mutableStateOf<AISharingRequest?>(null)
        private set
    private fun requireSharing(model: String? = null,original: String? = null,useCurrentModel: Boolean = true): AISharingScope? {
        val target=selectedClient.scope ?: run { error="电脑运行目标尚未就绪";return null }
        val captured=try { original?.let { AISharingScope.decode(JSONObject(it)) } ?: AISharingScope(target,
            AISharingRules.model(model ?: if(useCurrentModel) runtime?.settings?.model ?: selectedModel?.id else null)) }
        catch(e: Exception) { error="原共享许可范围无法核对，请查询原回执。";return null }
        if(!RuntimeIdentity.matches(target,captured.target)) { error="原输入的授权目标已变化，请查询原回执。";return null }
        if(aiSharing.permits(captured)) return captured
        aiSharingRequest=AISharingRequest(captured,targetKey,selectedClient.name,agentTitle,
            when(captured.model) { "codex-dictation"->"Codex 语音转写";"antigravity-dictation"->"Antigravity 语音转写";"follow-computer"->"跟随电脑端配置";else->models.firstOrNull { it.id==captured.model }?.name ?: captured.model })
        return null
    }
    internal fun requireAntigravityCoordinationSharing(target: TargetScope, computerName: String): Boolean {
        val scope = AISharingScope(target, "follow-computer")
        if (aiSharing.permits(scope)) return true
        aiSharingRequest = AISharingRequest(scope, targetKey, computerName, "Antigravity", "跟随电脑端配置")
        return false
    }
    fun dismissAISharing() { if(!aiSharing.busy) aiSharingRequest=null }
    fun allowAISharing() {
        val request=aiSharingRequest ?: return
        if(aiSharing.busy || request.targetKey!=targetKey || !RuntimeIdentity.matches(request.scope.target,selectedClient.scope)) { dismissAISharing();return }
        tasks.launch {
            try { aiSharing.allow(request);if(aiSharingRequest===request) aiSharingRequest=null }
            catch(e: Exception) { error=aiSharing.failure }
        }
    }
    fun revokeAISharing(id: String) {
        if(aiSharing.busy) return
        tasks.launch { try { aiSharing.revoke(id) } catch(e: Exception) { error=aiSharing.failure } }
    }
    var discovery: CodexHostDiscovery? by mutableStateOf(null)
    var easyWorkDiscovery: EasyWorkDiscovery? by mutableStateOf(null)
    var connectionBusy by mutableStateOf(false)
    var projectBusy by mutableStateOf(false)
    private var incomingEasyWorkLinkState: PendingAgentLink? by mutableStateOf(null)
    var incomingEasyWorkLink: PendingAgentLink?
        get()=incomingEasyWorkLinkState
        set(value) {if(incomingEasyWorkLinkState!=value){easyWorkConnectionAuthority(this).invalidate();incomingEasyWorkLinkState=value}}
    val easyWorkLogin=storage?.let(::EasyWorkLogin)
    private val easyWorkDeviceAuthorization=storage?.let(::EasyWorkDeviceAuthorization)
    private val migrationIo=NativeMigrationIoWork()
    internal val codexMigrationContext get()=migrationIo
    internal val codexDiscoveryAllowed get()=!migrationPaused&&!migrationRawPreparing&&migrationRawOwner==null&&tasks.coroutineContext[Job]!!.isActive
    private val migrationEasyWork=NativeEasyWorkMigrationOwners()
    internal val easyWorkMigrationContext get()=migrationIo+migrationEasyWork
    /** Compose can leave before an authorization's blocking IO exits. Session and registry keep
     * the complete action owned; releasing form UI is never an IO completion proof. */
    internal suspend fun <T> runEasyWorkConnectionFormAction(action: EasyWorkConnectionActionLease,work: suspend ()->T): T {
        check(android.os.Looper.myLooper()==android.os.Looper.getMainLooper())
        if(!localReady||migrationEasyWork.stopping)throw EasyWorkConnectionAbandoned()
        tasks.coroutineContext.ensureActive();action.checkpoint()
        return NativeEasyWorkFormAction.run(tasks,easyWorkMigrationContext,action,work)
    }
    private val easyWorkSessions=storage?.let { EasyWorkSessions(it,easyWorkLogin!!,easyWorkMigrationContext) }
    private val easyWorkAgent=easyWorkSessions?.let(::EasyWorkAgentClient)
    private val tasks = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate+migrationIo)
    internal val desktopSuggestionReader=NativeDesktopSuggestionReader(tasks)
    private val suggestionReadAhead=NativeSuggestionReadAhead(tasks)
    private var suggestionNeedsFreshHistory by mutableStateOf(false)
    private val textRevisions=mutableStateMapOf<String,Long>()
    private val handledSuggestions=mutableStateMapOf<String,Set<String>>()
    private var suggestionUndo by mutableStateOf<MobileSuggestionUndo?>(null)
    private var suggestionSurfaceOwner: String?=null
    private var suggestionSurfaceNavigation: String?=null
    private var suggestionSurfaceInteractive=false
    private var suggestionReadsVisible=false
    private var uploadContext:android.content.Context?=null
    internal val uploadJobs:NativeUploadCenter?=if(storage==null||reader!=null||commandProvider!=null||storage.localInspectionOnly)null else
        NativeUploadCenter(storage,tasks,
            clientFor={target->realClients.firstOrNull {target.matches(it)}},
            leaseFor={client->
                val target=NativeUploadTarget.capture(client);val revision=revisions[client.id]?:0L;val generation=migrationEpoch
                val current:()->Boolean={localReady&&!restoring&&!migrationPaused&&!migrationRawPreparing&&migrationRawOwner==null&&foreground&&generation==migrationEpoch&&(revisions[client.id]?:0L)==revision&&
                    realClients.any {target.matches(it)&&it.endpoint==client.endpoint&&it.readerId==client.readerId&&it.agentConnection?.credentialRef==client.agentConnection?.credentialRef}}
                current
            },
            resolveSource={client,row->
                if(row.manifest.purpose=="file-transfer") {
                    val context=checkNotNull(uploadContext)
                    val saved=withContext(Dispatchers.IO) {
                        val store=NativeComputerFileStore.open(context,storage,row.target.computerFileTarget())
                        val original=store.load().single {it.id==row.manifest.id}
                        require(original.manifest(client.id)==row.manifest.file)
                        checkNotNull(store.upload(original).uploadRange)
                    }
                    saved
                } else {
                    val m=row.manifest.file
                    val file=CreationFile(checkNotNull(row.sourceFileId),m.name,m.mediaType,m.sizeBytes,m.sha256)
                    val bytes=NativeDraftFiles(storage).bytes(file)
                    val read:(Long,Int)->ByteArray={offset,n->require(offset>=0&&offset+n<=bytes.size);bytes.copyOfRange(offset.toInt(),offset.toInt()+n)}
                    read
                }
            },commands={providers})
    private fun registry(reader: HostReads?,commands: CodexCommands?): AgentRegistry {
        val reads = reader ?: NativeHostReads { storage?.token(it).orEmpty() }
        val writes = commands ?: NativeCodexCommands { storage?.token(it).orEmpty() }
        return AgentRegistry(reads,writes).apply {
            easyWorkAgent?.let { register("easywork",it,it) }
            if(reads is AntigravityReadTransport && writes is AntigravityWriteTransport) {
                val antigravity=AntigravityAgentClient(reads,writes)
                register("antigravity",antigravity,antigravity)
            }
            uploads=if(reader==null&&commands==null)uploadJobs else null
        }
    }
    private var providers=registry(reader,commandProvider)
    internal var computerFiles by mutableStateOf<NativeComputerFileModel?>(null);private set
    internal fun hostDeviceToken(hostId: String): String = storage?.token(hostId).orEmpty()
    private fun computerFileReadingClient(): MobileClient? {
        val client=selectedClient
        val target=client.agentConnection?.target?:client.scope?:client.codexDirect?.target?:return null
        if(client.isDemo || (isAntigravityActive && "files:upload" !in workspace?.capabilities.orEmpty()))return null
        val resolved=client.copy(scope=target)
        return runCatching { ComputerFileTarget.capture(resolved);resolved }.getOrNull()
    }
    internal val canOpenComputerFiles get()=storage!=null&&localReady&&!migrationPaused&&!migrationRawPreparing&&
        migrationRawOwner==null&&computerFileReadingClient()!=null
    internal fun openComputerFiles(context: android.content.Context) {
        if(!canOpenComputerFiles)return
        computerFiles?.cancelLocalWait()
        val client=computerFileReadingClient()?:return;val owner=storage?:return
        val binding=ComputerFileTarget.capture(client)
        computerFiles=NativeComputerFileModel(context.applicationContext,client,owner,providers,tasks,uploads=uploadJobs) {
            localReady&&!migrationPaused&&!migrationRawPreparing&&migrationRawOwner==null&&
                tasks.coroutineContext[Job]!!.isActive&&(computerFileReadingClient()?.let {current->
                    binding.matches(current)&&current.endpoint==client.endpoint
                }==true)
        }
    }
    internal fun closeComputerFiles(){computerFiles?.cancelLocalWait()}
    private var reads: HostReads = providers
    private var commands: CodexCommands = providers
    val usage = MobileUsageStore { client -> commands.usage(client) }
    private var execution = storage?.let { NativeCodexFlow(it,reads,commands).apply { confirmedReplyReads=::confirmedReplyReads } }
    private val foregroundReadiness=ForegroundReadiness()
    private var foregroundBudget: Job? = null
    private var foregroundCheckTimedOut by mutableStateOf(false)
    private var freshQ04ReplyFenceBound=false
    internal fun bindFreshQ04ReplyDispatchFence(owner: NativeSessionStorage,checker: (NativeOriginalReplyDispatch)->Unit) {
        check(BuildConfig.DEBUG && storage===owner && !freshQ04ReplyFenceBound)
        check(clients.none {!it.isDemo} && operationRecords.isEmpty())
        checkNotNull(execution).bindFreshQ04ReplyDispatchFence(checker)
        freshQ04ReplyFenceBound=true
    }
    private val freshWorkspaces=mutableStateMapOf<String,Boolean>()
    private val freshHistories=mutableStateMapOf<String,Boolean>()
    private val draftVersions=mutableStateMapOf<String,String>()
    private val draftFiles=mutableStateMapOf<String,List<LocalDraftFile>>()
    private val attachmentImportGenerations=mutableStateMapOf<String,String>()
    private val attachmentPreparation=LocalAttachmentPreparation(tasks,{ execution?.files },::currentAttachmentImport,
        { draftFiles[it].orEmpty().size },{ destination,file ->
            val old=draftFiles[destination.key].orEmpty()
            val same=old.firstOrNull { it.manifest.id==file.manifest.id }
            require(same==null||same==file) { "原附件清单已改变" }
            if(same==null) {
                draftFiles[destination.key]=old+file
                draftVersions[destination.key]=UUID.randomUUID().toString();persistMetadata()
            }
        },{ file -> draftFiles.values.any { values -> values.any { it.manifest==file.manifest } } })
    private val generation=mutableStateMapOf<String,GenerationSettings>()
    private val generationPreferences=mutableStateMapOf<String,GenerationSettings>()
    private val dismissedReceiptFailures=mutableStateMapOf<String,Set<String>>()
    private val modelErrors=mutableStateMapOf<String,String>()
    val modelError get()=modelErrors[clientKey]
    private val preferredModes=mutableStateMapOf<String,String>()
    private val newProjects=mutableStateMapOf<String,String?>()
    private val recentProjectIDs=mutableStateMapOf<String,List<String>>()
    private val operations=mutableStateMapOf<String,List<SavedOperation>>()
    // Presentation while the immutable journal is being saved/authority is read.
    // This snapshot is never used to issue, retry, or restore a command.
    private val preparingCreationMessages=mutableStateMapOf<String,MobileMessage>()
    private var creationMessageCache: Pair<Triple<String,String,String>,MobileMessage>?=null
    private var pendingCreationWait by mutableStateOf<CreationWaitContext?>(null)
    private val busyTargets=mutableStateMapOf<String,String>()
    private val busyOwners=mutableMapOf<String,String>()
    private val busyCommands=mutableMapOf<String,String>()
    private val queueActionOwners=mutableStateMapOf<String,String>()
    private val replyRecordQueryOwners=mutableStateMapOf<Pair<String,String>,String>()
    private val replyRecordQueryErrors=mutableStateMapOf<Pair<String,String>,String>()
    private class StopOwner(val client: MobileClient,val thread: String,val turn: String,val selection: Long,val navigation: Long,val revision: Long)
    private val stoppingTargets=mutableStateMapOf<String,StopOwner>()
    private data class ApprovalAnswerKey(val target: String,val thread: String,val turn: String,val approval: String)
    private val answeringTargets=mutableStateMapOf<ApprovalAnswerKey,String>()
    private data class ForkNavigation(val id: String,val selection: Long,val draft: String)
    private val forkNavigation=mutableMapOf<String,ForkNavigation>()
    private val forkOptions=mutableStateMapOf<String,ThreadForkOptions>()
    private val forkOptionErrors=mutableStateMapOf<String,String>()
    private val forkOptionsLoading=mutableStateMapOf<String,Boolean>()
    private val forkRequests=mutableStateMapOf<String,String>()
    private val modelsByClient=mutableStateMapOf<String,List<CodexModel>>()
    private val observingOperations=mutableMapOf<String,Job>()
    private val connectionSuccesses=mutableMapOf<String,Long>()
    private val connectionReadFailures=mutableMapOf<String,String>()
    /** Process-local diagnostic only: no credential, response body or exception message. */
    internal val lastConnectionReadFailure: String? get()=connectionReadFailures[clientKey]
    private val conversationSyncIssues=mutableStateMapOf<String,ConversationSyncIssue>()
    private val conversationSnapshotRevisions=mutableMapOf<String,Long>()
    private var snapshotFence: Pair<Triple<String,Long,Long>,ConversationSnapshotFence>?=null
    private fun currentSnapshotFence(): ConversationSnapshotFence {
        val identity=Triple(targetKey,selectionRevision,revisions[selectedClient.id] ?: 0)
        return snapshotFence?.takeIf { it.first==identity }?.second ?: ConversationSnapshotFence().also { snapshotFence=identity to it }
    }
    private val usefulConversationProgress=ConversationUsefulProgress()
    private fun conversationProgressKey(key: String,client: MobileClient)="$key:$selectionRevision:${revisions[client.id] ?: 0}"
    internal val conversationSyncIssue: ConversationSyncIssue? get()=conversationSyncIssues[targetKey].takeUnless { selectedClient.isDemo || selectedThread.isEmpty() }
    private fun receivedConversationSnapshot(key: String,client: MobileClient,page: MobileHistory,proofIsFresh: Boolean=true) {
        receivePhoneReading(client,page,proofIsFresh)
        // Only the current latest page may update display metadata. Keep the
        // catalog's title, grouping, reading state and command target intact.
        if (proofIsFresh && key == targetKey && page.historyWindowKind != "earlier" &&
            page.threadId == selectedThread && page.scope != null && sameScope(page.scope, selectedClient.scope) &&
            page.runtimePresent && page.state != "unknown") {
            val prior = workspace
            val row = currentChat
            if (prior != null && row != null && sameScope(page.scope, prior.scope) &&
                (page.summary != null || row.backgroundTaskCount != null)) {
                val next = row.copy(state = page.state, lastTurnStatus = page.summary?.lastTurnStatus,
                    lastTurnCompletedAt = page.summary?.lastTurnCompletedAt,
                    backgroundTaskCount = page.summary?.backgroundTaskCount, lastActivityAt = page.summary?.lastActivityAt)
                if (next != row) {
                    val revised = prior.copy(threads = prior.threads.map { if (it.id == row.id) next else it })
                    putWorkspace(clientKey, client, revised.copy(wire = encodeWorkspace(revised).toString()))
                }
            }
        }
        if(proofIsFresh&&key==targetKey&&page.runtimePresent)suggestionNeedsFreshHistory=false
        val state=page.synchronization?.state
        val historyFresh=state in listOf("history","live-window") && page.synchronization?.checkedAt!=null
        val unavailable=state=="unavailable" || client.mode=="desktop-runtime" && page.runtime?.canControl==false && page.runtime.state=="unknown"
        if(proofIsFresh && (historyFresh || !unavailable))conversationSnapshotRevisions[key]=(conversationSnapshotRevisions[key] ?: 0)+1
        usefulConversationProgress.accepted(conversationProgressKey(key,client),state in listOf("history","live-window"),page.synchronization?.checkedAt,unavailable,proofIsFresh)
        when {
            historyFresh->{
                val liveWindow=state=="live-window"
                conversationSyncIssues[key]=ConversationSyncIssue(if(liveWindow)
                    "当前进度正从电脑实时同步；完整桌面状态暂不可用，较早历史按需加载。"
                    else "已从电脑同步最新历史进度，正在重试实时连接。",true,liveWindow)
            }
            unavailable->{
                if(conversationSyncIssues[key]==null || conversationSyncIssues[key]?.historyFresh==true)
                    conversationSyncIssues[key]=ConversationSyncIssue("未能取得此对话的最新进度，当前显示缓存。正在自动重试。")
            }
            else->conversationSyncIssues.remove(key)
        }
    }
    private var eventJob: Job?=null
    private var eventReadOwner: Any?=null
    private var networkRecoveryJob: Job?=null
    private var networkReadPath: String?=null
    private var historyRecoveryJob: Job?=null
    private var historyRecoveryIdentity: Triple<String,Long,Long>?=null
    private var readyHistorySelection: Triple<String,Long,Long>?=null
    private var foreground by mutableStateOf(true)
    val usageForeground: Boolean get()=foreground
    internal fun allowsPassiveClientRead(client: MobileClient): Boolean = localReady && foreground &&
        !migrationPaused && !migrationRawPreparing && migrationRawOwner==null &&
        client.migrationEasyWork==null && client.connectionPhase!=ConnectionPhase.FAILED &&
        realClients.any { current -> NativeReadingDirectory.sameConnection(current,client) &&
            current.migrationEasyWork==null && current.connectionPhase!=ConnectionPhase.FAILED }
    val importing: Boolean get()=attachmentPreparation.preparing(targetKey,attachmentImportGenerations[targetKey])||documentPicker?.recovery?.preparing(targetKey,attachmentImportGenerations[targetKey])==true||photoPicker?.recovery?.preparing(targetKey,attachmentImportGenerations[targetKey])==true||cameraCapture?.recovery?.preparing(targetKey,attachmentImportGenerations[targetKey])==true
    internal val attachmentRecoveryBusy: Boolean get()=listOfNotNull(documentPicker?.recovery,photoPicker?.recovery,cameraCapture?.recovery).any {!it.migrationIdle}
    internal val phoneReading=NativePhoneReadingStore(storage,tasks) {syncPhoneReadAcknowledgements();chatNotifications?.reconcile()}.apply {beforeNoticeRead={chatNotifications?.invalidateBeforeChange()}}
    internal var chatNotifications by mutableStateOf<NativeChatNotificationCoordinator?>(null)
        private set
    internal fun configureChatNotifications(context: android.content.Context) {
        if(chatNotifications!=null)return
        val store=storage ?: return
        val ledger=phoneReading.ledger ?: return
        val port=object:NativeChatNotificationSessionPort {
            override val storage=store
            override val easyWork = easyWorkAgent?.let { adapter -> object: NativeEasyWorkNotificationSessionPort {
                override val notifications: AgentTaskNotifications = adapter
                override val reads: AgentReads = adapter
                override fun ready() = localReady && foreground && phoneReading.ready && !migrationPaused
                override fun clients() = realClients.toList()
                override fun open(client: MobileClient, workspace: MobileWorkspace, thread: MobileThread, current: () -> Boolean): Boolean {
                    check(android.os.Looper.myLooper() == android.os.Looper.getMainLooper())
                    val saved = realClients.singleOrNull { it.id == client.id && sameScope(it.scope, client.scope) && it.agentConnection?.credentialRef == client.agentConnection?.credentialRef } ?: return false
                    if (!ready() || !current() || !sameScope(workspace.scope, saved.scope) || workspace.threads.none { it === thread }) return false
                    invalidatePanelNoticeContext(); chatNotifications?.navigationWillChange()
                    installWorkspaceDirectory(saved.cacheKey(null),workspace,preserveCatalog=true)
                    selectVerifiedClient(saved); selectThread(thread)
                    return selectedThread == thread.id && sameScope(selectedClient.scope, saved.scope)
                }
            } }
            override val reading=object:NativeChatNotificationReading {
                override suspend fun receive(event:NativeChatNotificationEvent):NativeChatNoticeReadingResult {
                    phoneReading.awaitReconciliation()
                    val original=chatNotificationReadingEvent(event)
                    if(original==null)return withContext(Dispatchers.Main.immediate) {
                        NativeChatNoticeReadingResult(event.kind==NativeChatNoticeKind.CONNECTION || event.isAntigravityDesktop,phoneReading.snapshot.count)
                    }
                    val value=withContext(Dispatchers.IO) {ledger.receive(original)}
                    withContext(Dispatchers.Main.immediate) {phoneReading.publish(value)}
                    return NativeChatNoticeReadingResult(withContext(Dispatchers.IO) {ledger.mayPresent(original)},value.count)
                }
                override fun mayPresent(event:NativeChatNotificationEvent):Boolean =
                    chatNotificationReadingEvent(event)?.let(ledger::mayPresent) ?: ((event.kind==NativeChatNoticeKind.CONNECTION || event.isAntigravityDesktop) && phoneReading.ready)
            }
            override fun state()=NativeChatNotificationSessionState(localReady,foreground,
                "$clientNavigationRevision:$selectionRevision:$phoneReadingEpoch",phoneReadingUncovered,
                phoneReading.ready && phoneReading.failure==null && NativeChatNotificationColdStart.pollingAllowed(store))
            override var unavailableConnectionTargets: Set<NativeChatNoticeTarget> = emptySet()
                private set
            override suspend fun savedConnections():List<NativeChatNotificationSavedConnection> {
                check(android.os.Looper.myLooper()==android.os.Looper.getMainLooper())
                val candidates=realClients.filter {!it.isDemo && it.scope?.agentId=="codex" && it.agentConnection==null && it.endpoint!=null}.toList()
                val generations=candidates.associate {it.id to (revisions[it.id] ?: 0L)}
                val saved=withContext(Dispatchers.IO) {store.snapshotTransaction {
                    NativeChatNotificationSavedConnection.inventory(candidates,store::token)
                }}
                check(localReady && foreground && candidates.all {source ->
                    (revisions[source.id] ?: 0L)==generations[source.id] &&
                    realClients.any {current -> current.id==source.id && sameScope(current.scope,source.scope) &&
                        current.endpoint==source.endpoint && current.codexDirect?.fingerprint==source.codexDirect?.fingerprint}
                }) {"Notification connection capture changed"}
                unavailableConnectionTargets=saved.unavailableTargets
                return saved.connections
            }
            override suspend fun reconcileActive(target:NativeChatNoticeTarget,ids:Set<String>,current:()->Boolean) {
                val scope=TargetScope("codex",null,null,target.hostId,target.workspaceId,target.runtimeId)
                val value=withContext(Dispatchers.IO) {ledger.reconcileNotificationActive(scope,ids,current)}
                withContext(Dispatchers.Main.immediate) {if(current())phoneReading.publish(value)}
            }
            override fun openExistingThread(location:NativeChatNotificationLocation,current:()->Boolean):Boolean {
                check(android.os.Looper.myLooper()==android.os.Looper.getMainLooper())
                if(!localReady || !foreground || !current())return false
                val saved=realClients.singleOrNull(location.connection::matches) ?: return false
                if(location.workspace.scope?.let {NativeChatNoticeTarget.from(it)}!=location.connection.target ||
                    location.workspace.threads.none {it===location.thread} || location.thread.hostId!=saved.id)return false
                invalidatePanelNoticeContext();chatNotifications?.navigationWillChange()
                installWorkspaceDirectory(saved.cacheKey(null),location.workspace,preserveCatalog=true)
                selectVerifiedClient(saved)
                selectThread(location.thread)
                return selectedThread==location.thread.id && sameScope(selectedClient.scope,saved.scope)
            }
        }
        chatNotifications=(NativeChatNotificationColdStart.coordinator(context,tasks,port,language) ?: NativeChatNotificationCoordinator.create(context,tasks,port,language)).also {
            it.updateComputers(realClients.toList());it.reconcile()
        }
    }
    private fun chatNotificationReadingEvent(event:NativeChatNotificationEvent):NativeReadingEvent? {
        if(event.kind==NativeChatNoticeKind.CONNECTION)return null
        val thread=event.threadId ?: return null
        val target=TargetScope("codex",null,null,event.target.hostId,event.target.workspaceId,event.target.runtimeId)
        val position=event.readPosition?.let {ThreadReadPosition(it.revision,it.messageId,it.contentVersion)}
        return NativeReadingEvent(event.id,target,thread,event.kind.wire,position,event.runId,event.requestId,event.operationId)
    }

    // P7 panel visibility uses the original P9 ledger and existing Session writer.
    override val panelNoticeLedger get()=phoneReading.ledger
    override val panelNoticeLifecycle get()=phoneReading.lifecycle
    internal val panelNoticeBinding get()=phoneReading.noticeBinding
    override val hasPanelNoticeBinding get()=phoneReading.noticeBinding!=null
    override suspend fun awaitPanelNoticeReading()=phoneReading.awaitReconciliation()
    private var panelNoticeRenderRevision=0L
    private val panelNoticeAuthorityGuard=object: NativeNoticeReadGuard {
        override fun <T> ifCurrent(block: ()->T): T? {
            val snapshot=androidx.compose.runtime.snapshots.Snapshot.takeSnapshot()
            return try { snapshot.enter {
                if(!localReady || !foreground || voice?.active==true || aiSharingRequest!=null || incomingEasyWorkLink!=null || importing || error!=null)null else block()
            } } finally { snapshot.dispose() }
        }
    }
    private fun invalidatePanelNoticeForHistory(key: String,page: MobileHistory) {
        if(key!=targetKey)return
        val old=historyPages[key]
        if(old?.runtime?.approvals!=page.runtime?.approvals || old?.runtime?.proposedPlan!=page.runtime?.proposedPlan ||
            old?.scope?.let {ThreadReadingIdentity.scopeKey(it)}!=page.scope?.let {ThreadReadingIdentity.scopeKey(it)})invalidatePanelNoticeContext()
    }
    private val panelBlockedCredentialRevisions=mutableMapOf<String,Long>()
    private fun invalidatePanelNoticeContext() { panelNoticeRenderRevision++;phoneReading.clearNoticePresentation() }
    private fun invalidatePanelNoticeCredential(id: String) {
        panelBlockedCredentialRevisions[id]=revisions[id] ?: 0
        invalidatePanelNoticeContext();phoneReading.lifecycle.leave()
    }
    override fun coverPanelNotices() {
        invalidatePanelNoticeContext();phoneReading.lifecycle.noticeSurface(false)
    }
    override fun capturePanelNoticePresentation(): NativePanelNoticePresentation? {
        val client=selectedClient;val scope=client.scope ?: return null;val thread=selectedThread
        val revision=revisions[client.id] ?: 0
        if(!localReady || !foreground || client.isDemo || thread.isEmpty() || thread.startsWith("draft-") ||
            incomingEasyWorkLink!=null || voice?.active==true || aiSharingRequest!=null || importing || error!=null || panelBlockedCredentialRevisions[client.id]==revision ||
            loadedHistorySelections[targetKey]!=(selectionRevision to revision))return null
        val page=historyPages[targetKey] ?: return null
        if(page.hostId!=client.id || page.threadId!=thread || page.scope==null ||
            runCatching {ThreadReadingIdentity.key(page.scope,thread)!=ThreadReadingIdentity.key(scope,thread)}.getOrDefault(true))return null
        val reader=client.readerId?.let(::nativeReaderId) ?: return null
        val original=runtime ?: return null
        val connection=readingSHA(JSONArray(listOf(client.id,client.endpoint,client.readerId,client.codexDirect?.fingerprint,
            client.agentConnection?.json()?.toString())).toString())
        val key=NativePanelNoticeKey(ThreadReadingIdentity.key(scope,thread),targetKey,reader,connection,
            selectionRevision,clientNavigationRevision,revision,phoneReadingEpoch,panelNoticeRenderRevision,original.approvals.toList(),original.proposedPlan)
        return NativePanelNoticePresentation(scope,thread,key,panelNoticeAuthorityGuard)
    }
    override fun presentPanelNotices(presentation: NativePanelNoticePresentation?,uncovered: Boolean) {
        phoneReading.lifecycle.foreground(foreground);phoneReading.lifecycle.noticeSurface(uncovered)
        // Revalidate on Main after composition. No notice/credential disk read occurs here.
        val current=if(uncovered)capturePanelNoticePresentation() else null
        phoneReading.presentNoticeFrame(current?.takeIf {presentation?.key==it.key})
    }

    private var phoneReadingProof by mutableStateOf<NativeReadingProof?>(null)
    private val phoneReadingFingerprint=NativeLegacyReadingFingerprint()
    private var phoneReadingEpoch=0L
    private val phoneReadingAcknowledgementOwners=mutableMapOf<String,String>()
    private val phoneReadingAcknowledgements=mutableMapOf<String,Job>()
    // A refused position remains local until the connection, position or explicit retry changes.
    private val deniedPhoneReads=mutableMapOf<String,Triple<Long,String,ThreadReadPosition>>()
    private var phoneReadingUncovered by mutableStateOf(false)
    private var phoneReadingRetry by mutableStateOf(0L)
    private var attemptedPhoneReading: NativeVisiblePhoneReading?=null
    private var cachedPhoneReading: NativeVisiblePhoneReading?=null
    private var phoneWorkspaceHead: Pair<String,ThreadReadPosition?>?=null
    private var phoneReadingDirectoryJob: Job?=null
    private var phoneReadingDirectoryOwner: Any?=null
    private var phoneReadingDirectoryGeneration=0L
    private var phoneReadingDirectoryAttemptNanos: Long?=null
    internal val phoneReadingDirectoryCompleted=mutableStateMapOf<String,Int>()
    internal val phoneReadingDirectoryFailures=mutableStateMapOf<String,String>()
    internal val phoneReadingDirectoryBusy get()=phoneReadingDirectoryJob?.isActive==true
    internal val phoneReadingError get()=phoneReading.failure ?: phoneReading.noticeFailure
    internal val phoneUnreadCount get()=phoneReading.snapshot.count
    internal val phoneUnreadKnown get()=phoneReading.ready
    fun unreadConversationCount(client: MobileClient): Int? = if(client.isDemo)0 else if(!phoneReading.ready)null else client.scope?.let(phoneReading.snapshot::count)
    fun showsPhoneUnread(thread: MobileThread): Boolean = if(selectedClient.isDemo)thread.showsUnread else
        thread.state !in listOf("running","waiting-for-approval") && selectedClient.scope?.let {
            thread.hostId==selectedClient.id && phoneReading.snapshot.isUnread(it,thread.id)
        }==true
    internal fun setPhoneReadingSurface(uncovered: Boolean) {
        val notificationSurfaceChanged=phoneReadingUncovered!=uncovered
        if(notificationSurfaceChanged)chatNotifications?.invalidateBeforeChange()
        phoneReadingUncovered=uncovered;phoneReading.lifecycle.foreground(foreground);phoneReading.lifecycle.uncovered(uncovered)
        if(!uncovered) { phoneReading.lifecycle.hideBody();attemptedPhoneReading=null;cachedPhoneReading=null;phoneReadingFingerprint.clear() }
        if(notificationSurfaceChanged)chatNotifications?.reconcile()
    }
    internal fun retryPhoneReading() { deniedPhoneReads.clear();phoneReading.retryNoticePresentation();attemptedPhoneReading=null;phoneReadingRetry++;reconcilePhoneReading() }
    /** A current accepted network page, independent of assistant content or read acknowledgements.
     * Restored rows cannot supply freshness. Runtime control remains a separate capability.
     */
    internal val selectedConversationNetworkSnapshot: NativeConversationSnapshot? get() {
        val client=selectedClient;val target=client.scope ?: return null;val key=targetKey
        val connection=revisions[client.id] ?: 0
        val page=historyPages[key] ?: return null
        if(!localReady || !foreground || client.isDemo || !client.online || selectedThread.isEmpty() ||
            loading || historyLoading || freshWorkspaces[clientKey]!=true || freshHistories[key]!=true ||
            readyHistorySelection!=Triple(key,selectionRevision,connection) || page.historyWindowKind=="earlier" ||
            page.hostId!=client.id || page.threadId!=selectedThread || page.scope==null || !sameScope(page.scope,target) ||
            workspace?.scope?.let { sameScope(it,target) }!=true)return null
        val historyFresh=page.synchronization?.let { it.state in listOf("history","live-window") && it.checkedAt!=null }==true
        val unavailable=page.synchronization?.state=="unavailable" ||
            client.mode=="desktop-runtime" && page.runtime?.canControl==false && page.runtime.state=="unknown"
        if(unavailable && !historyFresh)return null
        if((conversationSnapshotRevisions[key] ?: 0)<=0)return null
        return NativeConversationSnapshot(client,key,selectedThread,selectionRevision,clientNavigationRevision,connection,page.epoch,page.cursor,page.historyRevision)
    }
    internal val visiblePhoneReading: NativeVisiblePhoneReading? get() {
        val client=selectedClient;val target=client.scope ?: return null
        if(selectedThread.isEmpty())return null
        // Earlier pages/cache can add display rows, but only an accepted latest network page supplies reading proof.
        val proof=phoneReadingProof?.takeIf { it.threadId==selectedThread && sameScope(it.target,target) } ?: return null
        if(!localReady || !foreground || !phoneReadingUncovered || client.isDemo || !client.online || selectedThread.isEmpty() ||
            historyLoading || freshWorkspaces[clientKey]!=true || freshHistories[targetKey]!=true ||
            readyHistorySelection!=Triple(targetKey,selectionRevision,revisions[client.id] ?: 0) ||
            proof.selection!=selectionRevision || proof.connectionRevision!=(revisions[client.id] ?: 0) || proof.epoch!=phoneReadingEpoch)return null
        val position=NativePhoneReadingRules.latest(listOf(currentChat?.readState?.latest,proof.state?.latest,
            phoneReading.heads[ThreadReadingIdentity.key(target,selectedThread)])) ?: return null
        val message=messages.lastOrNull { it.id==position.messageId && it.role=="assistant" &&
            it.status !in listOf("inProgress","running","streaming","unknown") } ?: return null
        val content=NativeVisiblePhoneReading(client,targetKey,selectedThread,selectionRevision,revisions[client.id] ?: 0,phoneReadingRetry,position,NativeReadingBody(message.id,message.text,message.status))
        cachedPhoneReading?.let { if(it.copy(projection=null)==content)return it }
        val projection=if(target.agentId=="antigravity" && proof.state!=null) antigravityReadProjection(message) else null
        if(!position.matches(message.id,message.text,message.status,projection))return null
        return content.copy(projection=projection).also { cachedPhoneReading=it }
    }
    internal fun observeVisiblePhoneReading(content: NativeVisiblePhoneReading,visible: Boolean) {
        if(visiblePhoneReading!=content)return
        if(!visible) { if(attemptedPhoneReading!=null)chatNotifications?.invalidateBeforeChange();phoneReading.lifecycle.hideBody();attemptedPhoneReading=null;return }
        if(attemptedPhoneReading==content)return
        val reader=content.client.readerId?.let(::nativeReaderId) ?: return
        chatNotifications?.invalidateBeforeChange();attemptedPhoneReading=content;phoneReading.visible(content,reader)
    }
    // A paired Host can expose two independent readers. Keep both scopes in the ledger
    // while switching clients, but submit only against a fresh matching workspace.
    private fun readingClients(): List<MobileClient> = buildList {
        for (base in realClients) {
            if (base.isDemo) continue
            if (base.scope!=null && base.scope.agentId!="antigravity" && !base.isAntigravityOnly) add(base)
            if (base.agentConnection!=null || base.migrationEasyWork!=null) continue
            val snapshot=antigravityWorkspaces[base.id] ?: continue
            val target=snapshot.scope ?: continue
            if (target.agentId=="antigravity" && target.hostId==base.id)
                add(base.copy(scope=target,mode=snapshot.mode,requiresReadTarget=true))
        }
    }
    private fun readingKey(client: MobileClient) = workspaceKey(client,requireNotNull(client.scope).agentId)
    private fun readingWorkspace(client: MobileClient) = workspaceFor(client,requireNotNull(client.scope).agentId)
    private fun reconcilePhoneReading() {
        if(!localReady)return
        val head=targetKey to workspace?.threads?.firstOrNull { it.id==selectedThread }?.readState?.latest
        if(phoneWorkspaceHead!=head) { phoneWorkspaceHead=head;phoneReading.lifecycle.hideBody();attemptedPhoneReading=null }
        val clients=readingClients()
        val scopes=clients.map { ThreadReadingIdentity.scopeKey(it.scope!!) }.toSet()
        phoneReadingDirectoryCompleted.keys.toList().filter { it !in scopes }.forEach(phoneReadingDirectoryCompleted::remove)
        phoneReadingDirectoryFailures.keys.toList().filter { it !in scopes }.forEach(phoneReadingDirectoryFailures::remove)
        val values=clients.flatMap { client ->
            val workspace=readingWorkspace(client)
            if(workspace==null || !sameScope(workspace.scope,client.scope))emptyList() else workspace.threads.map { thread ->
                NativeReadingSnapshot(client.scope!!,thread.id,thread.readState?.latest,thread.unread,client.readerId?.let(::nativeReaderId),thread.readState)
            }
        }.toMutableList()
        val legacy=mutableListOf<NativeLegacyReading>()
        phoneReadingProof?.takeIf { proof -> clients.any { sameScope(it.scope,proof.target) } }?.let { proof ->
            val client=clients.first { sameScope(it.scope,proof.target) }
            val source=readingWorkspace(client)?.threads?.firstOrNull { it.id==proof.threadId }?.unread ?: false
            if(proof.state!=null)values.add(NativeReadingSnapshot(proof.target,proof.threadId,proof.state.latest,source,client.readerId?.let(::nativeReaderId),proof.state))
            else proof.legacy?.let { legacy.add(it.copy(sourceUnread=source)) }
        }
        phoneReading.reconcile(clients.mapNotNull { it.scope },values,legacy)
    }
    private fun receivePhoneReading(client: MobileClient,page: MobileHistory,fresh: Boolean) {
        if(client.id!=selectedClient.id || !sameScope(client.scope,selectedClient.scope) || page.threadId!=selectedThread)return
        // A replacement/cache snapshot cannot borrow the last latest-page proof, even if its body is identical.
        if(!fresh || page.scope==null || !sameScope(page.scope,client.scope) || page.historyWindowKind=="earlier") {
            releasePhoneReadingProof();return
        }
        val target=client.scope ?: return
        val key=ThreadReadingIdentity.key(target,page.threadId)
        phoneReading.focus(key)
        val legacy=if(page.readState==null)page.messages.lastOrNull { it.role=="assistant" && it.status !in listOf("inProgress","running","streaming","unknown") }?.let {
            NativeLegacyReading(target,page.threadId,it.id,phoneReadingFingerprint.version(key,it.id,it.text,it.status ?: "completed"),false)
        }else null
        val next=NativeReadingProof(target,page.threadId,page.readState,legacy,selectionRevision,revisions[client.id] ?: 0,phoneReadingEpoch)
        val changed=phoneReadingProof!=next
        val visibleBodyChanged=cachedPhoneReading?.body?.let { body -> page.messages.none(body::matches) }==true
        if(changed || visibleBodyChanged) { phoneReading.lifecycle.hideBody();attemptedPhoneReading=null;cachedPhoneReading=null }
        phoneReadingProof=next
        if(changed)reconcilePhoneReading() else syncPhoneReadAcknowledgements()
    }
    private fun releasePhoneReadingProof() {
        phoneReadingProof=null;phoneReadingFingerprint.clear();attemptedPhoneReading=null;cachedPhoneReading=null
        phoneReading.lifecycle.leave();phoneReading.focus(null)
    }
    /** One serial sweep, coalesced with existing foreground refresh; never navigates or fetches history. */
    internal fun refreshPhoneReadingDirectory(force: Boolean=false,seedClient: MobileClient?=null,seed: MobileWorkspace?=null): Job? {
        if(!localReady || !foreground || incomingEasyWorkLink!=null || phoneReading.ledger==null)return null
        phoneReadingDirectoryJob?.takeIf { it.isActive }?.let { return it }
        val now=System.nanoTime()
        if(!force && phoneReadingDirectoryAttemptNanos?.let { now-it<30_000_000_000L }==true)return null
        phoneReadingDirectoryAttemptNanos=now
        val clients=realClients.filter { !it.isDemo && it.scope!=null && allowsPassiveClientRead(it) }.map { Triple(it,revisions[it.id] ?: 0,workspaceManagementRevisions[it.cacheKey(null)] ?: 0) }
        val epoch=phoneReadingDirectoryGeneration;val owner=Any();phoneReadingDirectoryOwner=owner
        phoneReadingDirectoryJob=tasks.launch {
            try {
                for((client,revision,management) in clients) {
                    fun current()=allowsPassiveClientRead(client) && incomingEasyWorkLink==null && epoch==phoneReadingDirectoryGeneration &&
                        (revisions[client.id] ?: 0)==revision && (workspaceManagementRevisions[client.cacheKey(null)] ?: 0)==management &&
                        realClients.any { NativeReadingDirectory.sameConnection(it,client) }
                    if(!current())continue
                    val key=ThreadReadingIdentity.scopeKey(client.scope!!)
                    phoneReadingDirectoryCompleted.remove(key)
                    try {
                        val first=seed.takeIf { seedClient!=null && NativeReadingDirectory.sameConnection(seedClient,client) }
                        val result=NativeReadingDirectory.collect(client,first,::current) { cursor -> reads.workspace(client,null,cursor) }
                        if(!current())continue
                        phoneReading.reconcile(readingClients().mapNotNull { it.scope },result.values,emptyList())
                        phoneReading.awaitReconciliation()
                        if(current()) { phoneReadingDirectoryCompleted[key]=result.pages;phoneReadingDirectoryFailures.remove(key) }
                    }catch(cancel: CancellationException) { if(!isActive || epoch!=phoneReadingDirectoryGeneration)throw cancel }
                    catch(failure: Exception) { if(current())phoneReadingDirectoryFailures[key]=failure.message ?: failure.javaClass.simpleName }
                    catch(_: OutOfMemoryError) { if(current())phoneReadingDirectoryFailures[key]="OutOfMemoryError" }
                }
            }finally { if(phoneReadingDirectoryOwner===owner) { phoneReadingDirectoryJob=null;phoneReadingDirectoryOwner=null } }
        }
        return phoneReadingDirectoryJob
    }
    private fun stopPhoneReadingDirectory() {
        phoneReadingDirectoryGeneration++;phoneReadingDirectoryJob?.cancel();phoneReadingDirectoryJob=null;phoneReadingDirectoryOwner=null
        phoneReadingDirectoryAttemptNanos=null;phoneReadingDirectoryCompleted.clear();phoneReadingDirectoryFailures.clear()
    }
    private fun currentPhoneReadingClient(client: MobileClient,revision: Long,epoch: Long): Boolean = localReady && foreground && epoch==phoneReadingEpoch &&
        readingClients().any { it.id==client.id && sameScope(it.scope,client.scope) && it.endpoint==client.endpoint &&
            it.codexDirect?.fingerprint==client.codexDirect?.fingerprint && it.readerId==client.readerId && it.agentConnection==client.agentConnection } &&
        (revisions[client.id] ?: 0)==revision && freshWorkspaces[readingKey(client)]==true &&
        sameScope(readingWorkspace(client)?.scope, client.scope)
    private fun syncPhoneReadAcknowledgements() {
        val ledger=phoneReading.ledger ?: return
        if(!localReady || !foreground)return
        tasks.launch {
            val pending=try { withContext(Dispatchers.IO) { ledger.pendingReads().filter(phoneReading::allowsPendingRead) } }catch(_: Exception) { return@launch }
            deniedPhoneReads.keys.retainAll(pending.map { ThreadReadingIdentity.key(it.target,it.threadId) }.toSet())
            val clients=readingClients()
            pending.forEach { request ->
                val client=clients.firstOrNull { sameScope(it.scope,request.target) && it.online &&
                    !it.isAuthorizationExpired() &&
                    it.authorization?.allowedAgents.let { agents -> agents.isNullOrEmpty() || agents.any { name -> name.equals(request.target.agentId,true) } } &&
                    it.readerId?.let(::nativeReaderId)==request.readerId && "threads:read-state" in readingWorkspace(it)?.capabilities.orEmpty() } ?: return@forEach
                val key=ThreadReadingIdentity.key(request.target,request.threadId)
                if(phoneReadingAcknowledgements[key]?.isActive==true)return@forEach
                val revision=revisions[client.id] ?: 0;val epoch=phoneReadingEpoch;val owner=UUID.randomUUID().toString()
                if (deniedPhoneReads[key]==Triple(revision,request.readerId,request.position))return@forEach
                phoneReadingAcknowledgementOwners[key]=owner
                phoneReadingAcknowledgements[key]=tasks.launch {
                    try {
                        if(!currentPhoneReadingClient(client,revision,epoch))return@launch
                        if(!phoneReading.allowsPendingRead(request))return@launch
                        val acknowledgement=commands.acknowledgeRead(client,request)
                        if(!currentPhoneReadingClient(client,revision,epoch))return@launch
                        val value=withContext(Dispatchers.IO) { ledger.acknowledge(request,acknowledgement) }
                        if(currentPhoneReadingClient(client,revision,epoch))phoneReading.publish(value)
                    }catch(cancel: CancellationException) { throw cancel }
                    catch(failure: CodexCommandError) {
                        if (failure.status in listOf(401,403) && currentPhoneReadingClient(client,revision,epoch)) {
                            deniedPhoneReads[key]=Triple(revision,request.readerId,request.position)
                        } else if(failure.status==409 && currentPhoneReadingClient(client,revision,epoch)) {
                            val value=withContext(Dispatchers.IO) { ledger.settleStaleAcknowledgement(request) };phoneReading.publish(value)
                        }
                    }catch(_: Exception) { /* Keep the exact local read pending until a fresh authenticated reconciliation. */ }
                    finally {
                        if(phoneReadingAcknowledgementOwners[key]==owner) {
                            phoneReadingAcknowledgementOwners.remove(key);phoneReadingAcknowledgements.remove(key)
                            if(isActive && currentPhoneReadingClient(client,revision,epoch)) {
                                val newer=try { withContext(Dispatchers.IO) { ledger.pendingReads().any {
                                    phoneReading.allowsPendingRead(it) && ThreadReadingIdentity.key(it.target,it.threadId)==key && it.position!=request.position
                                } } }catch(_: Exception) { false }
                                if(newer)syncPhoneReadAcknowledgements()
                            }
                        }
                    }
                }
            }
        }
    }
    private val selectedClientAgents = mutableStateMapOf<String, String>()
    private val antigravityWorkspaces = mutableStateMapOf<String, MobileWorkspace>()
    private val realClients = mutableStateListOf<MobileClient>()
    val clients: List<MobileClient> get() = realClients.toList() + if (demo) DemoMobileData.clients else emptyList()
    var demo by mutableStateOf(false)
    private var rawSelectedClient by mutableStateOf(DemoMobileData.clients.first())
    val selectedClient: MobileClient get() = scopedClient(rawSelectedClient)
    fun activeAgentId(client: MobileClient = rawSelectedClient): String {
        if (client.isDemo || client.agentConnection != null || client.migrationEasyWork != null) {
            return client.agentConnection?.target?.agentId ?: client.scope?.agentId ?: "codex"
        }
        if (client.isAntigravityOnly) return "antigravity"
        return if (selectedClientAgents[client.id] == "antigravity") "antigravity" else "codex"
    }
    val activeAgentId: String get() = activeAgentId(rawSelectedClient)
    val isAntigravityActive: Boolean get() = !rawSelectedClient.isDemo && activeAgentId == "antigravity"
    val supportsChatAttachments: Boolean get() = !isAntigravityActive || workspaceFor()?.capabilities.orEmpty().let { "attachments:reference:v1" in it || "files:upload" in it }
    fun supportsAntigravity(client: MobileClient): Boolean {
        if (client.isDemo || client.agentConnection != null || client.migrationEasyWork != null) return false
        if (client.isAntigravityOnly) return true
        val codexCaps = workspaces[client.cacheKey(null)]?.capabilities.orEmpty()
        if ("antigravity:desktop:v1" in codexCaps || "antigravity:desktop:v2" in codexCaps || "antigravity:history:v1" in codexCaps) return true
        if (discovery?.hosts?.firstOrNull { it.id == client.id }?.advertisesAntigravity == true) return true
        if (antigravityWorkspaces.containsKey(client.id)) return true
        return false
    }
    private fun scopedClient(base: MobileClient): MobileClient {
        if (base.isDemo || base.agentConnection != null || base.migrationEasyWork != null) return base
        if (activeAgentId(base) != "antigravity") return base
        val agy = antigravityWorkspaces[base.id]
        val agyScope = agy?.scope ?: TargetScope("antigravity", null, null, base.id, base.id, "pending")
        return base.copy(
            scope = agyScope,
            mode = agy?.mode ?: AntigravityDesktopMode.BOUND.wire,
            requiresReadTarget = true,
        )
    }
    internal fun workspaceKey(client: MobileClient, agentId: String = activeAgentId(client)): String =
        if (!client.isDemo && agentId == "antigravity") "antigravity:${client.id}" else client.cacheKey(null)
    internal fun workspaceFor(client: MobileClient = rawSelectedClient, agentId: String = activeAgentId(client)): MobileWorkspace? =
        if (!client.isDemo && agentId == "antigravity") antigravityWorkspaces[client.id]
        else workspaces[client.cacheKey(null)]
    private fun putWorkspace(key: String, client: MobileClient, value: MobileWorkspace) {
        if (key.startsWith("antigravity:") || value.scope?.agentId == "antigravity") {
            antigravityWorkspaces[client.id] = value
            persistAntigravityState()
        } else {
            workspaces[key] = value
        }
    }
    val hasClient get() = demo && rawSelectedClient.isDemo || realClients.any { it.id == rawSelectedClient.id }
    private val selectedThreads = mutableStateMapOf<String, String>()
    var selectedThread: String
        get() = selectedThreads[clientKey] ?: if (selectedClient.isDemo) "demo-chat" else ""
        set(value) { updateReadingSelection(value); persistMetadata() }
    private fun updateReadingSelection(thread: String) { selectedThreads[clientKey]=thread; synchronizeReadingPresentation() }
    var language by mutableStateOf("system")
        private set
    var appearance by mutableStateOf("system")
    var search by mutableStateOf("")
    private var errorRevision=0L
    private var errorMessage by mutableStateOf<String?>(null)
    var errorTitle by mutableStateOf(FailureCopy.defaultTitle)
        private set
    private var readErrorActive=false
    private var readErrorKind by mutableStateOf<com.agenthub.core.MobileConnectionFailureKind?>(null)
    private var localErrorProductKey by mutableStateOf<String?>(null)
    val errorProductKey get()=localErrorProductKey ?: readErrorKind?.let(FailureCopy::message)
    var error: String?
        get()=errorMessage
        set(value) { localErrorProductKey=null;errorRevision++;errorMessage=value;errorTitle=FailureCopy.defaultTitle;readErrorActive=false;readErrorKind=null }
    private fun readError(failure: Exception,prefix: String="",userInitiated: Boolean=false,fallback: String="读取失败") {
        if(error==null || readErrorActive || userInitiated) {
            val display=NativeOperationFailure.describe(failure,fallback)
            error=(if(display.kind==null) prefix else "")+display.message;errorTitle=display.title;readErrorKind=display.kind;readErrorActive=true
        }
    }
    private fun clearReadError(userInitiated: Boolean) { if(userInitiated || readErrorActive) error=null }
    var localRecoveryRequired by mutableStateOf(false)
        private set
    internal var localRecoveryAllowsAttachmentStaging by mutableStateOf(false)
        private set
    internal val canReceiveOriginalAttachmentResults get()=!migrationPaused&&((!restoring&&!localRecoveryRequired)||localRecoveryAllowsAttachmentStaging)
    // Main owns mutation gating; the IO activation lease reads only these volatile scalars.
    private val migrationNotificationOwners=mutableStateListOf<NativeChatNotificationCoordinator>()
    private var migrationNotificationCleanup: Job?=null
    internal var migrationController: NativeMigrationController?=null
    internal var migrationPaused by mutableStateOf(false);private set
    @Volatile private var migrationQuiescent=false
    @Volatile private var migrationEpoch=0L
    private var migrationOperation: String?=null
    internal val migrationStorage get()=requireNotNull(storage)
    internal val migrationReady get()=storage!=null && localReady && !migrationPaused && computerFiles?.busy!=true &&
        !connectionBusy && !projectBusy && !importing && !attachmentRecoveryBusy &&
        externalInbox?.migrationIdle!=false &&
        recentPhotos?.migrationIdle!=false && photoAuthorization?.migrationIdle!=false &&
        documentPicker?.pending==null && photoPicker?.pending==null && cameraCapture?.pending==null && migrationNotificationOwners.isEmpty() && !migrationEasyWork.stopping && !NativeChatNotificationColdStart.bound(this) && discovery?.migrationStopPending!=true
    internal val migrationCanImport get()=migrationReady&&realClients.isEmpty()
    internal fun invalidateMigrationLease(){readingRecoveryEpoch.incrementAndGet();storage?.invalidateMigrationSession(this);migrationGenerationLease=null;migrationQuiescent=false;migrationEpoch++}
    internal fun ownsMigrationLease(lease: NativeMigrationOwnerLease)=migrationPaused&&migrationOperation==lease.operationId&&storage===lease.storage
    private var migrationLocalPhotoOwners: NativeMigrationPhotoOwners?=null
    private var migrationLocalPhotoWriters: List<NativeInboxOwnership.LocalPhotoLease> = emptyList()
    private var migrationRawPreparing=false
    private var migrationRawOwner: NativeVoiceRawGate.Frozen?=null
    private var migrationInboxOwner: NativeInboxOwnership.Lease?=null
    private var migrationInboxOperation: String?=null
    private var migrationSelectionOwners: NativeMigrationSelectionOwners?=null
    private var migrationSelectionWriters: List<NativeInboxOwnership.SelectionLease> = emptyList()
    private var pendingSelectionResume: Pair<NativeMigrationSelectionOwners,String>?=null
    private var migrationAdmissionEpoch: Long?=null
    internal val migrationIngressPaused get()=migrationPaused||migrationRawPreparing||migrationRawOwner!=null
    internal suspend fun freezeVoiceForMigration(operationId: String): NativeVoiceRawGate.Frozen {
        check(android.os.Looper.myLooper()==android.os.Looper.getMainLooper());check(migrationReady)
        check(!migrationRawPreparing&&migrationRawOwner==null)
        voice?.requireMigrationRawIdle();questionVoice?.requireMigrationRawIdle()
        migrationRawPreparing=true
        val admissionEpoch=migrationEpoch
        var acquired: NativeVoiceRawGate.Frozen?=null
        var inbox: NativeInboxOwnership.Lease?=null;var inboxSealed=false
        val originalInbox=externalInbox
        val selections=NativeMigrationSelectionOwners(documentPicker,photoPicker,cameraCapture)
        var selectionsSealed=false;val selectionHeld=mutableListOf<NativeInboxOwnership.SelectionLease>()
        val localPhotos=NativeMigrationPhotoOwners(this,recentPhotos,photoAuthorization)
        var localPhotosSealed=false;val localPhotoHeld=mutableListOf<NativeInboxOwnership.LocalPhotoLease>()
        try {
            originalInbox?.sealMigrationInputs(operationId);inboxSealed=originalInbox!=null
            selections.seal(operationId);selectionsSealed=true
            localPhotos.seal(operationId);localPhotosSealed=true
            // Assign before returning across dispatchers so prompt cancellation cannot lose a lock.
            withContext(NonCancellable+Dispatchers.IO){acquired=NativeVoiceRawOwnership.freeze(requireNotNull(storage),operationId)}
            inbox=originalInbox?.freezeForMigration(requireNotNull(storage),operationId)
            for(owner in selections.recoveries)selectionHeld+=owner.freezeForMigration(requireNotNull(storage),operationId)
            for(kind in localPhotos.kinds)withContext(NonCancellable+Dispatchers.IO){localPhotoHeld+=NativeInboxOwnership.LocalPhotoLease.acquire(requireNotNull(storage),operationId,localPhotos,kind)}
            currentCoroutineContext().ensureActive();check(migrationReady&&migrationEpoch==admissionEpoch)
            voice?.requireMigrationRawIdle();questionVoice?.requireMigrationRawIdle()
            migrationInboxOwner=inbox;migrationInboxOperation=operationId;migrationAdmissionEpoch=admissionEpoch
            migrationSelectionOwners=selections;migrationSelectionWriters=selectionHeld.toList()
            migrationLocalPhotoOwners=localPhotos;migrationLocalPhotoWriters=localPhotoHeld.toList()
            return requireNotNull(acquired).also {migrationRawOwner=it}
        }catch(failure: Throwable){
            withContext(NonCancellable+Dispatchers.IO){
                try {NativeInboxOwnership.closeLocalPhotos(localPhotoHeld)}finally{try {NativeInboxOwnership.closeSelections(selectionHeld)}finally{try{inbox?.close()}finally{acquired?.close()}}}
            }
            withContext(NonCancellable+Dispatchers.Main.immediate) {
                if(localPhotosSealed)try{localPhotos.resume(operationId)}catch(cleanup: Throwable){failure.addSuppressed(cleanup)}
                if(selectionsSealed)try{selections.resume(operationId)}catch(cleanup: Throwable){failure.addSuppressed(cleanup)}
                if(inboxSealed)try{originalInbox!!.resumeMigrationInputs(operationId)}catch(cleanup: Throwable){failure.addSuppressed(cleanup)}
            }
            throw failure
        }
        finally {migrationRawPreparing=false}
    }
    internal suspend fun releaseVoiceForMigration(raw: NativeVoiceRawGate.Frozen) {
        if(migrationRawOwner===raw)migrationGenerationLease=null
        val held=if(migrationRawOwner===raw)migrationInboxOwner else null
        withContext(NonCancellable+Dispatchers.IO){
            try{if(migrationRawOwner===raw)NativeInboxOwnership.closeLocalPhotos(migrationLocalPhotoWriters)}finally{try{if(migrationRawOwner===raw)NativeInboxOwnership.closeSelections(migrationSelectionWriters)}finally{try{held?.close()}finally{raw.close()}}}
        }
        if(migrationRawOwner===raw){
            withContext(NonCancellable+Dispatchers.Main.immediate){migrationInboxOperation?.let {operation->migrationLocalPhotoOwners?.resume(operation);migrationSelectionOwners?.resume(operation);held?.owner?.resumeMigrationInputs(operation)}}
            migrationLocalPhotoOwners=null;migrationLocalPhotoWriters=emptyList()
            migrationSelectionOwners=null;migrationSelectionWriters=emptyList()
            migrationRawOwner=null;migrationInboxOwner=null;migrationInboxOperation=null;migrationAdmissionEpoch=null
        }
    }
    @Volatile private var migrationStorageRetired=false
    internal fun requireCompletedMigrationTransfer(lease: NativeMigrationOwnerLease) {
        check(migrationStorageRetired&&lease.storage===storage&&migrationOperation==lease.operationId&&lease.restoredStorage!=null)
    }
    internal val migrationAuthorityEpoch get()=migrationEpoch
    internal fun requireMigrationStorage(actual: NativeSessionStorage) {check(storage===actual&&!migrationStorageRetired)}
    init {storage?.bindMigrationSession(this)}
    private var migrationReadingRestoreOwner: NativeMigrationOwnerLease?=null
    internal fun completeMigrationStorageRestore(lease: NativeMigrationOwnerLease) {
        check(android.os.Looper.myLooper()==android.os.Looper.getMainLooper())
        check(!restoring&&!localRecoveryRequired&&restoreJob?.isCompleted==true)
        val pending=migrationReadingRestoreOwner
        if(pending!=null)check(pending===lease)
        migrationStorage.completeMigrationRestore(this,lease)
        if(pending!=null) {
            migrationReadingRestoreOwner=null
            resumeRestoredRuntime()
        }
    }
    @Volatile private var migrationGenerationLease: NativeMigrationOwnerLease?=null
    internal fun requireMigrationGenerationOwner(lease: NativeMigrationOwnerLease) {
        check(migrationGenerationLease===lease&&ownsMigrationLease(lease)){"Actual Session migration lease required"}
    }
    internal suspend fun quiesceForMigration(operationId: String,preparedRaw: NativeVoiceRawGate.Frozen?=null): NativeMigrationOwnerLease {
        check(android.os.Looper.myLooper()==android.os.Looper.getMainLooper());check(migrationReady)
        val store=requireNotNull(storage)
        val raw=preparedRaw?:freezeVoiceForMigration(operationId)
        try {withContext(Dispatchers.IO){NativeVoiceRawOwnership.requireFrozen(store,operationId,raw)}}catch(error: Throwable){if(preparedRaw==null)releaseVoiceForMigration(raw);throw error}
        var handedOff=false
        try {
        // Resolve an in-flight preference write before pausing its model. Never force a retry.
        bindStoredVoicePreferencesIfReady()
        withTimeout(30_000){voiceSettings.resumePreferences()?.join()}
        check(voiceSettings.persisted) {"Voice preference save is unfinished"}
        check(migrationReady&&migrationRawOwner===raw&&migrationEpoch==migrationAdmissionEpoch)
        voice?.requireMigrationRawIdle();questionVoice?.requireMigrationRawIdle()
        migrationPaused=true;migrationQuiescent=false;val epoch=++migrationEpoch
        migrationOperation=operationId
        discovery?.stop()
        migrationEasyWork.seal()
        try {
            val original=tasks.coroutineContext[Job]!!.children.toList()
            val notifications=chatNotifications
            notifications?.let {migrationNotificationOwners.add(it);it.dispose()};easyWorkConnectionAuthority(this).invalidate()
            leaveForeground()
            easyWorkDiscovery?.stop()
            withTimeout(30_000) {
                notifications?.stopAndJoinForMigration();migrationNotificationOwners.remove(notifications);chatNotifications=null
                voice?.quiesceForMigration();questionVoice?.quiesceForMigration()
                val children=(original+tasks.coroutineContext[Job]!!.children.toList()).distinct()
                children.forEach {it.cancel()};children.forEach {it.join()}
                check(tasks.coroutineContext[Job]!!.children.none {it.isActive})
                easyWorkSessions?.closeAll()
                migrationEasyWork.stopAndJoin()
                discovery?.stopAndJoinForMigration()
                migrationIo.awaitIdle()
                // Snapshot after the real producers stop. This includes the latest in-memory draft.
                val metadata=metadataSnapshot()
                store.enqueue("metadata",metadata) {storageFailure()}
                store.awaitQueuedWrites()
            }
            check(migrationPaused&&migrationOperation==operationId&&migrationEpoch==epoch)
            migrationQuiescent=true
            val lease=NativeMigrationOwnerLease(store,operationId,raw,migrationInboxOwner,migrationSelectionWriters,migrationLocalPhotoWriters) {migrationQuiescent&&migrationEpoch==epoch}
            if(store.needsMigrationGenerationGrant) {
                migrationGenerationLease=lease
                withContext(Dispatchers.IO){store.authorizeMigrationGeneration(this@MobileSession,lease)}
            }
            handedOff=true
            return lease
        }catch(failure: Throwable) {
            migrationQuiescent=false;migrationPaused=false;migrationOperation=null;chatNotifications=null;resumeMigrationNotificationCleanup();resumeMigrationEasyWorkCleanup()
            throw failure // Main resumes this same model, preserving any unsaved draft.
        }
        }finally {if(!handedOff)releaseVoiceForMigration(raw)}
    }
    internal fun takeInboxForMigration(lease: NativeMigrationOwnerLease,key: String): NativeExternalAttachments? {
        check(ownsMigrationLease(lease));val held=lease.inboxWriters?:return null
        val original=externalInbox?:return null;check(held.owner===original)
        if(held.childKey!=key)return null
        original.requireMigrationSealed(lease.operationId);externalInbox=null;return original
    }
    internal fun adoptInboxForMigration(original: NativeExternalAttachments?,operation: String) {
        if(original!=null){check(externalInbox==null);original.rebindAfterMigration(operation){foreground};externalInbox=original}
    }
    internal suspend fun awaitSelectionReturnsForMigration(operation: String){migrationSelectionOwners?.awaitReturns(operation)}
    internal fun takeSelectionsForMigration(lease: NativeMigrationOwnerLease,keys: Map<NativeMigrationSelectionJournal.Kind,List<String>>): NativeMigrationSelectionOwners? {
        check(ownsMigrationLease(lease));val owners=migrationSelectionOwners?:return null
        check(lease.selectionWriters.map {it.owner}==owners.recoveries)
        if(lease.selectionWriters.any {keys[it.kind]!=it.keys}){owners.requireRetirable(lease.operationId);return null}
        documentPicker=null;photoPicker=null;cameraCapture=null;migrationSelectionOwners=null
        return owners
    }
    internal fun adoptSelectionsForMigration(owners: NativeMigrationSelectionOwners?,operation: String) {
        if(owners==null)return
        check(documentPicker==null&&photoPicker==null&&cameraCapture==null)
        documentPicker=owners.document;photoPicker=owners.photo;cameraCapture=owners.camera;owners.rebind(this,operation)
        pendingSelectionResume=owners to operation
    }
    internal suspend fun resumeSelectionsAfterMigration(){pendingSelectionResume?.let {(owners,operation)->owners.resume(operation);pendingSelectionResume=null}}
    private var migrationEasyWorkCleanup: Job?=null
    private fun resumeMigrationEasyWorkCleanup() {
        if(migrationEasyWorkCleanup?.isActive==true)return
        migrationEasyWorkCleanup=tasks.launch {
            // A cancelled wait does not release retiring owners or make the next migration ready.
            runCatching {
                easyWorkSessions?.closeAll();migrationEasyWork.stopAndJoin();migrationIo.awaitIdle()
                migrationEasyWork.reopen()
            }
        }
    }
    private fun resumeMigrationNotificationCleanup() {
        if(migrationNotificationCleanup?.isActive==true)return
        migrationNotificationCleanup=tasks.launch {
            for(owner in migrationNotificationOwners.toList()){owner.stopAndJoinForMigration();migrationNotificationOwners.remove(owner)}
        }
    }
    private suspend fun restoreMigrationModel() {
        check(restoreJob==null&&!migrationPaused)
        foreground=false
        val generation=withContext(Dispatchers.IO){migrationStorage.beginRestore()}
        restoreUsingGeneration(generation)
        awaitRestoredModel()
    }
    internal suspend fun restoreForMigration() {
        restoreMigrationModel()
        awaitMigrationRestore()
    }
    /** A strict new owner remains BOUND while decoding. Reconciliation can write
     * only after the exact lease completes the storage handoff to ACTIVE. */
    internal suspend fun restoreBoundMigration(lease: NativeMigrationOwnerLease) {
        check(android.os.Looper.myLooper()==android.os.Looper.getMainLooper())
        check(migrationReadingRestoreOwner==null)
        migrationStorage.requireBoundMigrationSession(this,lease)
        migrationReadingRestoreOwner=lease
        restoreMigrationModel()
        // Validate the imported ledger without publishing an unread count or writing
        // scopes. ACTIVE reconciliation supplies the first authoritative projection.
        withContext(Dispatchers.IO){requireNotNull(phoneReading.ledger).snapshot()}
    }
    private suspend fun awaitRestoredModel() {
        restoreJob?.join();check(!restoring&&!localRecoveryRequired)
    }
    internal suspend fun awaitMigrationRestore() {
        awaitRestoredModel()
        check(migrationReadingRestoreOwner==null) { "Reading reconciliation awaits the original migration handoff" }
        phoneReading.awaitReconciliation()
    }
    internal suspend fun abandonMigrationRestore(){
        migrationStorageRetired=true;storage?.retireMigrationSession(this)
        migrationEasyWork.seal();easyWorkDiscovery?.stop();easyWorkSessions?.closeAll()
        discovery?.stop()
        migrationIo.close();tasks.coroutineContext[Job]!!.cancelAndJoin()
        discovery?.stopAndJoinForMigration()
        migrationEasyWork.stopAndJoin();migrationIo.awaitIdle()
    }
    internal fun retireForMigration(operationId: String) {
        check(migrationPaused&&migrationOperation==operationId)
        migrationStorageRetired=true;storage?.retireMigrationSession(this)
        migrationGenerationLease=null
        migrationSelectionOwners?.requireRetirable(operationId)
        migrationLocalPhotoOwners?.let {owners->owners.kinds.forEach {owners.requireSealed(it,operationId)}}
        migrationLocalPhotoOwners?.retire(operationId);migrationLocalPhotoOwners=null;recentPhotos=null;photoAuthorization=null
        migrationQuiescent=false;migrationEpoch++;migrationSelectionOwners?.retire(operationId);migrationSelectionOwners=null
        check(discovery?.migrationStopped!=false)
        externalInbox?.retireForMigration();migrationIo.close();tasks.cancel();storage?.retireWriter()
    }
    private val localReady get()=!restoring&&!localRecoveryRequired&&!migrationPaused&&migrationReadingRestoreOwner==null
    private var restoreJob: Job?=null
    var restoring by mutableStateOf(storage != null)
        private set
    private val drafts = mutableStateMapOf<String, String>()
    private val histories = mutableStateMapOf<String, List<MobileMessage>>()
    private val historyPages = mutableStateMapOf<String, MobileHistory>()
    private val pagedSelections = mutableMapOf<String, Long>()
    private val historyPaging = mutableMapOf<String, NativeHistoryPagingCheckpoint>()
    private val historyViewports = mutableMapOf<String, NativeHistoryViewportBookmark>()
    private val durableHistoryViewports = mutableMapOf<String, NativeHistoryViewportBookmark>()
    private val restoredPagingKeys = mutableMapOf<String, Pair<Long, Long>>()
    private val historyCacheReads = mutableMapOf<String, Pair<Any, Job>>()
    private val readingRecovery=storage?.takeIf {it.canUseReadingRecovery}?.let(::NativeReadingRecovery)
    private val readingRecoveryEpoch=AtomicLong()
    private class ReadingCheckpointVersion { val content=AtomicLong();val durable=AtomicLong(-1);val requested=AtomicLong(-1) }
    private val readingCheckpointVersions=mutableMapOf<String,ReadingCheckpointVersion>()
    private val protectedReadingKeys=mutableSetOf<String>()
    private fun checkpointReading(key: String,stableBody: Boolean=false) {
        val cache=readingRecovery?.takeIf {it.enabled} ?: return
        if(!localReady)return
        val client=realClients.firstOrNull {host -> historyPages[key]?.let {it.hostId==host.id&&host.cacheKey(it.threadId)==key}==true} ?: return
        if(client.readerId.isNullOrEmpty()||client.isDemo||client.migrationEasyWork!=null)return
        val page=historyPages[key] ?: return
        val viewport=historyViewports[key]
        if(key !in protectedReadingKeys&&viewport?.followsLatest!=false)return
        protectedReadingKeys.add(key)
        val messages=histories[key]?.toList() ?: return
        val version=readingCheckpointVersions.getOrPut(key){ReadingCheckpointVersion()}
        val content=version.content.get();val epoch=readingRecoveryEpoch.get()
        if(stableBody)version.requested.set(content)
        val paging=historyPaging[key] ?: NativeHistoryPagingCheckpoint(page.nextCursor,page.windowed,page.historyRevision)
        storage?.enqueueSnapshot("reading-recovery:$key",{
            val current={readingRecoveryEpoch.get()==epoch&&version.content.get()==content}
            val before=cache.bodyWrites
            if(cache.checkpoint(client,page.threadId,messages,paging,viewport,version.requested.get()>version.durable.get(),current)) {
                if(cache.bodyWrites!=before)version.durable.set(content)
                if(viewport!=null)tasks.launch {if(current()&&historyViewports[key]==viewport)durableHistoryViewports[key]=viewport}
            }
        }) {storageFailure()}
    }
    internal fun historyViewport(key: String)=historyViewports[key]
    internal fun rememberHistoryViewport(key: String,value: NativeHistoryViewportBookmark,settled: Boolean) {
        if(histories[key]?.isNotEmpty()!=true || value.offset !in -100_000..100_000)return
        if(value.followsLatest && historyViewports[key]?.followsLatest==true)return
        val firstNonFollow=!value.followsLatest&&historyViewports[key]?.followsLatest!=false
        historyViewports[key]=value
        if(settled && durableHistoryViewports[key]!=value) {
            persistMetadata();checkpointReading(key,firstNonFollow)
        }
    }
    private fun restoreHistoryPaging(key: String,page: MobileHistory,selection: Long) {
        val cached=historyPaging[key] ?: return
        val generation=selection to (revisions[selectedClient.id] ?: 0)
        if(restoredPagingKeys.put(key,generation)==generation)return
        val ids=page.messages.map { it.id }.toSet()
        if(com.agenthub.core.HistoryCacheRecovery.canKeepPrefix(cached.windowed,page.windowed,cached.revision ?: -1L,page.historyRevision ?: -1L,
                histories[key].orEmpty().any { it.id in ids })) {
            pagedSelections[key]=selection
            historyPages[key]=historyPages[key]?.copy(nextCursor=cached.nextCursor,historyRevision=cached.revision) ?: return
            loadedHistorySelections[key]=selection to (revisions[selectedClient.id] ?: 0)
        } else {
            historyPaging.remove(key);historyViewports.remove(key);protectedReadingKeys.remove(key)
            readingRecoveryEpoch.incrementAndGet()
            readingRecovery?.takeIf {it.enabled}?.let {cache ->storage?.enqueueSnapshot("reading-recovery:$key",{cache.discard(key)}) {storageFailure()}}
        }
    }
    // Network reads only, never restored from disk. Selection + connection revision
    // bound the V9 no-revision compatibility path to this actual reading generation.
    private val loadedHistorySelections = mutableMapOf<String, Pair<Long, Long>>()
    private val runs = mutableStateMapOf<String, String>()
    private val workspaces = mutableStateMapOf<String, MobileWorkspace>()
    private class WorkspaceReadOwner(val navigation: Long,val connectionRevision: Long,val managementRevision: Long,
        val request: Long,val applied: Long)
    private class WorkspaceDemand(val minimumRequest: Long,val completion: CompletableDeferred<Unit>)
    private class ManualWorkspaceLane(val navigation: Long,val connection: Long) {
        val pending=mutableListOf<WorkspaceDemand>();val carried=mutableListOf<WorkspaceDemand>()
        var active: List<WorkspaceDemand> = emptyList();var job: Job?=null
    }
    private sealed class WorkspaceReadResult {
        data object Published: WorkspaceReadResult()
        data object Obsolete: WorkspaceReadResult()
        class Failed(val cause: Exception): WorkspaceReadResult()
    }
    private class WorkspaceReadObsolete: CancellationException("Workspace directory superseded")
    private val workspaceRequests=mutableMapOf<String,Long>()
    private val workspaceApplied=mutableMapOf<String,Long>()
    private val manualWorkspaceLanes=mutableStateMapOf<String,ManualWorkspaceLane>()
    private val workspaceManagementRevisions=mutableStateMapOf<String,Long>()
    private val loadingTargets = mutableStateMapOf<String,WorkspaceReadOwner>()
    private class HistoryReadOwner(val selection: Long,val connectionRevision: Long,val more: Boolean)
    private val historyTargets = mutableStateMapOf<String,HistoryReadOwner>()
    private val expandedProjects = mutableStateMapOf<String, Set<String>>()
    private val sidebarStates = mutableStateMapOf<String, SidebarDisplayState>()
    private val revisions = mutableMapOf<String, Long>()
    private var selectionRevision = 0L
        set(value) {if(field!=value)easyWorkConnectionAuthority(this).invalidate();field=value}
    private var clientNavigationRevision = 0L
    private var historyJob: Job? = null
    private var workspaceJob: Job? = null
    private var foregroundJob: Job? = null
    private var earlierReadLifecycle=0L
    fun enterForeground() {
        if(migrationPaused || foreground && foregroundJob?.isActive==true)return
        invalidatePanelNoticeContext();chatNotifications?.navigationWillChange()
        tasks.launch { easyWorkLogin?.foreground() }
        foreground=true;chatNotifications?.reconcile();if(localReady)voiceSettings.resumePreferences();phoneReading.lifecycle.foreground(true); freshWorkspaces.clear(); freshHistories.clear()
        foregroundCheckTimedOut=false
        if(localReady) {
            if(selectedClient.connectionPhase!=ConnectionPhase.FAILED) { refresh(); loadHistory(); startEvents() }
            loadOperations()
        }
        foregroundBudget?.cancel()
        val recoveryNavigation=clientNavigationRevision
        foregroundBudget=tasks.launch {
            delay(8_000)
            if(foreground && clientNavigationRevision==recoveryNavigation && !connectionReady())foregroundCheckTimedOut=true
        }
        foregroundJob?.cancel()
        foregroundJob=tasks.launch {
            var retryDelay=1_000L
            var lastDirectoryRead=android.os.SystemClock.elapsedRealtime()
            while(isActive) {
                delay(if(connectionReady() && workspaceReady(selectedClient))15_000L else retryDelay)
                if(hasClient && selectedClient.connectionPhase!=ConnectionPhase.FAILED && !loading)refresh()
                if(hasClient && !connectionReady() && !historyLoading)loadHistory()
                val now=android.os.SystemClock.elapsedRealtime()
                if(now-lastDirectoryRead>=15_000) { refreshPhoneReadingDirectory();lastDirectoryRead=now }
                retryDelay=minOf(retryDelay*2,15_000L)
            }
        }
    }
    internal fun observeNetworkReadPath(signature: String,baseline: Boolean=false) {
        require(signature.isNotEmpty()&&signature.length<=512)
        val previous=networkReadPath;networkReadPath=signature
        if(!baseline&&previous!=null&&previous!=signature)recoverNetworkReads()
    }
    internal fun recoverNetworkReads() {
        uploadJobs?.networkRecovered()
        if(selectedClient.migrationEasyWork!=null)return
        if(!foreground||!hasClient||selectedClient.isDemo||incomingEasyWorkLink!=null||networkRecoveryJob?.isActive==true)return
        val client=selectedClient;val key=clientKey;val navigation=clientNavigationRevision;val revision=revisions[client.id] ?: 0
        networkRecoveryJob=tasks.launch {
            // Coalesce one platform path-update burst. Never cancel the parent
            // scope or a command/POST; original intent and operation ID survive.
            delay(200)
            if(!foreground||incomingEasyWorkLink!=null||clientKey!=key||clientNavigationRevision!=navigation||(revisions[client.id] ?: 0)!=revision)return@launch
            foregroundReadiness.invalidate();freshWorkspaces.clear();freshHistories.clear()
            workspaceJob?.cancel();loadingTargets.remove(key)
            historyJob?.cancel();historyTargets.remove(targetKey)
            eventReadOwner=null;eventJob?.cancel();eventJob=null
            historyRecoveryJob?.cancel();historyRecoveryJob=null
            val progressKey=conversationProgressKey(targetKey,selectedClient)
            usefulConversationProgress.invalidateUsefulClock(progressKey)
            restartOperationReadObservers()
            refresh();if(usefulConversationProgress.lastUsefulAt(progressKey)==null)loadHistory();startEvents();loadOperations()
        }
    }
    fun leaveForeground() { if(!foreground)return;protectedReadingKeys.toList().forEach {checkpointReading(it,true)};uploadJobs?.targetInvalidated();foregroundReadiness.invalidate();foregroundBudget?.cancel();earlierReadLifecycle++;easyWorkConnectionAuthority(this).invalidate(); invalidatePanelNoticeContext();chatNotifications?.navigationWillChange(); voiceSettings.pausePreferences();voiceSettings.leave();stopPhoneReadingDirectory();phoneReading.lifecycle.foreground(false);attemptedPhoneReading=null;cachedPhoneReading=null;phoneReadingFingerprint.clear();phoneReadingAcknowledgements.values.forEach { it.cancel() };phoneReadingAcknowledgements.clear();deniedPhoneReads.clear();phoneReadingAcknowledgementOwners.clear(); recentPhotos?.setActive(false);desktopSuggestionReader.clear();suggestionReadAhead.cancel();suggestionSurfaceInteractive=false;pendingCreationWait=null;if(!migrationPaused&&!migrationRawPreparing&&migrationRawOwner==null){voice?.suspendRecording();questionVoice?.suspendRecording()};easyWorkLogin?.background();foreground=false;suspendForegroundReads();chatNotifications?.reconcile();networkRecoveryJob?.cancel();networkRecoveryJob=null;eventReadOwner=null; foregroundJob?.cancel(); foregroundJob=null; eventJob?.cancel(); eventJob=null; historyRecoveryJob?.cancel(); historyRecoveryJob=null; observingOperations.values.forEach { it.cancel() }; observingOperations.clear(); freshWorkspaces.clear(); freshHistories.clear(); persistMetadata() }
    private fun suspendForegroundReads() {
        // These jobs own GET waiters only. A submitted write and the shared
        // transport producer keep their independent owners and original IDs.
        workspaceJob?.cancel(); workspaceJob=null; loadingTargets.remove(clientKey)
        historyJob?.cancel(); historyJob=null; historyTargets.remove(targetKey)
    }
    var visibleMessageLimit by mutableStateOf(ReadingPolicy.initialMessageLimit().toInt())
        private set
    var revealedEarlier by mutableStateOf(false)
        private set
    // SwiftUI resets this presentation only when the complete target changes,
    // independently of a new network navigation or connection revision.
    private var presentationTargetKey=targetKey
    private fun synchronizeReadingPresentation() {
        val key=targetKey
        if(presentationTargetKey!=key) { releasePhoneReadingProof();presentationTargetKey=key;visibleMessageLimit=ReadingPolicy.initialMessageLimit().toInt();revealedEarlier=false }
        phoneReading.focus(selectedClient.scope?.takeIf { selectedThread.isNotEmpty() }?.let { ThreadReadingIdentity.key(it,selectedThread) });chatNotifications?.reconcile()
    }
    private val clientKey get() = workspaceKey(rawSelectedClient)
    val recentProjects: List<MobileProject> get() {
        val scope=NativeRecentProjects.scope(selectedClient) ?: return emptyList()
        val available=projects.filter { it.hostId==selectedClient.id }.associateBy { it.id }
        return NativeRecentProjects.visibleIDs(recentProjectIDs[scope].orEmpty(),available.keys).mapNotNull(available::get)
    }
    private fun rememberRecentProject(projectID: String?): Boolean {
        val scope=NativeRecentProjects.scope(selectedClient) ?: return false
        if(projectID.isNullOrEmpty() || projectID.length>NativeRecentProjects.MAX_PROJECT_ID ||
            projects.none { it.id==projectID && it.hostId==selectedClient.id }) return false
        // Reaching the existing metadata map limit must neither discard old history nor block navigation.
        if(scope !in recentProjectIDs && recentProjectIDs.size>=NativeRecentProjects.MAX_SCOPES) return false
        val next=NativeRecentProjects.record(recentProjectIDs[scope].orEmpty(),projectID)
        if(recentProjectIDs[scope]==next) return false
        recentProjectIDs[scope]=next
        return true
    }
    val sidebarDisplay get() = sidebarStates[clientKey] ?: SidebarDisplayState()
    fun toggleSidebarRecent() { sidebarStates[clientKey]=sidebarDisplay.copy(recentExpanded=!sidebarDisplay.recentExpanded); persistMetadata() }
    fun toggleSidebarProjects() { sidebarStates[clientKey]=sidebarDisplay.copy(projectsExpanded=!sidebarDisplay.projectsExpanded); persistMetadata() }
    fun toggleSidebarPinnedSection() { sidebarStates[clientKey]=sidebarDisplay.copy(pinnedSectionExpanded=!sidebarDisplay.pinnedSectionExpanded);persistMetadata() }
    fun toggleSidebarRecentSection() { sidebarStates[clientKey]=sidebarDisplay.copy(recentSectionExpanded=!sidebarDisplay.recentSectionExpanded);persistMetadata() }
    fun toggleSidebarList(project: String) { val lists=sidebarDisplay.expandedLists; sidebarStates[clientKey]=sidebarDisplay.copy(expandedLists=if(project in lists) lists-project else lists+project); persistMetadata() }
    val targetKey: String get() = selectedClient.cacheKey(selectedThread.takeIf { it.isNotEmpty() }, if(selectedThread.isEmpty()) newProjects[clientKey] else null)
    private var locatedChatSearch by mutableStateOf<MobileChatSearchSelection?>(null)
    private var pendingChatSearch by mutableStateOf<MobileChatSearchSelection?>(null)
    val chatSearchJump get()=locatedChatSearch?.takeIf { chatSearchCurrent(it.context) }
    val pendingChatSearchToken get()=pendingChatSearch?.token
    val canSearchHistory get()=hasClient&&selectedThread.isNotEmpty()&&!selectedThread.startsWith("draft-")
    fun captureChatSearch(): MobileChatSearchContext? = if(!canSearchHistory)null else
        MobileChatSearchContext(targetKey,selectedClient,selectedThread,selectionRevision,revisions[selectedClient.id] ?: 0)
    fun chatSearchCurrent(context: MobileChatSearchContext): Boolean = targetKey==context.key&&selectionRevision==context.selection&&
        (revisions[context.client.id] ?: 0)==context.revision&&selectedClient.endpoint==context.client.endpoint&&
        (selectedClient.scope==null&&context.client.scope==null||sameScope(selectedClient.scope,context.client.scope))
    suspend fun completeChatSearchHistory(context: MobileChatSearchContext): List<MobileMessage> {
        if(!chatSearchCurrent(context))throw CancellationException()
        if(context.client.isDemo)return messages
        var cursor: String?=null
        var seen=emptyList<String>()
        var collected=emptyList<MobileMessage>()
        do {
            currentCoroutineContext().ensureActive()
            val page=reads.searchHistory(context.client,context.threadId,cursor)
            if(!chatSearchCurrent(context))throw CancellationException()
            require(page.hostId==context.client.id&&page.threadId==context.threadId&&
                (!context.client.requiresReadTarget||page.scope!=null)&&
                (context.client.scope==null||page.scope==null||sameScope(context.client.scope,page.scope))) { "电脑或对话身份不匹配" }
            val order=ChatSearchRules.page(collected.map { it.id },page.messages.map { it.id },page.nextCursor,seen)
            require(order.valid) { "电脑返回的历史分页无效" }
            val values=(page.messages+collected).distinctBy { it.id }.associateBy { it.id }
            collected=order.messageIds.map(values::getValue);seen=order.seenCursors;cursor=page.nextCursor
        } while(cursor!=null)
        return collected
    }
    fun prepareChatSearchSelection(context: MobileChatSearchContext,message: MobileMessage,query: String,
        history: List<MobileMessage>,complete: Boolean) {
        if(chatSearchCurrent(context)&&history.any { it.id==message.id }&&ChatSearchRules.query(query).isNotEmpty())
            pendingChatSearch=MobileChatSearchSelection(context,message,ChatSearchRules.query(query),history.toList(),complete)
    }
    /** Apply after native sheet dismissal. Search data never adopts execution/runtime state. */
    fun applyPendingChatSearch() {
        val selection=pendingChatSearch ?: return
        pendingChatSearch=null
        if(!chatSearchCurrent(selection.context))return
        val context=selection.context;val ids=selection.history.map { it.id }.toSet()
        val merged=selection.history+messages.filter { it.id !in ids }
        histories[context.key]=merged
        val page=historyPages[context.key] ?: run {
            val wire=JSONObject().put("hostId",context.client.id).put("threadId",context.threadId).put("messages",JSONArray())
            context.client.scope?.let { wire.put("readTarget",CodexCommandCodec.target(it)) }
            MobileHistory(context.client.id,context.threadId,emptyList(),null,context.client.scope,"unknown",null,wire.toString())
        }
        val stored=if(selection.complete)page.copy(nextCursor=null,wire=JSONObject(page.wire).put("nextCursor",JSONObject.NULL).toString()) else page
        invalidatePanelNoticeForHistory(context.key,stored);historyPages[context.key]=stored
        persistHistory(context.key,context.client,context.threadId,stored,merged)
        pagedSelections[context.key]=context.selection
        loadedHistorySelections[context.key]=context.selection to context.revision
        val index=merged.indexOfFirst { it.id==selection.message.id }
        if(index>=0)visibleMessageLimit=maxOf(visibleMessageLimit,merged.size-index)
        revealedEarlier=true;locatedChatSearch=selection
    }
    data class WorkspaceArchiveContext(val client: MobileClient,val key: String,val navigation: Long,val revision: Long)
    private val workspaceArchiveBusy=mutableStateMapOf<String,String>()
    val archiveBatchRecords get()=operationRecords.filter { it.kind=="workspace-archive" }.reversed()
    val archiveBatchBusy get()=workspaceArchiveBusy.containsKey(clientKey)
    val supportsBatchArchive get()=!selectedClient.isDemo&&"threads:archive:unloaded" in workspace?.capabilities.orEmpty()
    val workspaceArchivePendingIds get()=workspaceArchivePending()
    private fun workspaceArchivePending(excluding: String? = null)=archiveBatchRecords.filter { it.id!=excluding }.flatMap { record ->
        val request=WorkspaceArchiveCodec.request(JSONObject(record.intent))
        if(record.result==null) { if(record.phase in listOf("ready","submitting","uncertain","outcome-unknown"))request.ids else emptyList() }
        else WorkspaceArchiveCodec.receipt(JSONObject(record.result)).items.filter { com.agenthub.core.WorkspaceArchiveRules.pending(it.state) }.map { it.id }
    }.toSet()
    fun captureWorkspaceArchive()=WorkspaceArchiveContext(selectedClient,clientKey,clientNavigationRevision,revisions[selectedClient.id] ?: 0)
    private fun archiveContextCurrent(context: WorkspaceArchiveContext)=foreground&&clientKey==context.key&&clientNavigationRevision==context.navigation&&
        (revisions[selectedClient.id] ?: 0)==context.revision&&selectedClient.endpoint==context.client.endpoint&&sameScope(selectedClient.scope,context.client.scope)
    fun canBatchArchive(thread: MobileThread)=localReady&&WorkspaceArchiveRules.eligible(
        thread.hostId==selectedClient.id&&threads.any { it.id==thread.id&&it.hostId==thread.hostId },thread.archived==true,
        chatActionBusy.containsKey(selectedClient.cacheKey(thread.id)),pendingChatActions(thread.id).isNotEmpty(),thread.id in workspaceArchivePendingIds)
    fun archiveWorkspace(context: WorkspaceArchiveContext,ids: List<String>): Job? {
        val flow=execution ?: return null
        if(!archiveContextCurrent(context)||!selectedClient.online||!supportsBatchArchive||archiveBatchBusy||ids.isEmpty()||ids.size>100||ids.distinct().size!=ids.size||
            ids.any { id->threads.none { it.id==id&&canBatchArchive(it) } })return null
        val client=context.client;val request=WorkspaceArchiveRequest(client.id,client.scope ?: return null,UUID.randomUUID().toString(),ids.toList())
        val labels=threads.filter { it.id in ids }.associate { it.id to it.title };workspaceArchiveBusy[context.key]=request.operationId
        return tasks.launch {
            try {
                val result=NativeWorkspaceArchiveFlow(flow.journal,commands).submit(client,request,labels) {
                    archiveContextCurrent(context)&&selectedClient.online&&supportsBatchArchive&&ids.all { id->threads.any { it.id==id&&it.archived!=true } }&&
                        ids.none { it in workspaceArchivePending(request.operationId)||pendingChatActions(it).isNotEmpty()||chatActionBusy.containsKey(selectedClient.cacheKey(it)) }
                }
                acceptWorkspaceArchive(client,result.record)
            } catch(cancel: CancellationException) { throw cancel }
            catch(failure: Exception) { if(archiveContextCurrent(context))error=failure.message ?: "批量归档结果待核对" }
            finally { if(workspaceArchiveBusy[context.key]==request.operationId)workspaceArchiveBusy.remove(context.key);loadOperations() }
        }
    }
    fun queryWorkspaceArchive(record: SavedOperation): Job? {
        val flow=execution ?: return null;val context=captureWorkspaceArchive();val client=context.client
        if(record.kind!="workspace-archive"||archiveBatchBusy||archiveBatchRecords.none { it.id==record.id&&it.target==record.target })return null
        workspaceArchiveBusy[context.key]=record.id
        return tasks.launch {
            try { acceptWorkspaceArchive(client,NativeWorkspaceArchiveFlow(flow.journal,commands).query(client,record).record) }
            catch(cancel: CancellationException) { throw cancel }
            catch(failure: Exception) { if(archiveContextCurrent(context))error=failure.message ?: "批量归档结果仍未确认" }
            finally { if(workspaceArchiveBusy[context.key]==record.id)workspaceArchiveBusy.remove(context.key);loadOperations() }
        }
    }
    private fun invalidatePreActionDirectory(key: String) {
        workspaceManagementRevisions[key]=(workspaceManagementRevisions[key] ?: 0)+1
        // A manual read started before confirmation cannot publish any more. Retire
        // its lane so it cannot block a fresh post-action read while the old GET drains.
        manualWorkspaceLanes.remove(key)?.job?.cancel()
    }
    private suspend fun acceptWorkspaceArchive(client: MobileClient,record: SavedOperation) {
        val flow=execution ?: return;operations[record.target]=flow.journal.records(record.target)
        if(selectedClient.id!=client.id||selectedClient.endpoint!=client.endpoint||!sameScope(selectedClient.scope,client.scope))return
        val receipt=record.result?.let { WorkspaceArchiveCodec.receipt(JSONObject(it)) }
        val completed=receipt?.items.orEmpty().filter { it.state=="completed" }.map { it.id }.toSet()
        if(completed.isNotEmpty()) {
            invalidatePreActionDirectory(clientKey)
            workspaces[clientKey]?.let { prior ->
                val changed=prior.copy(threads=prior.threads.map { if(it.id in completed)it.copy(archived=true)else it },pinnedThreadIds=prior.pinnedThreadIds?.filterNot { it in completed })
                workspaces[clientKey]=changed.copy(wire=encodeWorkspace(changed).toString())
            }
            if(selectedThread in completed) { selectionRevision++;selectedThread="";eventReadOwner=null;eventJob?.cancel();eventJob=null }
            persistMetadata();refresh()
        }
    }
    private val antigravityArchiveDirectory = AntigravityArchiveDirectory()
    private val chatActionBusy=mutableStateMapOf<String,String>()
    val supportsChatManagement get()=!selectedClient.isDemo&&"threads:manage" in workspace?.capabilities.orEmpty()
    val supportsDevPreview get()=!selectedClient.isDemo&&"preview:http:v1" in workspace?.capabilities.orEmpty()&&
        selectedClient.scope?.agentId in setOf("codex","easywork")
    internal fun captureDevServiceSource(initialUrl: String = "http://localhost:5173"): DevPreviewSource? {
        val thread = currentChat ?: return null
        if (!supportsDevPreview || selectedClient.scope == null) return null
        return DevPreviewSource(selectedClient, thread.id, initialUrl)
    }
    internal suspend fun easyWorkChannelForDevPreview(client: MobileClient): EasyWorkRemoteSession =
        (easyWorkSessions ?: throw CodexCommandError("未取得电脑运行目标，请重新连接。", appOwnedCopy = true)).session(client)
    internal val supportsChatRename get()=supportsChatManagement && isAntigravityActive &&
        "threads:rename" in workspace?.capabilities.orEmpty()
    internal val supportsChatDelete get()=supportsChatManagement && !isAntigravityActive
    internal fun renameCurrent(context: ChatManagementContext)=managementCurrent(context) &&
        supportsChatRename && currentChat?.title==context.thread.title && canManageChat(currentChat)
    val currentChat get()=threads.firstOrNull { it.id==selectedThread&&it.hostId==selectedClient.id }
    val currentChatPinned get()=selectedThread in workspace?.pinnedThreadIds.orEmpty()
    val chatActionRecords get()=operationRecords.filter { it.kind=="chat-action" }
    internal fun chatActionRecordDescription(record: SavedOperation,t: NativeL10n): String {
        val request=ChatActionCodec.request(JSONObject(record.intent))
        return t.tr("查询聊天操作记录，%@，对话 %@，操作 %@",chatActionRecordLabel(record,t),request.threadId,request.operationId)
    }
    internal fun chatActionRecordLabel(record: SavedOperation,t: NativeL10n): String {
        val request=ChatActionCodec.request(JSONObject(record.intent))
        val action=when(request.action) { "pin"->"置顶";"unpin"->"取消置顶";"archive"->"归档";"unarchive"->"恢复对话";"rename"->"重命名";else->"删除" }
        val title=threads.firstOrNull { it.hostId==request.hostId&&it.id==request.threadId }?.title ?: request.threadId
        return t.tr(action)+" · "+request.operationId.take(8)+" · "+title
    }
    fun pendingChatActions(threadId: String? = null)=chatActionRecords.filter {
        ChatManagementRules.pending(it.phase)&&(threadId==null||JSONObject(it.intent).getString("threadId")==threadId)
    }
    private fun managementAllowed(thread: MobileThread,ownId: String? = null): Boolean {
        val key=selectedClient.cacheKey(thread.id)
        return localReady&&execution!=null&&selectedClient.scope!=null&&ChatManagementRules.canManage(selectedClient.isDemo,selectedClient.online,
            supportsChatManagement,thread.hostId==selectedClient.id&&threads.any { it.id==thread.id&&it.hostId==thread.hostId },
            archiveBatchBusy||chatActionBusy[key]?.let { it!=ownId }==true,pendingChatActions(thread.id).any { it.id!=ownId }||workspaceArchivePendingIds.contains(thread.id))
    }
    fun canManageChat(thread: MobileThread?)=thread!=null&&managementAllowed(thread)
    fun captureChatManagement(): ChatManagementContext? {
        val thread=currentChat ?: return null
        if(!canManageChat(thread))return null
        return ChatManagementContext(targetKey,selectedClient,thread,selectionRevision,revisions[selectedClient.id] ?: 0)
    }
    private fun managementCurrent(context: ChatManagementContext)=targetKey==context.key&&selectionRevision==context.selection&&
        (revisions[context.client.id] ?: 0)==context.revision&&selectedClient.endpoint==context.client.endpoint&&
        sameScope(selectedClient.scope,context.client.scope)
    internal fun chatTaskStatus(thread: MobileThread,t: NativeL10n): String {
        val selected=thread.hostId==selectedClient.id&&thread.id==selectedThread
        val state=if(selected)runtime?.state ?: thread.state else thread.state
        val unconfirmed=selected&&(loadedHistorySelections[targetKey]!=(selectionRevision to (revisions[selectedClient.id] ?: 0))||conversationSyncIssue!=null)
        val status=ChatManagementRules.taskStatus(WorkspaceSidebarRules.displayState(state,thread.backgroundTaskCount ?: 0),thread.lastTurnStatus,thread.archived==true,selectedClient.online,unconfirmed)
        val text=when(status.code) { "running"->"执行中";"background"->"后台执行中";"approval"->"等待审批";"failed"->"执行失败";"stopped"->"已停止";"completed"->"已完成";"idle"->"空闲";else->"状态未确认" }
        return if(status.lastKnown)t.tr("上次状态：%@",t.tr(text)) else t.tr(text)
    }
    internal fun chatLifecycleStatus(thread: MobileThread,t: NativeL10n)=t.tr("%@ · 任务状态：%@",t.tr(if(thread.archived==true)"已归档" else "未归档"),chatTaskStatus(thread,t))
    fun manageChat(action: String,context: ChatManagementContext? = captureChatManagement(),title: String? = null) {
        val captured=context ?: return;val flow=execution ?: return
        val normalizedTitle=if(action=="rename") antigravityChatTitle(title.orEmpty()) else null
        if(!managementCurrent(captured)||!managementAllowed(captured.thread)||action !in listOf("pin","unpin","archive","unarchive","delete","rename")||
            (action=="rename" && (normalizedTitle==null || normalizedTitle==captured.thread.title || !renameCurrent(captured))) ||
            (action=="delete" && !supportsChatDelete) ||
            action in listOf("pin","unpin")&&currentChat?.archived==true)return
        val id=UUID.randomUUID().toString();chatActionBusy[captured.key]=id
        tasks.launch {
            try {
                val request=ChatActionRequest(captured.client.id,captured.client.scope!!,captured.thread.id,id,action,normalizedTitle)
                val result=NativeChatActionFlow(flow.journal,commands).submit(captured.client,request,captured.key,captured.selection.toString()) {
                    foreground && managementCurrent(captured) && managementAllowed(captured.thread,id) &&
                        (action!="rename" || supportsChatRename && currentChat?.title==captured.thread.title) &&
                        (action!="delete" || supportsChatDelete)
                }
                acceptChatAction(captured.client,result.record,captured)
            } catch(cancel: CancellationException) { throw cancel }
            catch(failure: Exception) { if(managementCurrent(captured))error=failure.message ?: "操作结果待确认，请查询原记录" }
            finally { if(chatActionBusy[captured.key]==id)chatActionBusy.remove(captured.key);loadOperations() }
        }
    }
    fun queryChatAction(record: SavedOperation): kotlinx.coroutines.Job? {
        val flow=execution ?: return null;val client=selectedClient
        if(record.kind!="chat-action"||chatActionRecords.none { it.id==record.id&&it.target==record.target })return null
        val request=ChatActionCodec.request(JSONObject(record.intent));val key=client.cacheKey(request.threadId)
        val observer=currentChat?.let { ChatManagementContext(targetKey,client,it,selectionRevision,revisions[client.id] ?: 0) }
        if(chatActionBusy.containsKey(key))return null
        chatActionBusy[key]=record.id
        return tasks.launch {
            try { acceptChatAction(client,NativeChatActionFlow(flow.journal,commands).query(client,record).record,observer) }
            catch(cancel: CancellationException) { throw cancel }
            catch(failure: Exception) { if(observer!=null&&managementCurrent(observer)&&targetKey==record.sourceKey)error=failure.message ?: "原操作结果仍未确认" }
            finally { if(chatActionBusy[key]==record.id)chatActionBusy.remove(key);loadOperations() }
        }
    }
    fun endChatActionWaiting(record: SavedOperation) {
        val flow=execution ?: return
        if(record.kind!="chat-action"||chatActionRecords.none { it.id==record.id&&it.target==record.target })return
        tasks.launch { try {
            flow.journal.detach(record.target,record.id)
            operations[record.target]=flow.journal.records(record.target)
        } catch(failure: Exception) { if(targetKey==record.sourceKey)error=failure.message ?: "未能保存结束等待，原记录保留" } }
    }
    private suspend fun acceptChatAction(client: MobileClient,record: SavedOperation,observer: ChatManagementContext?=null) {
        val flow=execution ?: return
        operations[record.target]=flow.journal.records(record.target)
        val request=ChatActionCodec.request(JSONObject(record.intent))
        if(selectedClient.id!=client.id||selectedClient.endpoint!=client.endpoint||!sameScope(selectedClient.scope,request.target))return
        if(record.phase=="confirmed") {
            invalidatePreActionDirectory(clientKey)
            workspace?.let { prior ->
                val threads=if(request.action=="delete")prior.threads.filterNot { it.id==request.threadId } else prior.threads.map {
                    if(it.id!=request.threadId) it else when(request.action) {
                        "archive","unarchive" -> it.copy(archived=request.action=="archive")
                        "rename" -> it.copy(title=requireNotNull(request.title))
                        else -> it
                    }
                }
                val changed=prior.copy(threads=threads)
                putWorkspace(clientKey,client,changed.copy(wire=encodeWorkspace(changed).toString()))
            }
            if(request.action=="delete"&&selectedThread==request.threadId&&targetKey==record.sourceKey) {
                selectionRevision++;selectedThread="";eventReadOwner=null;eventJob?.cancel();eventJob=null
            }
            persistMetadata()
            if (isAntigravityActive) {
                antigravityArchiveDirectory.confirmed(request)
                refreshAfterAntigravityAction(request)
            } else refresh()
        } else if(record.error!=null&&observer!=null&&managementCurrent(observer)&&targetKey==record.sourceKey)error=record.error
    }
    // The Sidecar confirms the write before its directory snapshot has converged.
    // Refresh only the original scope. Never resubmit a confirmed mutation.
    private fun refreshAfterAntigravityAction(request: ChatActionRequest) {
        val key=clientKey
        val revision=workspaceManagementRevisions[key]
        val navigation=clientNavigationRevision
        fun current()=foreground && navigation==clientNavigationRevision && clientKey==key &&
            workspaceManagementRevisions[key]==revision && sameScope(selectedClient.scope,request.target)
        tasks.launch {
            for (wait in listOf(300L,700L,1500L)) {
                delay(wait)
                if (!current()) return@launch
                val job=refresh() ?: continue
                job.join()
                if (!current()) return@launch
                val row=threads.firstOrNull { it.id==request.threadId }
                val synced=when(request.action) {
                    "rename" -> row?.title==request.title
                    "pin","unpin" -> (request.threadId in workspace?.pinnedThreadIds.orEmpty())==(request.action=="pin")
                    "archive" -> row?.archived==true
                    "unarchive" -> row!=null && row.archived!=true
                    else -> true
                }
                if (synced) return@launch
            }
        }
    }
    fun runningConversationCount(client: MobileClient, agentId: String = if (client.isAntigravityOnly) "antigravity" else "codex"): Int? {
        val snapshot=workspaceFor(client, agentId)
        val conversations=if(client.isDemo && demo) DemoMobileData.threads else snapshot?.threads.orEmpty()
        return WorkspaceSidebarRules.runningCount(client.id,client.online,client.isDemo,snapshot!=null,snapshot?.mode,
            conversations.map { ConversationActivity(it.id,it.hostId,it.displayState) })
    }
    fun unreadConversationCount(client: MobileClient, agentId: String = if (client.isAntigravityOnly) "antigravity" else "codex"): Int =
        if (client.isDemo && demo) DemoMobileData.threads.count { it.hostId == client.id && it.showsUnread }
        else workspaceFor(client, agentId)?.let { snapshot ->
            if (agentId=="antigravity" && phoneReading.ready && snapshot.scope!=null)
                phoneReading.snapshot.count(snapshot.scope)
            else snapshot.threads.count { it.showsUnread }
        } ?: 0
    val workspace get() = workspaceFor(rawSelectedClient)
    val projects get() = if (selectedClient.isDemo && demo) DemoMobileData.projects.filter { it.hostId == selectedClient.id } else workspace?.projects.orEmpty()
    val threads get() = if (selectedClient.isDemo && demo) DemoMobileData.threads.filter { it.hostId == selectedClient.id } else workspace?.threads.orEmpty()
    private fun workspaceReadBusy(key: String,client: MobileClient) = loadingTargets[key]?.let { it.navigation==clientNavigationRevision && it.connectionRevision==(revisions[client.id] ?: 0)&&it.managementRevision==(workspaceManagementRevisions[key] ?: 0) }==true
    val loading get() = workspaceReadBusy(clientKey,selectedClient) || manualWorkspaceLanes[clientKey]?.let { it.navigation==clientNavigationRevision&&it.connection==(revisions[selectedClient.id] ?: 0) }==true
    val historyLoading get() = historyTargets[targetKey]?.let { it.selection==selectionRevision && it.connectionRevision==(revisions[selectedClient.id] ?: 0) }==true
    val historyCursor get() = historyPages[targetKey]?.nextCursor
    val sourceLabel get()=selectedClient.sourceLabel
    val selectedTitle get() = threads.firstOrNull { it.id == selectedThread }?.title ?: "新聊天"
    val isNewChatDraft get() = (selectedThread.isEmpty() || selectedThread.startsWith("draft-")) && newProjects.containsKey(clientKey)
    val draftProject get() = if(isNewChatDraft) projects.firstOrNull { it.id==newProjects[clientKey] && it.hostId==selectedClient.id } else null
    val isProjectlessDraft get() = isNewChatDraft && newProjects[clientKey]==null
    var runtimeState: String
        get() = runs[targetKey] ?: historyPages[targetKey]?.state ?: "idle"
        set(value) { runs[targetKey] = value }
    var running: Boolean
        get() = if(selectedClient.isDemo) runtimeState=="running" else SessionPolicies.running(runtime?.turnId,runtime?.state)
        set(value) { runtimeState = if (value) "running" else "idle" }
    var text: String
        get() = drafts[targetKey].orEmpty()
        set(value) {
            if(migrationPaused)return
            val key=targetKey
            if(drafts[key]==value)return
            easyWorkConnectionAuthority(this).invalidate()
            if(suggestionUndo?.applied?.targetKey==key)suggestionUndo=null
            textRevisions[key]=(textRevisions[key] ?: 0)+1
            if(value.isEmpty())handledSuggestions.remove(key)
            drafts[key]=value;draftVersions[key]=UUID.randomUUID().toString();persistMetadata()
        }
    val messages: List<MobileMessage> get() = histories[targetKey] ?: if (selectedClient.isDemo && demo && selectedThread == "demo-chat") DemoMobileData.messages else emptyList()
    val runtime get() = historyPages[targetKey]?.runtime
    internal val suggestionNavigation get()="$clientNavigationRevision:$selectionRevision:${revisions[selectedClient.id] ?: 0}"
    private fun suggestionCandidate(online: Boolean): SuggestionScope? {
        val client=selectedClient;val workspace=workspace ?: return null;val target=workspace.scope ?: return null
        val runtime=runtime ?: return null;val source=runtime.suggestionSourceTurnId?.takeIf { it.isNotEmpty() } ?: return null
        if(!foreground||!localReady||client.isDemo||incomingEasyWorkLink!=null||selectedThread.isEmpty()||
            online&&!client.online||!RuntimeIdentity.matches(target,client.scope)||runtime.state!="idle"||runtime.canControl!=true)return null
        val displayed="desktop:suggestions:displayed:v1" in workspace.capabilities
        val codex=workspace.mode=="desktop-runtime"&&target.agentId=="codex"&&
            (displayed||"desktop:suggestions:native-version:v1" in workspace.capabilities)
        val easyWork=workspace.mode=="easywork-runtime"&&target.agentId=="easywork"&&
            "desktop:suggestions:runtime-version:v1" in workspace.capabilities
        if(!codex&&!easyWork)return null
        return SuggestionScope(target,selectedThread,source,suggestionNavigation,
            "${client.endpoint.orEmpty()}:${client.codexDirect?.fingerprint.orEmpty()}",codex&&displayed,codex&&!displayed,easyWork)
    }
    internal val nextSuggestionScope: SuggestionScope? get() = suggestionCandidate(true)?.takeIf {
        !suggestionNeedsFreshHistory&&readyHistorySelection==Triple(targetKey,selectionRevision,revisions[selectedClient.id] ?: 0)&&
            freshHistories[targetKey]==true
    }
    internal val suggestionPresentationScope: SuggestionScope? get() {
        nextSuggestionScope?.let { return it }
        if(selectedClient.connectionPhase==ConnectionPhase.FAILED||
            !(suggestionNeedsFreshHistory||selectedClient.connectionPhase==ConnectionPhase.WAITING)||
            readyHistorySelection!=Triple(targetKey,selectionRevision,revisions[selectedClient.id] ?: 0))return null
        return suggestionCandidate(false)?.takeIf { desktopSuggestionReader.visible(it)!=null }
    }
    internal val suggestionDraft get()=SuggestionDraft(targetKey,text,(textRevisions[targetKey] ?: 0).toString())
    internal val availableSuggestion: MobileDesktopSuggestion? get() {
        val scope=suggestionPresentationScope ?: return null
        return desktopSuggestionReader.visible(scope)?.takeUnless {
            DesktopSuggestionRules.handledVersionKey(targetKey,scope.sourceTurnId,it.sharedValue(false)) in handledSuggestions[targetKey].orEmpty()
        }
    }
    internal fun claimSuggestionSurface(owner: String,navigation: String=suggestionNavigation) {
        if(navigation!=suggestionNavigation)return
        if(suggestionSurfaceOwner==owner)return
        suggestionSurfaceOwner=owner;suggestionSurfaceNavigation=navigation;suggestionSurfaceInteractive=false;suggestionReadsVisible=false
    }
    internal fun releaseSuggestionSurface(owner: String) {
        if(suggestionSurfaceOwner!=owner)return
        val navigation=suggestionSurfaceNavigation
        suggestionSurfaceOwner=null;suggestionSurfaceInteractive=false;suggestionReadsVisible=false
        if(navigation==suggestionNavigation)desktopSuggestionReader.suspendKeeping(suggestionPresentationScope)
        else if(desktopSuggestionReader.scope?.navigation==navigation)desktopSuggestionReader.clear()
        if(navigation!=null)suggestionReadAhead.cancel(navigation)
    }
    internal fun reconcileSuggestionSurface(owner: String,interactive: Boolean,previewOpen: Boolean) {
        if(suggestionSurfaceOwner!=owner||suggestionSurfaceNavigation!=suggestionNavigation)return
        suggestionSurfaceInteractive=interactive&&foreground&&voice?.active!=true
        val scope=suggestionPresentationScope;val client=selectedClient
        val enabled=suggestionSurfaceInteractive&&!previewOpen&&nextSuggestionScope!=null
        suggestionReadsVisible=suggestionSurfaceInteractive&&!previewOpen
        if(!suggestionReadsVisible||scope==null&&suggestionCandidate(false)==null)suggestionReadAhead.cancel()
        desktopSuggestionReader.reconcile(scope,enabled) {
            checkNotNull(scope)
            suggestionReadAhead.read(scope) { reads.nextTurnSuggestion(client,scope) }
        }
    }
    private fun prepareSuggestionRead() {
        if(suggestionSurfaceOwner!=null&&!suggestionReadsVisible)return
        val scope=suggestionCandidate(false) ?: return;val client=selectedClient
        suggestionReadAhead.prepare(scope,{ expected,response ->
            if(DesktopSuggestionRules.sameScope(nextSuggestionScope,expected))desktopSuggestionReader.seed(response,expected)
        }) { reads.nextTurnSuggestion(client,scope) }
        if(DesktopSuggestionRules.sameScope(nextSuggestionScope,scope))
            suggestionReadAhead.completed(scope)?.let { desktopSuggestionReader.seed(it,scope) }
    }
    internal fun suggestionIntent(): MobileSuggestionAction? {
        if(!suggestionSurfaceInteractive||suggestionSurfaceNavigation!=suggestionNavigation)return null
        val scope=nextSuggestionScope ?: return null;val value=availableSuggestion ?: return null
        return MobileSuggestionAction(scope,value,suggestionDraft)
    }
    internal fun suggestionActionCurrent(action: MobileSuggestionAction): Boolean =
        foreground&&suggestionSurfaceInteractive&&suggestionSurfaceNavigation==suggestionNavigation&&voice?.active!=true&&
            DesktopSuggestionRules.proposedText("replace",action.scope,nextSuggestionScope,
                action.suggestion.sharedValue(false),availableSuggestion?.sharedValue(),action.draft,suggestionDraft,
                System.currentTimeMillis().toDouble(),availableSuggestion?.actualTextSha256.orEmpty())!=null
    internal fun canApplySuggestion(action: MobileSuggestionAction): Boolean =
        suggestionActionCurrent(action)&&canCompose&&pendingRecords.isEmpty()&&transferStatus==null&&!importing
    internal fun adoptSuggestion(action: MobileSuggestionAction,mode: String): Boolean {
        if(!canApplySuggestion(action))return false
        val value=availableSuggestion ?: return false
        val proposed=DesktopSuggestionRules.proposedText(mode,action.scope,nextSuggestionScope,action.suggestion.sharedValue(false),
            value.sharedValue(),action.draft,suggestionDraft,System.currentTimeMillis().toDouble(),value.actualTextSha256) ?: return false
        text=proposed
        handledSuggestions[targetKey]=handledSuggestions[targetKey].orEmpty()+action.handledKey
        suggestionUndo=MobileSuggestionUndo(action.draft.text,suggestionDraft,action.handledKey)
        return true
    }
    internal fun ignoreSuggestion(action: MobileSuggestionAction): Boolean {
        if(!canApplySuggestion(action))return false
        handledSuggestions[targetKey]=handledSuggestions[targetKey].orEmpty()+action.handledKey;return true
    }
    internal val validSuggestionUndo get()=suggestionUndo?.takeIf {
        DesktopSuggestionRules.restoredText(it.original,it.applied,suggestionDraft)!=null
    }
    internal fun undoSuggestion(undo: MobileSuggestionUndo): Boolean {
        if(!foreground||validSuggestionUndo!==undo)return false
        val restored=DesktopSuggestionRules.restoredText(undo.original,undo.applied,suggestionDraft) ?: return false
        text=restored;handledSuggestions[targetKey]=handledSuggestions[targetKey].orEmpty()-undo.handledKey;suggestionUndo=null;return true
    }
    val attachments get() = draftFiles[targetKey].orEmpty()
    val generationSettings get() = generation[targetKey] ?: GenerationSettings()
    val models get() = modelsByClient[clientKey].orEmpty()
    val selectedModel get() = models.firstOrNull { it.id==(generationSettings.model ?: runtime?.settings?.model) }
    val modelLabel get() = selectedModel?.name ?: generationSettings.model ?: runtime?.settings?.model ?: "电脑默认"
    val selectedEffort get() = generationSettings.effort ?: runtime?.settings?.effort
    val generationDisplay get() = SessionPolicies.generationDisplay(selectedThread.isNotEmpty(),
        generationSettings.model,generationSettings.effort,runtime?.settings?.model,runtime?.settings?.effort)
    val displayedModelLabel get() = generationDisplay.model.let { id -> models.firstOrNull { it.id==id }?.name ?: id }
        ?: if(selectedThread.isEmpty()) "跟随电脑" else "同步中"
    val displayedEffort get() = generationDisplay.effort
    val currentModelLabel get() = runtime?.settings?.model.let { id -> models.firstOrNull { it.id==id }?.name ?: id } ?: "同步中"
    val currentEffort get() = runtime?.settings?.effort
    val selectedSpeed get() = generationSettings.speed ?: runtime?.settings?.speed ?: selectedModel?.defaultSpeed
    val selectedPermission get() = generationSettings.permissionMode ?: runtime?.settings?.permissionMode
    val permissionOptions get()=commands.permissionOptions(selectedClient)
    val agentTitle get()=commands.agentTitle(selectedClient)
    val selectedCollaboration get() = generationSettings.collaborationMode ?: runtime?.collaborationMode ?: "default"
    val supportsGeneration get() = "generation-settings" in workspace?.capabilities.orEmpty()
    val supportsGenerationSpeed get() = "generation-speed" in workspace?.capabilities.orEmpty()
    val replyMode get() = preferredModes[targetKey] ?: "queue"
    val transferStatus get() = busyTargets[targetKey]
    val operationRecords get() = (selectedClient.operationTargets(selectedThread.takeIf { it.isNotEmpty() }) + selectedClient.operationTargets(null)).distinct().flatMap { operations[it].orEmpty() }.distinctBy { it.target to it.id }
    private val latestSourceCreation get()=operationRecords.lastOrNull { it.kind=="creation"&&it.sourceKey==targetKey }
    internal val pendingCreationMessage: PendingCreationMessage? get() {
        if(selectedThread.isNotEmpty() || selectedClient.isDemo)return null
        val preparing=preparingCreationMessages[targetKey]
        // Select the latest creation before hiding terminal records, so an older
        // rejected message cannot reappear after a newer creation is confirmed.
        val record=if(preparing!=null)operationRecords.lastOrNull { it.kind=="creation"&&it.sourceKey==targetKey&&it.id==preparing.id }
            else latestSourceCreation
        if(record==null)return preparing?.let { PendingCreationMessage(it,"preparing") }
        if(record.detached || record.phase !in listOf("ready","preparing","prepared","submitting","received","uncertain","outcome-unknown","opening","submitted","rejected"))return null
        val cacheKey=Triple(record.target,record.id,record.intentSha256)
        val content=creationMessageCache?.takeIf { it.first==cacheKey }?.second ?: JSONObject(record.intent).let { intent ->
            MobileMessage(record.id,"user",intent.getString("text"),files=intent.getJSONArray("attachments").objects().map { it.getString("name") })
        }.also { creationMessageCache=cacheKey to it }
        return PendingCreationMessage(content,record.phase)
    }
    val activeOperationRecords get() = operationRecords.filter { it.kind !in listOf("fork","chat-action","workspace-archive") && !it.detached && it.sourceKey==targetKey && it.phase !in listOf("completed","cancelled","interrupted","confirmed","opened","queued","submitted") && !(it.kind=="reply" && it.phase=="failed" && it.result!=null) }
    val detachedReplies get() = operationRecords.filter { it.kind=="reply" && it.detached && it.sourceKey==targetKey }
    private fun replyRecordKey(record: SavedOperation)=record.target to record.id
    private fun currentDetachedReply(record: SavedOperation,expectedTarget: String)=expectedTarget==targetKey && record.sourceKey==expectedTarget &&
        detachedReplies.any { it.target==record.target && it.id==record.id && it.intentSha256==record.intentSha256 }
    fun replyRecordQuerying(record: SavedOperation)=replyRecordQueryOwners.containsKey(replyRecordKey(record))
    fun replyRecordQueryError(record: SavedOperation)=replyRecordQueryErrors[replyRecordKey(record)]
    fun canQueryReplyRecord(record: SavedOperation,expectedTarget: String)=localReady && selectedClient.online &&
        currentDetachedReply(record,expectedTarget) && !replyRecordQuerying(record)
    suspend fun replyRecordContent(record: SavedOperation,expectedTarget: String): CodexContent {
        require(currentDetachedReply(record,expectedTarget)) { "原发送记录已离开当前目标" }
        return (execution ?: error("原记录暂不可读")).replyRecordContent(selectedClient,record)
    }
    fun queryReplyRecord(record: SavedOperation,expectedTarget: String) {
        val flow=execution ?: return
        if(!canQueryReplyRecord(record,expectedTarget))return
        val client=selectedClient;val selection=selectionRevision;val navigation=clientNavigationRevision
        val revision=revisions[client.id] ?: 0;val recordKey=replyRecordKey(record);val owner=UUID.randomUUID().toString()
        replyRecordQueryOwners[recordKey]=owner;replyRecordQueryErrors.remove(recordKey)
        fun current()=currentDetachedReply(record,expectedTarget) && selectionRevision==selection && clientNavigationRevision==navigation &&
            (revisions[client.id] ?: 0)==revision && sameScope(selectedClient.scope,client.scope) &&
            selectedClient.endpoint==client.endpoint && selectedClient.codexDirect?.fingerprint==client.codexDirect?.fingerprint
        tasks.launch {
            try { if(current() && replyRecordQueryOwners[recordKey]==owner)acceptFlow(client,flow.query(client,record)) }
            catch(cancel: CancellationException) { throw cancel }
            catch(failure: Exception) { if(current() && replyRecordQueryOwners[recordKey]==owner)
                replyRecordQueryErrors[recordKey]=failure.message ?: "查询未完成，原记录已保留" }
            finally { if(replyRecordQueryOwners[recordKey]==owner)replyRecordQueryOwners.remove(recordKey) }
        }
    }
    val detachedCreations get() = operationRecords.filter { it.kind=="creation" && it.detached && it.sourceKey==targetKey }.takeLast(3)
    private val pendingRecords get(): List<SavedOperation> {
        val rejected=latestSourceCreation?.takeIf { !it.detached&&it.phase=="rejected" }
        return operationRecords.filter { it.kind !in listOf("fork","chat-action","workspace-archive") && !it.detached && it.sourceKey==targetKey &&
            (it.phase in listOf("ready","preparing","prepared","submitting","received","uncertain","outcome-unknown","opening","submitted") ||
                it.unconfirmedFailedReply ||
                rejected?.let { original -> it.id==original.id&&it.target==original.target }==true) && (it.kind!="reply" || it.phase!="submitted") }
    }
    private val creationWorkPending get()=pendingRecords.any { it.kind in listOf("creation","thread-create")&&it.phase!="rejected" }
    private fun proofScope(client: MobileClient)=workspaceKey(client)+"|"+(client.agentConnection?.credentialRef ?: "codex")+"|"+clientNavigationRevision
    private fun workspaceReady(client: MobileClient)=client.isDemo || foreground && foregroundReadiness.workspaceReady(proofScope(client))
    private fun connectionReady(): Boolean {
        if(selectedClient.isDemo)return true
        if(!foreground)return false
        return if(selectedThread.isEmpty() || selectedThread.startsWith("draft-"))workspaceReady(selectedClient)
            else foregroundReadiness.threadReady(proofScope(selectedClient),selectedThread) && (runtime?.canControl==true || workspaceReady(selectedClient))
    }
    val connectionWaitEnded get()=foregroundCheckTimedOut
    val connectionChecking get()=hasClient && !selectedClient.isDemo && selectedClient.online && !connectionReady()
    val foregroundConnectionLabel get()=if(!selectedClient.isDemo && !connectionReady() && foregroundCheckTimedOut) "连接未完成 · 查看缓存" else if(connectionChecking) { if(foregroundCheckTimedOut) "连接未完成 · 查看缓存" else "同步中" } else selectedClient.connectionLabel
    private val access: SessionAccess get() {
        if(!localReady) return SessionAccess(false,false,false,emptyList(),false,false,false,false,false)
        val local=demo && selectedClient.isDemo
        val fresh=selectedClient.migrationEasyWork==null && connectionReady() && foreground && execution!=null && "commands:target-bound:v1" in workspace?.capabilities.orEmpty()
        return SessionAccess(local,local || selectedClient.online && fresh,
            if(local) null else if(fresh && runtime?.canControl==true) true else if(fresh) workspace?.runtimeConnected else false,
            if(local) emptyList() else if(fresh) workspace?.capabilities.orEmpty() else emptyList(),
            selectedThread.isNotEmpty(),projects.any { it.id==newProjects[clientKey] && it.hostId==selectedClient.id } || threads.any { it.id==selectedThread && it.projectId!=null },
            selectedThread.isEmpty() && newProjects.containsKey(clientKey) && newProjects[clientKey]==null,
            local || freshHistories[targetKey]==true && runtime?.canControl==true,false)
    }
    // Presentation readiness belongs to this navigation and connection revision;
    // a later catch-up, paging or explicit refresh must not disable a ready composer.
    private val initialHistoryLoading get()=historyLoading&&readyHistorySelection!=Triple(targetKey,selectionRevision,revisions[selectedClient.id] ?: 0)
    private fun confirmedReplyReads(client: MobileClient,thread: String): Pair<MobileWorkspace,MobileHistory>? {
        if(!foreground||client.id!=selectedClient.id||thread!=selectedThread||client.endpoint!=selectedClient.endpoint||
            !sameScope(client.scope,selectedClient.scope)||!connectionReady()||freshHistories[targetKey]!=true||
            readyHistorySelection!=Triple(targetKey,selectionRevision,revisions[client.id] ?: 0)||!isWritable)return null
        val currentWorkspace=workspace ?: return null
        val currentHistory=historyPages[targetKey] ?: return null
        if(currentWorkspace.runtimeConnected!=true||currentHistory.runtime?.canControl!=true)return null
        return currentWorkspace to currentHistory
    }
    private val submission: SubmissionState get() = SubmissionState(initialHistoryLoading,busyTargets.containsKey(targetKey),stoppingCurrentTurn(),
        pendingRecords.any { it.kind in listOf("reply","open") },pendingRecords.any { it.kind in listOf("creation","thread-create") },importing,running,replyMode)
    private fun submitAllowed(text: String, count: Int) = currentChat?.archived!=true && codexStorageConflictMessage == null && SessionPolicies.submit(access,submission,text,count)
    private val storageRootAmbiguous get() = selectedClient.storageIdentity?.ambiguous(selectedClient,null,null) == true
    private val storageSelectionThread get() = if(storageRootAmbiguous) null else selectedThread.takeIf { it.isNotEmpty() }
    private val storageSelectionProject get() = if(storageRootAmbiguous || selectedThread.isNotEmpty()) null else newProjects[clientKey]
    val codexLegacyStorageChoices: List<String> get() {
        if(selectedClient.scope?.agentId != "codex") return emptyList()
        return selectedClient.storageIdentity?.choices(selectedClient,storageSelectionThread,storageSelectionProject).orEmpty().takeIf { it.size > 1 }.orEmpty()
    }
    val codexStorageConflictMessage: String? get() {
        val identity=selectedClient.storageIdentity ?: return null
        if(selectedClient.scope?.agentId != "codex") return null
        val ambiguous=storageRootAmbiguous || identity.ambiguous(selectedClient,selectedThread.takeIf { it.isNotEmpty() },if(selectedThread.isEmpty()) newProjects[clientKey] else null)
        val scope=selectedClient.scope
        val unselected=operationRecords.any { record ->
            val origin=record.sourceKey
            !record.detached && origin!=null && origin!=targetKey && scope!=null &&
                RuntimeIdentity.compatibleCacheKeys(scope,selectedThread.takeIf { it.isNotEmpty() },
                    if(selectedThread.isEmpty()) newProjects[clientKey] else null,listOf(origin)).isNotEmpty() &&
                record.phase in listOf("ready","preparing","prepared","submitting","received","uncertain","outcome-unknown","opening")
        }
        return if(ambiguous || unselected) "这台电脑的旧草稿或原回执范围有冲突，全部记录已保留。核对原记录后再提交；不会覆盖当前草稿或重放未知操作。" else null
    }
    fun selectCodexLegacyStorage(key: String) {
        val client=selectedClient;val identity=client.storageIdentity ?: return
        if(key !in codexLegacyStorageChoices) return
        val chosen=client.copy(storageIdentity=identity.selecting(client,storageSelectionThread,storageSelectionProject,key))
        replaceClient(chosen);select(chosen);persistMetadata()
    }
    val isWritable get() = currentChat?.archived!=true && SessionPolicies.writable(access)
    val canCompose get() = SessionPolicies.canComposeChat(access, currentChat?.archived == true, codexStorageConflictMessage != null, localReady)
    private val creationAccess get()=SessionAccess(selectedClient.isDemo,selectedClient.online && workspaceReady(selectedClient),
        if(workspaceReady(selectedClient))workspace?.runtimeConnected else false,workspace?.capabilities.orEmpty(),false,false,true,false,false)
    val canCreateThread get() = codexStorageConflictMessage == null && SessionPolicies.createThread(creationAccess) && workspaceReady(selectedClient) && selectedClient.online
    val canCreateProjectless get() = codexStorageConflictMessage == null && SessionPolicies.createProjectless(creationAccess) && workspaceReady(selectedClient) && selectedClient.online
    internal val offersProjectlessChoice get() = codexStorageConflictMessage == null && SessionPolicies.createProjectless(access)
    val canCreateProject get()=localReady&&codexStorageConflictMessage == null && workspaceReady(selectedClient)&&selectedClient.online&&"projects:create" in workspace?.capabilities.orEmpty()
    internal val newChatUnavailableReason: String? get() = when {
        canCreateThread -> null
        codexStorageConflictMessage!=null -> codexStorageConflictMessage
        loading -> "正在读取电脑上的项目…"
        !access.online -> "电脑连接尚未确认，请连接后刷新。"
        isAntigravityActive -> "请在左侧选择已有 Antigravity 会话，或打开协调消息创建新会话。"
        selectedClient.mode in listOf("history","history-only") -> "历史连接仅支持查看，不能新建对话。"
        selectedClient.mode=="desktop-runtime" -> "电脑尚未启用新建对话，请更新 Host 后刷新。"
        else -> "当前连接不支持新建对话。"
    }
    val canConfigureGeneration get() = canCompose && SessionPolicies.configureGeneration(access,submission)
    val canSelectPlan get() = canCompose && SessionPolicies.selectPlan(access,submission)
    val canSelectReplyMode get() = canCompose && !submission.sending && !submission.replyPending && !submission.creationPending
    val replyModes get() = SessionPolicies.replyModes(access)
    val queuedReplies get() = runtime?.receipts?.filter { it.hostId==selectedClient.id&&it.threadId==selectedThread&&
        QueueRules.active(it.state,it.queueSource,it.queuePresent,it.queueDisposition) }.orEmpty()
    val receiptNotices get() = runtime?.receipts.orEmpty().let { list -> SessionPolicies.noticeIndices(list.map { ReceiptState(it.operationId,it.state,it.supersededByTurnId,it.queueSyncError) },dismissedReceiptFailures[targetKey].orEmpty().toList(),pendingRecords.firstOrNull()?.id).map { list[it] } }
    private val timelineCache=NativeTimelineCache()
    val timeline get() = timelineCache.project(targetKey,messages,visibleMessageLimit,historyPages[targetKey]?.turnId,
        running||runtimeState=="paused",chatSearchJump?.message?.id)
    val canStop get() = SessionPolicies.canStopTask(running, isWritable, access.online, submission.stopping, isAntigravityActive, SessionPolicies.supports(access, "stop"))
    val canRunAgain get() = SessionPolicies.canRunAgainTask(selectedThread.isNotEmpty(), running, runtimeState, runtime!=null, isAntigravityActive, messages.any { it.role=="user" }, submitAllowed(MobileRules.runAgainText(false),0))
    val clearsAsyncQuestionTextOnChoice get() = selectedClient.scope?.agentId != "easywork"
    private val controlTaskUserMessageId get()=messages.lastOrNull { it.role=="user" }?.id
    private val controlTaskRunId get()=messages.lastOrNull { it.runId!=null }?.runId
    fun composerActionContext()=ComposerActionContext(targetKey,selectedClient,selectedThread,selectionRevision,
        clientNavigationRevision,revisions[selectedClient.id] ?: 0,runtime?.turnId,runtimeState,decision.action,draftVersions[targetKey],
        controlTaskUserMessageId,controlTaskRunId)
    fun composerActionCurrent(context: ComposerActionContext)=foreground && context.key==targetKey && context.threadId==selectedThread &&
        context.selection==selectionRevision && context.navigation==clientNavigationRevision && context.connectionRevision==(revisions[selectedClient.id] ?: 0) &&
        context.client.id==selectedClient.id && sameScope(context.client.scope,selectedClient.scope) && context.client.endpoint==selectedClient.endpoint &&
        context.client.codexDirect?.fingerprint==selectedClient.codexDirect?.fingerprint && context.turnId==runtime?.turnId &&
        context.state==runtimeState && context.action==decision.action && context.draftVersion==draftVersions[targetKey] &&
        context.taskUserMessageId==controlTaskUserMessageId && context.taskRunId==controlTaskRunId
    fun runAgain(restart: Boolean,context: ComposerActionContext=composerActionContext()) {
        if(composerActionCurrent(context) && canRunAgain) send(CodexContent(MobileRules.runAgainText(restart),emptyList(),generationSettings))
    }
    fun stopTask(context: ComposerActionContext=composerActionContext()) {
        if(!composerActionCurrent(context) || !canStop) return
        if(selectedClient.isDemo) { if(demo) runtimeState="interrupted" } else stop()
    }
    val decision: ComposerDecision get() {
        val input = ComposerInput(submission.stopping,running,submission.sending,creationWorkPending,text,attachments.size,
            submitAllowed(text,attachments.size),(!isAntigravityActive || SessionPolicies.supports(access,"stop")) && SessionPolicies.stop(running,isWritable,access.online,submission.stopping),
            !isAntigravityActive && (selectedClient.isDemo && demo && !running || SessionPolicies.recoveryPrerequisites(selectedThread.isNotEmpty(),running,runtimeState,runtime!=null)) &&
                messages.any { it.role=="user" } && submitAllowed(MobileRules.runAgainText(false),0),runtimeState,runtime?.receipts?.lastOrNull()?.state,emptyList())
        return MobileRules.composer(if (MobileRules.needsRecoveryHistory(input)) input.withMessages(messages.map { ComposerMessage(it.role, it.status) }) else input)
    }
    fun projectExpanded(id: String) = id in expandedProjects[clientKey].orEmpty()
    fun toggleProject(id: String) { expandedProjects[clientKey] = expandedProjects[clientKey].orEmpty().let { if (id in it) it - id else it + id }; persistMetadata() }
    fun changeLanguage(value: String) { require(NativeAppLanguage.entries.any { it.value==value });language=value;chatNotifications?.languageChanged(value);persistMetadata() }
    fun changeAppearance(value: String) { require(value in listOf("system", "light", "dark")); appearance = value; persistMetadata() }
    fun setDemoMode(value: Boolean) {
        demo = value
        if (!hasClient) select(if (value) DemoMobileData.clients.first() else realClients.firstOrNull() ?: DemoMobileData.clients.first())
        persistMetadata()
    }
    fun select(client: MobileClient)=selectClient(client,refreshAutomatically=true)
    fun openCodexClient(client: MobileClient) {
        if (!client.isDemo && client.agentConnection == null && !client.isAntigravityOnly) {
            selectedClientAgents[client.id] = "codex"
            persistAntigravityState()
        }
        selectClient(client, refreshAutomatically = true)
    }
    fun openAntigravityClient(client: MobileClient): Boolean {
        if (!supportsAntigravity(client)) return false
        selectedClientAgents[client.id] = "antigravity"
        persistAntigravityState()
        selectClient(client, refreshAutomatically = true)
        return true
    }
    private fun selectClient(client: MobileClient,refreshAutomatically: Boolean) {
        invalidatePanelNoticeContext();chatNotifications?.navigationWillChange()
        releasePhoneReadingProof()
        voice?.suspendRecording();questionVoice?.suspendRecording();aiSharingRequest=null
        clientNavigationRevision++;selectionRevision++;networkRecoveryJob?.cancel();networkRecoveryJob=null; workspaceJob?.cancel(); historyJob?.cancel(); eventJob?.cancel(); historyRecoveryJob?.cancel()
        rawSelectedClient = realClients.firstOrNull { it.id==client.id && sameScope(it.scope,client.scope) } ?: realClients.firstOrNull { it.id==client.id } ?: client; search = ""; error = null; synchronizeReadingPresentation()
        persistMetadata()
        if (!rawSelectedClient.isDemo) { if(refreshAutomatically)refresh(); loadCachedHistory(); if(refreshAutomatically)loadHistory(); loadOperations() }
    }
    private fun selectVerifiedClient(client: MobileClient) {
        if (client.isAntigravityOnly) {
            selectedClientAgents[client.id] = "antigravity"
            persistAntigravityState()
        }
        val key=client.cacheKey(null);val verified=workspaces[key] ?: error("连接快照尚未就绪")
        require(verified.hostId==client.id && (!client.requiresReadTarget || verified.scope!=null) &&
            (client.scope==null || verified.scope==null || sameScope(client.scope,verified.scope))) { "电脑运行目标不匹配" }
        freshWorkspaces[key]=true;recordConnectionSuccess(client);reconcilePhoneReading();refreshPhoneReadingDirectory(seedClient=client,seed=verified)
        selectClient(client,refreshAutomatically=false)
        foregroundReadiness.confirmWorkspace(proofScope(selectedClient),foregroundReadiness.revision)
        freshHistories[targetKey]=false
        val events=selectedThread.isNotEmpty() && workspace?.capabilities.orEmpty().containsAll(listOf("events","commands:target-bound:v1"))
        if(events)startEvents(initialReadGraceMillis=8_000) else loadHistory()
        loadModels()
    }
    fun selectThread(thread: MobileThread,project: MobileProject?=null) {
        invalidatePanelNoticeContext();chatNotifications?.navigationWillChange()
        voice?.suspendRecording();questionVoice?.suspendRecording();aiSharingRequest=null
        require(thread.hostId == selectedClient.id && threads.any { it.id == thread.id })
        require(project==null || project.hostId==selectedClient.id && projects.any { it.id==project.id } && thread.belongs(project))
        val recentChanged=rememberRecentProject(project?.id ?: thread.projectId)
        if(selectedThread==thread.id) {
            // Reopening the current chat is presentation navigation. Keep its
            // read generation, in-flight GET and expanded reading window.
            error=null
            if(!selectedClient.isDemo) { loadHistory(); loadOperations() }
            if(recentChanged) persistMetadata()
            return
        }
        selectionRevision++; historyJob?.cancel(); eventJob?.cancel(); historyRecoveryJob?.cancel(); updateReadingSelection(thread.id)
        error = null
        if (!selectedClient.isDemo) { loadCachedHistory(); loadHistory(); loadOperations() }
        // Start navigation reads before serializing the local metadata snapshot.
        // Draft edits and durable-before-send intents keep their own save paths.
        persistMetadata()
    }
    fun performAction(context: ComposerActionContext=composerActionContext()) {
        if(!composerActionCurrent(context)) return
        val action = decision
        if (!action.enabled) return
        if(!selectedClient.isDemo) {
            when(action.action) { "stop"->stop(); "send"->send(); "resume"->send(CodexContent(MobileRules.runAgainText(false),emptyList(),generationSettings)) }
            return
        }
        if(!demo) return
        when (action.action) {
            "stop" -> runtimeState = "interrupted"
            "send", "resume" -> {
                val content = if (action.action == "resume") MobileRules.runAgainText(false) else text
                histories[targetKey] = messages + MobileMessage("demo-${UUID.randomUUID()}", "user", content)
                text = ""; runtimeState = "running"
                scrollToLatestRevision++
            }
        }
    }
    var scrollToLatestRevision by mutableLongStateOf(0)
        private set
    internal fun captureNewChatTarget() = NewChatTarget(selectedClient,clientNavigationRevision,revisions[selectedClient.id] ?: 0,selectionRevision)
    internal fun isCurrentNewChatTarget(target: NewChatTarget) =
        target.navigation==clientNavigationRevision && target.revision==(revisions[selectedClient.id] ?: 0) &&
            target.selection==selectionRevision && target.client.id==selectedClient.id &&
            target.client.endpoint==selectedClient.endpoint && sameScope(target.client.scope,selectedClient.scope)
    internal fun newChat(projectId: String? = null,target: NewChatTarget = captureNewChatTarget()): Boolean {
        if(!isCurrentNewChatTarget(target) || !canCreateThread || projectId==null && !canCreateProjectless ||
            projectId!=null && projects.none { it.id==projectId && it.hostId==selectedClient.id }) return false
        voice?.suspendRecording();questionVoice?.suspendRecording();aiSharingRequest=null
        if(!selectedClient.isDemo) {
            rememberRecentProject(projectId)
            selectionRevision++; historyJob?.cancel(); eventJob?.cancel(); historyRecoveryJob?.cancel(); selectedThread=""; newProjects[clientKey]=projectId
            error=null; synchronizeReadingPresentation(); inheritGeneration(); persistMetadata(); loadOperations(); loadModels(); return true
        }
        selectionRevision++; historyJob?.cancel(); eventJob?.cancel(); historyRecoveryJob?.cancel()
        newProjects[clientKey]=projectId
        selectedThread = "draft-${UUID.randomUUID()}"; histories[targetKey] = emptyList(); runtimeState = "idle"
        rememberRecentProject(projectId)
        synchronizeReadingPresentation();persistMetadata()
        return true
    }
    internal fun refreshSidebarDirectory(): Job? =
        if(foreground&&allowsPassiveClientRead(selectedClient))refresh() else null
    private fun workspaceRequest(key: String,newRequest: Boolean=false): Long {
        if(newRequest)workspaceRequests[key]=(workspaceRequests[key] ?: 0)+1
        return workspaceRequests[key] ?: 0
    }
    private fun invalidateWorkspaceDirectory(key: String) {
        workspaceRequest(key,true);workspaceApplied[key]=(workspaceApplied[key] ?: 0)+1
    }
    private fun captureWorkspacePublications() = (workspaceRequests.keys+workspaceApplied.keys+workspaces.keys).associateWith {
        (workspaceRequests[it] ?: 0) to (workspaceApplied[it] ?: 0)
    }
    private fun installWorkspaceDirectory(key: String,snapshot: MobileWorkspace,preserveCatalog: Boolean=false,
        observed: Map<String,Pair<Long,Long>>?=null) {
        if(observed!=null&&(observed[key] ?: (0L to 0L))!=((workspaceRequests[key] ?: 0L) to (workspaceApplied[key] ?: 0L)))return
        val previous=workspaces[key]?.takeIf { sameScope(it.scope,snapshot.scope) }
        var value=snapshot
        if(previous!=null&&preserveCatalog) {
            value=snapshot.copy(projects=previous.projects,nextProjectCursor=previous.nextProjectCursor,sidebar=previous.sidebar)
        } else if(previous!=null&&snapshot.nextProjectCursor!=null) {
            val projects=LinkedHashMap<String,MobileProject>().apply {
                previous.projects.forEach {put(it.id,it)};snapshot.projects.forEach {put(it.id,it)}
            }.values.toList()
            val sidebar=snapshot.sidebar?.let { incoming ->
                if(incoming.version!=1||previous.sidebar?.version!=1)incoming else {
                    val pending=(incoming.pendingProjectIds+previous.sidebar.pendingProjectIds).distinct()
                    val ids=(incoming.projectIds+previous.sidebar.projectIds).distinct()
                    val children=previous.sidebar.projectThreadIds+incoming.projectThreadIds
                    incoming.copy(projectIds=ids,projectThreadIds=children,pendingProjectIds=pending,
                        wire=JSONObject(incoming.wire).put("projectIds",JSONArray(ids)).put("projectThreadIds",JSONObject(children))
                            .put("pendingProjectIds",JSONArray(pending)).toString())
                }
            } ?: previous.sidebar
            value=snapshot.copy(projects=projects,sidebar=sidebar)
        }
        invalidateWorkspaceDirectory(key)
        workspaces[key]=value.copy(wire=encodeWorkspace(value).toString())
    }
    private fun manualWorkspaceCurrent(client: MobileClient,key: String,lane: ManualWorkspaceLane) =
        localReady&&incomingEasyWorkLink==null&&selectedClient.id==client.id&&clientKey==key&&
            clientNavigationRevision==lane.navigation&&(revisions[client.id] ?: 0)==lane.connection&&
            sameScope(selectedClient.scope,client.scope)&&manualWorkspaceLanes[key]===lane
    private fun latestWorkspaceRefresh(client: MobileClient,key: String): Job {
        val previous=manualWorkspaceLanes[key]
        if(previous!=null&&!manualWorkspaceCurrent(client,key,previous))previous.job?.cancel()
        val lane=previous?.takeIf { manualWorkspaceCurrent(client,key,it) }
            ?: ManualWorkspaceLane(clientNavigationRevision,revisions[client.id] ?: 0)
        val completion=CompletableDeferred<Unit>()
        lane.pending.add(WorkspaceDemand(workspaceRequest(key,true),completion))
        manualWorkspaceLanes[key]=lane
        if(lane.job==null) {
            lane.job=tasks.launch(start=CoroutineStart.LAZY) {
                try {
                    while(isActive&&manualWorkspaceCurrent(client,key,lane)&&(lane.pending.isNotEmpty()||lane.carried.isNotEmpty())) {
                        while(workspaceReadBusy(key,client)) {
                            ensureActive();if(!manualWorkspaceCurrent(client,key,lane))return@launch
                            delay(50)
                        }
                        lane.active=lane.pending.toList();lane.pending.clear()
                        val owner=WorkspaceReadOwner(clientNavigationRevision,revisions[client.id] ?: 0,
                            workspaceManagementRevisions[key] ?: 0,workspaceRequest(key),workspaceApplied[key] ?: 0)
                        when(val result=performWorkspaceRefresh(client,key,more=false,userInitiated=true,owner=owner)) {
                            WorkspaceReadResult.Obsolete -> lane.carried.addAll(lane.active)
                            WorkspaceReadResult.Published -> {
                                (lane.carried+lane.active).forEach { it.completion.complete(Unit) };lane.carried.clear()
                            }
                            is WorkspaceReadResult.Failed -> {
                                (lane.carried+lane.active).forEach { it.completion.completeExceptionally(result.cause) };lane.carried.clear()
                            }
                        }
                        lane.active=emptyList()
                    }
                } finally {
                    if(manualWorkspaceLanes[key]===lane)manualWorkspaceLanes.remove(key)
                    (lane.pending+lane.carried+lane.active).forEach { it.completion.cancel() }
                    lane.pending.clear();lane.carried.clear();lane.active=emptyList()
                }
            }
            workspaceJob=lane.job
            lane.job!!.start()
        }
        return completion
    }
    fun refresh(more: Boolean = false, userInitiated: Boolean = false): Job? {
        val client=selectedClient
        if(client.migrationEasyWork!=null) {if(userInitiated)error=NativeMigrationEasyWorkGate.MESSAGE;return null}
        if(!localReady||client.isDemo||!hasClient||incomingEasyWorkLink!=null)return null
        val key=clientKey
        // Explicit intent is registered before the occupied-reader guard.
        if(userInitiated&&!more)return latestWorkspaceRefresh(client,key)
        if(!userInitiated&&(workspaceReadBusy(key,client)||manualWorkspaceLanes[key]!=null))return null
        val navigation=clientNavigationRevision;val revision=revisions[client.id] ?: 0
        val job=tasks.launch {
            while(workspaceReadBusy(key,client)||manualWorkspaceLanes[key]!=null) {
                ensureActive()
                if(clientNavigationRevision!=navigation||(revisions[client.id] ?: 0)!=revision||clientKey!=key)return@launch
                delay(50)
            }
            if(clientNavigationRevision!=navigation||(revisions[client.id] ?: 0)!=revision||clientKey!=key)return@launch
            val owner=WorkspaceReadOwner(navigation,revision,workspaceManagementRevisions[key] ?: 0,
                workspaceRequest(key,true),workspaceApplied[key] ?: 0)
            performWorkspaceRefresh(client,key,more,userInitiated,owner)
        }
        workspaceJob=job
        return job
    }
    private suspend fun completeWorkspaceProjects(client: MobileClient,first: MobileWorkspace,current: ()->Boolean): MobileWorkspace {
        fun valid(page: MobileWorkspace) {
            if(!current())throw WorkspaceReadObsolete()
            require(page.hostId==client.id&&sameScope(page.scope,first.scope)&&
                page.projects.all { it.hostId==client.id }&&page.threads.all { it.hostId==client.id }) { "电脑身份不匹配" }
        }
        fun merge(old: List<MobileProject>,incoming: List<MobileProject>): List<MobileProject> =
            LinkedHashMap<String,MobileProject>().apply { old.forEach {put(it.id,it)};incoming.forEach {put(it.id,it)} }.values.toList()
        valid(first)
        var result=first.copy(projects=merge(emptyList(),first.projects));var cursor=first.nextProjectCursor
        val seen=mutableSetOf<String>()
        while(cursor!=null) {
            currentCoroutineContext().ensureActive()
            require(seen.add(cursor)) { "项目目录分页游标重复" }
            val page=reads.workspace(client,projectCursor=cursor);valid(page)
            cursor=page.nextProjectCursor
            result=result.copy(projects=merge(result.projects,page.projects),nextProjectCursor=cursor,
                pinnedThreadIds=page.pinnedThreadIds ?: result.pinnedThreadIds,sidebar=page.sidebar ?: result.sidebar)
        }
        return result
    }
    private suspend fun performWorkspaceRefresh(client: MobileClient,key: String,more: Boolean,userInitiated: Boolean,
        owner: WorkspaceReadOwner): WorkspaceReadResult {
        val foregroundRevision=foregroundReadiness.revision
        val isAntigravity = key.startsWith("antigravity:") || client.scope?.agentId == "antigravity"
        val old=workspaceFor(client, if (isAntigravity) "antigravity" else activeAgentId(client))
            val successAtStart=connectionSuccesses[key] ?: 0
            loadingTargets[key] = owner
            var failureStage="workspace-request-or-decode"
            try {
                var first = if(userInitiated&&!more&&"workspace:refresh:v1" in old?.capabilities.orEmpty())reads.latestWorkspace(client)
                    else reads.workspace(client,null,if(more)old?.nextThreadCursor else null)
                if(userInitiated&&!more&&"workspace:refresh:v1" !in old?.capabilities.orEmpty()&&"workspace:refresh:v1" in first.capabilities)
                    first=reads.latestWorkspace(client)
                val result = completeWorkspaceProjects(client,first) { currentWorkspace(client,key,owner) }
                if (!currentWorkspace(client, key, owner)) return WorkspaceReadResult.Obsolete
                failureStage="workspace-target-validation"
                val pendingAntigravity = isAntigravity && client.scope?.runtimeId == "pending"
                require(
                    result.hostId == client.id &&
                        (!client.requiresReadTarget || result.scope != null) &&
                        (client.scope == null || result.scope == null || pendingAntigravity && result.scope.agentId == "antigravity" || sameScope(client.scope, result.scope)),
                ) { "电脑身份不匹配" }
                failureStage="workspace-merge-and-local-reading"
                // Each page is merged only with that same scope; refresh replaces removed entries.
                var merged = if (more && old != null) MobileWorkspaceMetadata.mergePage(old,result).copy(projects=result.projects,nextProjectCursor=null) else result
                if (isAntigravity && old != null) merged = antigravityArchiveDirectory.merge(old, merged)
                merged = merged.copy(wire=encodeWorkspace(merged).toString())
                putWorkspace(key, client, merged)
                workspaceApplied[key]=(workspaceApplied[key] ?: 0)+1
                reconcilePhoneReading()
                if(foreground)foregroundReadiness.confirmWorkspace(proofScope(client),foregroundRevision)
                freshWorkspaces[key]=true
                recordConnectionSuccess(client)
                val baseClient = realClients.firstOrNull { it.id == client.id } ?: client
                val originalConnection=client.agentConnection
                val learnedConnection=result.authenticatedConnection?.takeIf { observed ->
                    originalConnection!=null && baseClient.agentConnection==originalConnection &&
                        observed.copy(candidates=originalConnection.candidates)==originalConnection
                }
                replaceClient(baseClient.copy(online = true, mode = if (isAntigravity) baseClient.mode else result.mode,
                    agentConnection=learnedConnection ?: baseClient.agentConnection,
                    authorization = result.authorization ?: baseClient.authorization,
                    authorizationExpired = false))
                clearReadError(userInitiated)
                failureStage="workspace-post-apply"
                var freshlyAutoSelected = false
                if (key == clientKey && client.id == rawSelectedClient.id && isAntigravityActive &&
                    (selectedThread.isEmpty() || merged.threads.none { it.id == selectedThread })) {
                    val initial = merged.threads.firstOrNull { it.archived != true }?.id
                    if (initial != null) {
                        updateReadingSelection(initial)
                        loadCachedHistory()
                        freshlyAutoSelected = true
                    }
                }
                persistMetadata(); startEvents()
                if (isAntigravityActive && selectedThread.isNotEmpty() && (freshlyAutoSelected || !histories.containsKey(targetKey))) {
                    loadHistory()
                }
                loadModels()
                if (!isAntigravity) refreshPhoneReadingDirectory(seedClient=client,seed=result)
                return WorkspaceReadResult.Published
            } catch (_: WorkspaceReadObsolete) { return WorkspaceReadResult.Obsolete }
            catch (cancel: CancellationException) { throw cancel }
            catch (failure: Exception) {
                if(!currentWorkspaceRequest(client,key,owner))return WorkspaceReadResult.Obsolete
                recordConnectionFailure(client,failure,failureStage,successAtStart)
                if(userInitiated)readError(failure,"刷新失败，请重试。\n",true)
                persistMetadata()
                return WorkspaceReadResult.Failed(failure)
            }
            finally { if(loadingTargets[key]===owner)loadingTargets.remove(key) }
    }
    // A client navigation/connection owns its catalog. Selecting only one of
    // its threads keeps that owner and its valid connection proof intact.
    private fun currentWorkspaceRequest(client: MobileClient,key: String,owner: WorkspaceReadOwner) =
        selectedClient.id==client.id && clientKey==key && clientNavigationRevision==owner.navigation &&
        (revisions[client.id] ?: 0)==owner.connectionRevision && (workspaceManagementRevisions[key] ?: 0)==owner.managementRevision &&
        workspaceRequest(key)==owner.request&&loadingTargets[key]===owner&&sameScope(selectedClient.scope,client.scope)
    private fun currentWorkspace(client: MobileClient,key: String,owner: WorkspaceReadOwner) =
        currentWorkspaceRequest(client,key,owner)&&(workspaceApplied[key] ?: 0)==owner.applied
    private fun recordConnectionSuccess(client: MobileClient) {
        val key=client.cacheKey(null)
        connectionSuccesses.keys.retainAll(realClients.map { it.cacheKey(null) }.toSet()+key)
        connectionSuccesses[key]=(connectionSuccesses[key] ?: 0)+1
        val latest=realClients.firstOrNull { NativeReadingDirectory.sameConnection(it,client) } ?: return
        if(latest.connectionPhase!=ConnectionPhase.CONNECTING)replaceClient(latest.copy(connectionPhase=ConnectionPhase.CONNECTING))
        learnDiscoveryNetworksIfNeeded(latest)
    }
    private val learnedDiscoveryNetworkKeys = mutableSetOf<String>()
    private fun learnDiscoveryNetworksIfNeeded(client: MobileClient) {
        val store = storage ?: return
        val direct = client.codexDirect ?: return
        val scope = client.scope ?: return
        val endpoint = client.endpoint?.takeIf { it.startsWith("https://") } ?: return
        if (client.isDemo || scope.agentId != "codex" || !localReady || !foreground) return
        val learnKey = "${client.id}|$endpoint|${direct.fingerprint}"
        if (!learnedDiscoveryNetworkKeys.add(learnKey)) return
        tasks.launch {
            val learned = runCatching {
                val token = withContext(Dispatchers.IO) { store.token(client.id) }
                if (token.isBlank()) null else NativeHostReads { token }.discoveryNetworks(client, scope)
            }.getOrNull() ?: return@launch
            val current = realClients.firstOrNull { it.id == client.id } ?: return@launch
            val currentDirect = current.codexDirect ?: return@launch
            if (!sameScope(current.scope, scope) || current.endpoint != endpoint || currentDirect.fingerprint != direct.fingerprint) return@launch
            if (currentDirect.discoveryNetworks == learned) return@launch
            val updated = current.copy(codexDirect = currentDirect.copy(discoveryNetworks = learned))
            try { CodexConnectionVault(store).updateClient(updated) } catch (_: Exception) { return@launch }
            replaceClient(updated); persistMetadata()
        }
    }
    private fun recordConnectionFailure(client: MobileClient,failure: Exception,source: String,successAtStart: Long? = null,displayError: Boolean=true) {
        val transient=(failure as? HostReadError)?.transient==true
        // Best-effort evidence cannot change the original error or its fail-closed policy.
        runCatching {
            val key=client.cacheKey(null)
            connectionReadFailures.keys.retainAll(realClients.map {it.cacheKey(null)}.toSet()+key)
            val causes=generateSequence(failure as Throwable) {it.cause}.take(12).map {it.javaClass.name}.toList()
            val closeCode=generateSequence(failure as Throwable) {it.cause}.take(12)
                .filterIsInstance<EasyWorkChannelClosed>().firstOrNull()?.closeCode
            val sites=generateSequence(failure as Throwable) {it.cause}.take(4).map {cause ->
                val frames=cause.stackTrace.asSequence().take(8).filter {frame ->
                    frame.className.length in 1..200 && frame.methodName.length in 1..120 &&
                        frame.className.matches(Regex("[A-Za-z0-9_.$]+")) &&
                        frame.methodName.matches(Regex("[A-Za-z0-9_$<>-]+")) && frame.lineNumber>=-2
                }.map {frame ->JSONObject().put("className",frame.className)
                    .put("methodName",frame.methodName).put("lineNumber",frame.lineNumber)}.toList()
                JSONObject().put("frames",JSONArray(frames))
            }.toList()
            connectionReadFailures[key]=JSONObject().put("version",1).put("stage",source)
                .put("transportCloseCode",closeCode)
                .put("throwSites",JSONArray(sites))
                .put("observedAtElapsedMs",android.os.SystemClock.elapsedRealtime()).put("exceptionClasses",JSONArray(causes))
                .put("classifiedTransient",transient).put("ignoredAfterNewerSuccess",transient && successAtStart!=null &&
                    (connectionSuccesses[key] ?: 0)>successAtStart).toString()
        }
        // A newer validated response disproves this older transport inference.
        // Authentication, identity and protocol failures always fail closed.
        if(transient && successAtStart!=null && (connectionSuccesses[client.cacheKey(null)] ?: 0)>successAtStart)return
        if(client.id==selectedClient.id&&sameScope(client.scope,selectedClient.scope)) {
            suggestionNeedsFreshHistory=true
            if(!transient) { desktopSuggestionReader.clear();suggestionReadAhead.cancel() }
        }
        foregroundReadiness.invalidateScope(proofScope(client))
        freshWorkspaces[client.cacheKey(null)]=false
        val latest=realClients.firstOrNull { it.id==client.id&&(sameScope(it.scope,client.scope) || client.scope?.agentId=="antigravity" && it.scope?.agentId=="codex") }?:client
        val readError = failure as? HostReadError
        val expiredGrant = readError?.errorCode == "AUTH_GRANT_EXPIRED" ||
            (readError?.status == 401 && latest.authorization?.isTemporary == true && latest.authorization.isExpired())
        replaceClient(latest.copy(
            online = false,
            connectionPhase = if (transient) ConnectionPhase.WAITING else ConnectionPhase.FAILED,
            authorizationExpired = if (expiredGrant) true else latest.authorizationExpired,
        ))
        if (expiredGrant) persistMetadata()
        if(!transient && client.id==selectedClient.id && sameScope(client.scope,selectedClient.scope)) {
            // Keep immutable writes/receipts; only passive event/history readers stop.
            eventReadOwner=null;eventJob?.cancel();eventJob=null
            historyRecoveryJob?.cancel();historyRecoveryJob=null
        }
        if(!transient&&displayError) readError(failure,fallback="读取失败，保留缓存")
    }
    fun loadHistory(more: Boolean = false, userInitiated: Boolean = false): Job? {
        val acceptanceTiming=NativeReadAcceptanceTiming.capture()
        val client = selectedClient; val thread = selectedThread; val key = targetKey
        if(client.migrationEasyWork!=null)return null
        if(!more && !userInitiated && client.connectionPhase==ConnectionPhase.FAILED)return null
        if (client.isDemo || incomingEasyWorkLink!=null || thread.isEmpty() || thread.startsWith("draft-") || historyLoading) return null
        if(!more && userInitiated) { pagedSelections.remove(key); loadedHistorySelections.remove(key) }
        val selection = selectionRevision; val revision = revisions[client.id] ?: 0
        val foregroundRevision=foregroundReadiness.revision
        if(!more)prepareSuggestionRead()
        val cursor = if (more) historyCursor ?: return null else null
        val fence=currentSnapshotFence();val readRevision=fence.beginRead()
        val owner=HistoryReadOwner(selection,revision,more)
        val cachedRead=loadCachedHistory()
        historyJob = tasks.launch {
            val successAtStart=connectionSuccesses[client.cacheKey(null)] ?: 0
            val snapshotAtStart=conversationSnapshotRevisions[key] ?: 0
            historyTargets[key] = owner
            var failureStage="history-request-or-decode"
            try {
                cachedRead?.join()
                if(targetKey!=key || selectionRevision!=selection || (revisions[client.id] ?: 0)!=revision || historyTargets[key]!==owner)return@launch
                val result = reads.history(client, thread, cursor)
                if (targetKey != key || selectionRevision != selection || (revisions[client.id] ?: 0) != revision || historyTargets[key]!==owner) return@launch
                failureStage="history-target-validation"
                require(result.hostId == client.id && result.threadId == thread && (!client.requiresReadTarget || result.scope != null) && (client.scope == null || result.scope == null || sameScope(client.scope, result.scope))) { "电脑或对话身份不匹配" }
                // The event stream can publish while this history request is in flight.
                // An authenticated but older success must not roll back controls or rows.
                if(!more&&!fence.accepts(readRevision,result.epoch.orEmpty(),result.cursor ?: -1))return@launch
                failureStage="history-local-apply"
                acceptanceTiming?.record(NativeReadAcceptanceTiming.Point.HISTORY_APPLYING,result.hostId,result.threadId)
                if(!more)restoreHistoryPaging(key,result,selection)
                val previous = histories[key].orEmpty()
                val previousPage=historyPages[key]
                val sameReadGeneration=loadedHistorySelections[key]==(selection to revision)
                if(more && !com.agenthub.core.HistoryWindowPolicy.acceptsEarlierPage(previousPage?.toWindowPage(),result.toWindowPage(),sameReadGeneration)) throw StaleHistoryWindowException()
                val incomingIds=result.messages.map { it.id }.toSet()
                val compatiblePrefix=com.agenthub.core.HistoryWindowPolicy.compatiblePrefix(previousPage?.toWindowPage(),result.toWindowPage(),previous.any { it.id in incomingIds },sameReadGeneration)
                val plainPaging=!result.windowed&&historyPaging[key]?.windowed==false&&pagedSelections[key]==selection&&
                    sameReadGeneration&&previous.any {it.id in incomingIds}
                val paged = com.agenthub.core.ReadingPolicy.preserveHistoryPrefix(!result.runtimePresent||result.windowed,
                    pagedSelections.containsKey(key),pagedSelections[key]==selection && (!result.windowed || sameReadGeneration),
                    !result.windowed || compatiblePrefix) || plainPaging || result.windowed&&chatSearchJump?.context?.key==key
                val previousIds=if(more)previous.map { it.id }.toSet() else emptySet()
                val merged = when {
                    more -> result.messages.filter { it.id !in previousIds }.distinctBy { it.id } + previous
                    !more && paged -> previous.takeWhile { it.id !in incomingIds } + result.messages
                    else -> result.messages
                }
                val page=when {
                    more&&previousPage!=null -> previousPage.copy(nextCursor=result.nextCursor,historyRevision=result.historyRevision,wire=JSONObject(previousPage.wire).put("nextCursor",result.nextCursor).toString())
                    !more&&paged -> result.copy(nextCursor=previousPage?.nextCursor,wire=JSONObject(result.wire).put("nextCursor",previousPage?.nextCursor).toString())
                    else -> result
                }
                if(!more&&result.windowed&&!paged)pagedSelections.remove(key)
                if(more) pagedSelections[key]=selection
                val priorPaging=historyPaging[key]
                if(more||paged) {
                    historyPaging[key]=NativeHistoryPagingCheckpoint(page.nextCursor,page.windowed,page.historyRevision)
                    restoredPagingKeys[key]=selection to revision
                } else historyPaging.remove(key)
                if (more) { visibleMessageLimit += merged.size - previous.size; revealedEarlier = true }
                invalidatePanelNoticeForHistory(key,page);historyPages[key] =page; histories[key] = merged; runs.remove(key)
                loadedHistorySelections[key]=selection to revision
                clearReadError(userInitiated)
                if(!more) {
                    if(foreground && result.runtimePresent)foregroundReadiness.confirmThread(proofScope(client),thread,foregroundRevision)
                    freshHistories[key]=true
                    fence.accepted(result.epoch.orEmpty(),result.cursor ?: -1)
                    readyHistorySelection=Triple(key,selection,revision)
                    receivedConversationSnapshot(key,client,result)
                }
                recordConnectionSuccess(client)
                replaceClient((realClients.firstOrNull { it.id == client.id } ?: client).copy(online=true))
                if(!more)prepareSuggestionRead()
                failureStage="history-cache-enqueue"
                persistHistory(key, client, thread, page, merged,reuseUnchangedFragments=previous==merged,
                    readingChanged=previous!=merged||historyPaging[key]!=priorPaging)
                if(historyPaging[key]!=priorPaging)persistMetadata()
                if(more) {protectedReadingKeys.add(key);checkpointReading(key,true)}
                startEvents()
            } catch (cancel: CancellationException) { throw cancel }
            catch (failure: Exception) { if (targetKey == key && selectionRevision == selection && (revisions[client.id] ?: 0)==revision && historyTargets[key]===owner) { val readFailure=failure as? HostReadError; if(com.agenthub.core.HistoryWindowPolicy.shouldRecordConnectionFailureForHistoryRead(more,failure is StaleHistoryWindowException,readFailure?.status ?: -1,readFailure?.errorCode)) recordConnectionFailure(client,failure,failureStage,successAtStart); if(more) readError(failure,"加载更早消息失败，请重试。\n",true) else { if(readFailure?.transient!=true || userInitiated || (conversationSnapshotRevisions[key] ?: 0)==snapshotAtStart)conversationSyncIssues[key]=ConversationSyncIssue(conversationReadFailure(failure));if(userInitiated) readError(failure,"加载历史失败，请重试。\n",true) } } }
            finally { if(historyTargets[key]===owner)historyTargets.remove(key) }
        }
        return historyJob
    }
    fun earlierMessages(): Job? {
        // Revealing already-loaded rows never needs to wait for a background latest read.
        if (timeline.hasEarlierMessages) { visibleMessageLimit += ReadingPolicy.earlierMessageIncrement().toInt(); revealedEarlier = true; return null }
        val pending=historyJob.takeIf { historyLoading } ?: return loadHistory(more=true)
        val key=targetKey;val selection=selectionRevision;val client=selectedClient;val revision=revisions[client.id] ?: 0
        val lifecycle=earlierReadLifecycle;val owner=historyTargets[key]
        if(owner?.more==true)return pending
        return tasks.launch {
            var read=pending
            while(true) {
                read.join()
                // A queued click belongs to the original navigation and connection only.
                if(!foreground || earlierReadLifecycle!=lifecycle || targetKey!=key || selectionRevision!=selection || (revisions[client.id] ?: 0)!=revision || !selectedClient.online)return@launch
                if(timeline.hasEarlierMessages) { visibleMessageLimit += ReadingPolicy.earlierMessageIncrement().toInt(); revealedEarlier=true;return@launch }
                if(!historyLoading) { loadHistory(more=true)?.join();return@launch }
                // Another latest read may have started while the first was finishing.
                // Join an existing earlier page without issuing the next page twice.
                val next=historyJob ?: return@launch
                val earlier=historyTargets[key]?.more==true
                if(earlier) { next.join();return@launch }
                read=next
            }
        }
    }
    private fun version(key: String)=draftVersions[key] ?: UUID.randomUUID().toString().also { draftVersions[key]=it }
    private fun loadOperations() {
        val flow=execution ?: return; val client=selectedClient
        if(client.isDemo) return
        val targets=(client.operationTargets(null)+client.operationTargets(selectedThread.takeIf { it.isNotEmpty() })).distinct()
        tasks.launch {
            try { targets.forEach { target -> val records=flow.journal.records(target); operations[target]=records; records.forEach { observeOperation(client,it) } } }
            catch(failure: Exception) { if(selectedClient.id==client.id) error=failure.message ?: "本地提交记录无法读取" }
        }
    }
    private suspend fun acceptFlow(client: MobileClient,result: CodexFlowResult,presentationCurrent: ()->Boolean={true}) {
        val record=result.record; val flow=execution ?: return
        if(record.kind=="workspace-archive") { acceptWorkspaceArchive(client,record);return }
        if(record.kind=="chat-action") { acceptChatAction(client,record);return }
        operations[record.target]=flow.journal.records(record.target)
        val origin=record.sourceKey
        val receipt=if(record.kind=="reply" && record.result!=null) CodexCommandCodec.receipt(JSONObject(record.result)).also {
            val intent=JSONObject(record.intent)
            require(it.hostId==client.id && it.threadId==intent.getString("threadId") && it.operationId==record.id &&
                record.target in client.operationTargets(it.threadId)) { "原消息回执目标不匹配" }
        } else null
        val accepted=receipt?.let { ReplyRecoveryRules.acceptedReceipt(it.state,it.queueSource,it.queuePresent,it.queueDisposition) }==true
        if(origin!=null && receipt?.let { ReplyRecoveryRules.releasesReplyWait(it.state,it.queueSource,it.queuePresent,it.queueDisposition) }==true && busyCommands[origin]==record.id)
            busyOwners[origin]?.let { endBusy(origin,it) }
        val unchanged=presentationCurrent() && (if(record.kind=="fork") origin!=null && !record.detached && forkNavigation[origin]?.let {
            it.id==record.id && it.selection==selectionRevision && it.draft==version(origin)
        }==true else !record.detached && origin!=null && draftVersions[origin]==record.sourceVersion)
        val clientCache=client.cacheKey(null)
        // A confirmed creation receipt proves the operation, not current desktop membership.
        // Re-read the directory rather than resurrecting a project from a late receipt.
        result.project?.let { invalidateWorkspaceDirectory(clientCache) }
        result.thread?.let { thread ->
            workspaces[clientCache]?.let { old -> val updated=old.copy(threads=(listOf(thread)+old.threads).distinctBy { it.id }); workspaces[clientCache]=updated.copy(wire=encodeWorkspace(updated).toString()) }
            // A late creation may be shown in the sidebar; it cannot replace a newer draft.
            if(unchanged && targetKey==origin && selectedClient.id==client.id && sameScope(selectedClient.scope,client.scope)) {
                selectedThread=thread.id; selectionRevision++; newProjects.remove(clientCache)
            }
        }
        if(unchanged && (record.kind=="reply" && accepted || record.kind=="creation" && record.phase=="confirmed")) {
            drafts.remove(origin); draftFiles.remove(origin);attachmentImportGenerations.remove(origin); draftVersions[origin!!]=UUID.randomUUID().toString()
            if(receipt?.state!="queued") generation.remove(origin)
            scrollToLatestRevision++
        }
        persistMetadata()
        if(selectedClient.id==client.id && sameScope(selectedClient.scope,client.scope)) { loadOperations(); refresh(userInitiated=result.project!=null); loadHistory() }
    }
    private fun restartOperationReadObservers() {
        val active=observingOperations.filterValues { it.isActive }.keys
        val records=operations.values.flatten().filter { it.target+":"+it.id in active }.distinctBy { it.target to it.id }
        observingOperations.values.forEach { it.cancel() };observingOperations.clear()
        records.forEach { record ->
            val intent=JSONObject(record.intent)
            val thread=if(record.kind in listOf("reply","open","fork"))intent.getString("threadId") else null
            // Reuse only a still-configured exact original target, including a
            // background chat. Querying its original ID never resubmits intent.
            realClients.firstOrNull { it.id==intent.getString("hostId")&&record.target in it.operationTargets(thread) }
                ?.let { observeOperation(it,record) }
        }
    }
    private fun observeOperation(client: MobileClient,record: SavedOperation) {
        if(client.migrationEasyWork!=null)return
        val flow=execution ?: return; val operationKey=record.target+":"+record.id
        if(!foreground || record.detached || record.kind=="thread-create" || record.phase !in listOf("submitting","received","uncertain","outcome-unknown","submitted","opening","preparing") ||
            record.kind=="reply" && record.phase=="submitted" || observingOperations[operationKey]?.isActive==true) return
        observingOperations[operationKey]=tasks.launch {
            var current=record
            val reply=record.kind=="reply";var queryDelay=0L
            while(isActive && foreground && !current.detached && current.phase in listOf("submitting","received","uncertain","outcome-unknown","submitted","opening","preparing")) {
                if(reply)queryDelay=ReplyRecoveryRules.nextReplyQueryDelayMillis(queryDelay)
                delay(if(reply)queryDelay else 1500)
                try {
                    val latest=flow.journal.records(current.target).first { it.id==current.id }
                    if(latest.detached) break
                    val result=flow.query(client,latest); current=result.record
                    acceptFlow(client,result)
                    if(current.kind=="reply" && current.phase in listOf("queued","submitted","completed")) break
                } catch(cancel: CancellationException) { throw cancel }
                catch(failure: Exception) {
                    if(failure is IllegalArgumentException || failure is org.json.JSONException || failure is CodexCommandError &&
                        (failure.status in listOf(400,401,403,409,413) || !reply && failure.status==404)) break
                    if(!reply)delay(2000)
                }
            }
        }
    }
    val forkRecords get()=operationRecords.filter { it.kind=="fork" && it.sourceKey==targetKey }
    val forkBusy get()=forkRequests.containsKey(targetKey)
    private fun forkBaseReason()=ThreadForkRules.baseReason(!selectedClient.isDemo && selectedClient.scope?.agentId=="codex" && codexStorageConflictMessage==null,
        workspace?.mode=="desktop-runtime" && workspace?.runtimeConnected!=false,workspace?.capabilities.orEmpty(),selectedClient.online)
    fun forkReason(turnId: String?,environment: String)=ThreadForkRules.reason(turnId,forkBaseReason(),
        forkBusy || forkRecords.any { !it.detached && ThreadForkRules.pending(it.phase) },forkOptions[targetKey]?.availability(),
        environment,"threads:fork:worktree" in workspace?.capabilities.orEmpty(),forkOptionErrors[targetKey])
    fun loadForkOptions(refresh: Boolean=false) {
        val client=selectedClient;val key=targetKey;val thread=selectedThread
        if(thread.isEmpty() || forkBaseReason()!=null || forkOptionsLoading[key]==true ||
            !refresh && (forkOptions.containsKey(key)||forkOptionErrors.containsKey(key))) return
        forkOptionsLoading[key]=true
        tasks.launch {
            try {
                val options=commands.forkOptions(client,thread)
                require(options.hostId==client.id && options.threadId==thread) { "分支选项目标不匹配" }
                if(realClients.any { it.id==client.id && sameScope(it.scope,client.scope) }) { forkOptions[key]=options;forkOptionErrors.remove(key) }
            } catch(cancel: CancellationException) { throw cancel }
            catch(failure: Exception) { forkOptions.remove(key);forkOptionErrors[key]=failure.message ?: "读取分支选项失败" }
            finally { forkOptionsLoading.remove(key) }
        }
    }
    fun forkThread(turnId: String?,environment: String) {
        if(forkReason(turnId,environment)!=null) return
        val sharing=requireSharing() ?: return
        val flow=execution ?: return;val client=selectedClient;val key=targetKey;val thread=selectedThread
        val selection=selectionRevision;val id=UUID.randomUUID().toString();val draft=version(key);val context=NativeForkContext.capture(client)
        forkRequests[key]=id;forkNavigation[key]=ForkNavigation(id,selection,draft)
        tasks.launch {
            try {
                val result=NativeThreadForkFlow(flow.journal,reads,commands).submit(client,ThreadForkRequest(client.id,thread,turnId!!,id,environment),SubmissionOrigin(key,draft),
                    { foreground && targetKey==key && selectionRevision==selection && context.sameConnection(selectedClient) && aiSharing.permits(sharing) },sharingScope=sharing.json().toString())
                acceptFlow(client,result)
            } catch(cancel: CancellationException) { throw cancel }
            catch(failure: Exception) { if(targetKey==key) error=failure.message ?: "分支未确认，请查询原回执" }
            finally { if(forkRequests[key]==id) forkRequests.remove(key);loadOperations() }
        }
    }
    fun queryFork(record: SavedOperation) {
        val flow=execution ?: return;val client=selectedClient;val key=targetKey
        if(forkBusy || forkRecords.none { it.id==record.id && it.target==record.target }) return
        val mayNavigate=record.phase=="confirmed" || !record.detached
        if(mayNavigate) forkNavigation[key]=ForkNavigation(record.id,selectionRevision,version(key))
        forkRequests[key]=record.id
        tasks.launch {
            try {
                val original=if(record.phase=="confirmed" && record.detached) flow.journal.activateConfirmedFork(record.target,record.id) else record
                acceptFlow(client,flow.query(client,original))
            } catch(cancel: CancellationException) { throw cancel }
            catch(failure: Exception) { if(targetKey==key) error=failure.message ?: "原分支回执尚未确认" }
            finally { if(forkRequests[key]==record.id) forkRequests.remove(key);loadOperations() }
        }
    }
    private fun beginBusy(key: String,operationId: String,label: String): String {
        val owner=UUID.randomUUID().toString(); busyOwners[key]=owner; busyCommands[key]=operationId; busyTargets[key]=label; return owner
    }
    private fun updateBusy(key: String,owner: String,label: String) { if(busyOwners[key]==owner) busyTargets[key]=label }
    private fun endBusy(key: String,owner: String) { if(busyOwners[key]==owner) { busyOwners.remove(key); busyCommands.remove(key); busyTargets.remove(key) } }
    private fun send(override: CodexContent? = null,expectedPlanId: String? = null) {
        val flow=execution ?: return; val client=selectedClient; val key=targetKey; val selection=selectionRevision
        val content=override ?: CodexContent(text,attachments,generationSettings)
        if(!submitAllowed(content.text,content.files.size)) return
        val thread=selectedThread.takeIf { it.isNotEmpty() }; val project=if(thread==null) newProjects[clientKey] else threads.firstOrNull { it.id==thread }?.projectId
        val draftVersion=version(key); val origin=SubmissionOrigin(key,if(override==null) draftVersion else UUID.randomUUID().toString())
        val mode=if(running) SessionPolicies.activeReplyMode(access,replyMode) else "next-turn"
        val sharing=requireSharing(if(mode=="steer") runtime?.settings?.model else content.settings.model ?: generationSettings.model ?: runtime?.settings?.model ?: selectedModel?.id) ?: return
        val configured=content.copy(settings=if(mode=="steer") GenerationSettings() else content.settings,sharingScope=sharing.json().toString())
        val turn=runtime?.turnId; val connectionRevision=revisions[client.id] ?: 0
        val operationId=UUID.randomUUID().toString(); val owner=beginBusy(key,operationId,"正在保存提交意图…"); error=null
        if(thread==null)preparingCreationMessages[key]=MobileMessage(operationId,"user",configured.text,files=configured.files.map { it.manifest.name })
        tasks.launch {
            try {
                val result=flow.submit(client,thread,project,origin,configured,mode,turn,expectedPlanId,
                    guard={ foreground && selectionRevision==selection && targetKey==key && version(key)==draftVersion &&
                        (revisions[client.id] ?: 0)==connectionRevision && sameScope(selectedClient.scope,client.scope) && aiSharing.permits(sharing) },
                    progress={ updateBusy(key,owner,it); loadOperations() },operationId=operationId)
                acceptFlow(client,result)
            } catch(cancel: CancellationException) { throw cancel }
            catch(failure: Exception) { if(targetKey==key && busyOwners[key]==owner) error=failure.message ?: "提交未完成，内容已保留" }
            finally {
                endBusy(key,owner); loadOperations()
                if(preparingCreationMessages[key]?.id==operationId)preparingCreationMessages.remove(key)
            }
        }
    }
    val supportsDesktopOpen get() = localReady && foreground && !restoring && execution!=null &&
        !selectedClient.isDemo && selectedClient.migrationEasyWork==null && selectedClient.scope!=null && selectedClient.online &&
        selectedThread.isNotEmpty() && currentChat!=null && currentChat?.archived!=true && freshWorkspaces[clientKey]==true &&
        (workspace?.runtimeConnected==true || workspace?.runtimeConnected==null && selectedClient.scope?.agentId=="codex") &&
        "desktop:open" in workspace?.capabilities.orEmpty() &&
        "commands:target-bound:v1" in workspace?.capabilities.orEmpty()
    val desktopOpenBusy get() = busyTargets.containsKey(targetKey)
    fun openCurrentChatOnDesktop() {
        if(!supportsDesktopOpen || desktopOpenBusy)return
        val flow=execution ?: return;val client=selectedClient;val thread=selectedThread;val key=targetKey
        val selection=selectionRevision;val navigation=clientNavigationRevision;val revision=revisions[client.id] ?: 0
        val owner=beginBusy(key,UUID.randomUUID().toString(),"正在原桌面打开…")
        error=null;val errorAtStart=errorRevision
        fun current()=foreground && targetKey==key && selectedThread==thread && currentChat?.archived!=true && selectionRevision==selection &&
            clientNavigationRevision==navigation && (revisions[client.id] ?: 0)==revision && busyOwners[key]==owner &&
            selectedClient.id==client.id && selectedClient.endpoint==client.endpoint && sameScope(selectedClient.scope,client.scope) &&
            selectedClient.agentConnection?.credentialRef==client.agentConnection?.credentialRef &&
            selectedClient.agentConnection?.preference==client.agentConnection?.preference
        freshHistories[key]=false
        tasks.launch {
            try {
                val result=flow.openOnDesktop(client,thread,key,::current) { updateBusy(key,owner,it) }
                operations[result.record.target]=flow.journal.records(result.record.target)
                if(current()) {
                    if(result.ownerConfirmed) { refresh();loadHistory() }
                    else if(errorRevision==errorAtStart) error=result.record.error ?: "电脑尚未确认打开此对话，草稿和附件已保留；请查询原记录"
                }
            } catch(cancel: CancellationException) { throw cancel }
            catch(failure: Exception) { if(current() && errorRevision==errorAtStart) error=
                if(failure is AgentOperationNotSubmitted) "打开前检查未通过，草稿和附件已保留" else "打开结果尚未确认，原记录、草稿和附件已保留" }
            finally {
                // Always retain receipts under the captured target, even after navigation.
                withContext(NonCancellable) {
                    try { client.operationTargets(thread).forEach { operations[it]=flow.journal.records(it) } }
                    catch(_: Exception) { /* The durable journal remains authoritative; never replay. */ }
                }
                val stillCurrent=current();endBusy(key,owner)
                if(stillCurrent)loadOperations()
            }
        }
    }
    fun queryOperation(record: SavedOperation) {
        val flow=execution ?: return; val client=selectedClient; val key=targetKey
        if(operationRecords.none { it.id==record.id && it.target==record.target } || busyTargets.containsKey(key)) return
        val context=if(record.kind=="creation") CreationWaitContext(key,record,client,selectionRevision,clientNavigationRevision,revisions[client.id] ?: 0) else null
        if(context!=null && (!creationTargetCurrent(context) || record.sourceKey!=key || operationRecords.none {
            it.kind=="creation"&&it.id==record.id&&it.target==record.target&&it.intentSha256==record.intentSha256&&it.sourceKey==key
        }))return
        val errorAtStart=errorRevision
        fun current()=if(context!=null)creationTargetCurrent(context) else targetKey==key
        val owner=beginBusy(key,record.id,"查询原操作记录…")
        tasks.launch { try {
                if(context!=null && (!current() || busyOwners[key]!=owner))return@launch
                val result=flow.query(client,record)
                // The receipt remains durable even after navigation changes. Only the original
                // current query may navigate or release the unchanged editable draft.
                if(context!=null)acceptFlow(client,result) { current() && busyOwners[key]==owner }
                else acceptFlow(client,result)
            }
            catch(cancel: CancellationException) { throw cancel }
            catch(failure: Exception) { if(current() && busyOwners[key]==owner && (context==null || errorRevision==errorAtStart)) error=failure.message ?: "查询未完成，原记录已保留" }
            finally { endBusy(key,owner) } }
    }
    fun continueCreation(record: SavedOperation) {
        val flow=execution ?: return; val client=selectedClient; val key=targetKey; val selection=selectionRevision
        if(!flow.mayContinueCreation(record) || record.sourceKey!=key || operationRecords.none { it.id==record.id && it.target==record.target } || busyTargets.containsKey(key)) return
        val sharing=requireSharing(JSONObject(record.intent).optional("model"),record.sharingScope,false) ?: return
        val owner=beginBusy(key,record.id,"继续提交原意图…")
        tasks.launch { try { acceptFlow(client,flow.continuePrepared(client,record,{ foreground && targetKey==key && selectionRevision==selection && busyOwners[key]==owner && aiSharing.permits(sharing) },{ updateBusy(key,owner,it) })) }
            catch(cancel: CancellationException) { throw cancel }
            catch(failure: Exception) { if(targetKey==key && busyOwners[key]==owner) error=failure.message ?: "原意图未提交" }
            finally { endBusy(key,owner) } }
    }
    fun mayContinueCreation(record: SavedOperation)=execution?.mayContinueCreation(record)==true
    fun mayRetryReply(record: SavedOperation,now: Long=System.currentTimeMillis())=foreground && selectedClient.online && record.sourceKey==targetKey &&
        record.replyRecovery?.mayRetry(selectedClient,record,now)==true && !busyTargets.containsKey(targetKey)
    fun retryReply(record: SavedOperation) {
        val flow=execution ?: return;val client=selectedClient;val key=targetKey;val selection=selectionRevision
        if(!mayRetryReply(record) || operationRecords.none { it.id==record.id && it.target==record.target }) return
        val sharing=requireSharing(JSONObject(record.intent).optional("model"),record.sharingScope,false) ?: return
        val revision=revisions[client.id] ?: 0
        val owner=beginBusy(key,record.id,"核对原消息投递状态…");error=null
        tasks.launch {
            try { acceptFlow(client,flow.retryReply(client,record,
                { foreground && targetKey==key && selectionRevision==selection && busyOwners[key]==owner &&
                    (revisions[client.id] ?: 0)==revision && sameScope(selectedClient.scope,client.scope) && selectedClient.codexDirect?.fingerprint==client.codexDirect?.fingerprint && aiSharing.permits(sharing) },
                { updateBusy(key,owner,it) })) }
            catch(cancel: CancellationException) { throw cancel }
            catch(failure: Exception) { if(targetKey==key && busyOwners[key]==owner) error=failure.message ?: "原消息结果仍待核对，只能查询原记录" }
            finally { endBusy(key,owner);loadOperations() }
        }
    }
    fun editOriginalReply(record: SavedOperation) {
        val flow=execution ?: return;val client=selectedClient;val key=targetKey;val selection=selectionRevision
        if(!mayRetryReply(record)) return
        if(text.isNotEmpty() || attachments.isNotEmpty()) { error="请先处理当前草稿，再恢复原消息。当前草稿已保留。";return }
        val owner=beginBusy(key,record.id,"恢复原消息内容…");val draftVersion=version(key)
        tasks.launch {
            try {
                val content=flow.originalReplyContent(client,record)
                if(targetKey!=key || selectionRevision!=selection || version(key)!=draftVersion || text.isNotEmpty() || attachments.isNotEmpty()) return@launch
                val detached=flow.journal.detach(record.target,record.id)
                operations[record.target]=flow.journal.records(record.target)
                if(targetKey!=key || selectionRevision!=selection || version(key)!=draftVersion || text.isNotEmpty() || attachments.isNotEmpty()) return@launch
                drafts[key]=content.text;draftFiles[key]=content.files;generation[key]=content.settings;attachmentImportGenerations.remove(key)
                draftVersions[key]=UUID.randomUUID().toString();persistMetadata()
                check(detached.detached)
            } catch(cancel: CancellationException) { throw cancel }
            catch(failure: Exception) { if(targetKey==key && busyOwners[key]==owner) error=failure.message ?: "原内容未恢复，当前草稿已保留" }
            finally { endBusy(key,owner);loadOperations() }
        }
    }
    internal fun creationWaitContext(record: SavedOperation): CreationWaitContext? =
        CreationWaitContext(targetKey,record,selectedClient,selectionRevision,clientNavigationRevision,revisions[selectedClient.id] ?: 0).takeIf(::mayEndCreationWait)
    private fun creationTargetCurrent(context: CreationWaitContext)=localReady && foreground && context.key==targetKey && context.selection==selectionRevision &&
        context.navigation==clientNavigationRevision && context.revision==(revisions[selectedClient.id] ?: 0) && context.client.id==selectedClient.id &&
        sameScope(context.client.scope,selectedClient.scope) && context.client.endpoint==selectedClient.endpoint && context.client.codexDirect?.fingerprint==selectedClient.codexDirect?.fingerprint
    internal fun mayEndCreationWait(context: CreationWaitContext): Boolean {
        if(!creationTargetCurrent(context))return false
        val original=context.record
        return original.kind=="creation" && original.sourceKey==context.key && operationRecords.any {
            it.id==original.id && it.target==original.target && it.intentSha256==original.intentSha256 && it.sourceKey==context.key && !it.detached &&
                it.phase in listOf("ready","preparing","prepared","submitting","received","uncertain","outcome-unknown","opening","submitted","rejected") &&
                (it.phase!="rejected" || latestSourceCreation?.let { latest -> latest.id==it.id&&latest.target==it.target }==true)
        }
    }
    internal fun returnRejectedCreation(context: CreationWaitContext) {
        val flow=execution ?: return;val original=context.record
        if(original.phase!="rejected" || !mayEndCreationWait(context) || latestSourceCreation?.let { it.id==original.id&&it.target==original.target&&it.phase=="rejected" }!=true)return
        val draftVersion=version(context.key)
        tasks.launch {
            try {
                val dismissed=flow.journal.dismissRejectedCreation(original)
                operations[original.target]=flow.journal.records(original.target)
                if(dismissed.detached && dismissed.phase=="rejected" && creationTargetCurrent(context) && version(context.key)==draftVersion) {
                    // No content/settings/attachments are copied over the editable draft.
                    draftVersions[context.key]=UUID.randomUUID().toString();persistMetadata()
                }
            } catch(cancel: CancellationException) { throw cancel }
            catch(failure: Exception) { if(creationTargetCurrent(context) && operationRecords.any { it.id==original.id&&it.target==original.target&&it.phase=="rejected"&&!it.detached })
                error=failure.message ?: "返回草稿未完成，原记录与当前草稿已保留" }
        }
    }
    internal val creationWaitRequest get()=pendingCreationWait?.takeIf(::mayEndCreationWait)
    internal fun requestCreationWait(record: SavedOperation) { creationWaitContext(record)?.let { pendingCreationWait=it } }
    internal fun continueCreationWaiting(context: CreationWaitContext) { if(pendingCreationWait===context)pendingCreationWait=null }
    internal fun endCreationWait(context: CreationWaitContext) {
        if(pendingCreationWait!==context || !mayEndCreationWait(context))return
        // Consume the exact displayed request before the journal's first suspension.
        // Cancelled, replaced and duplicate callbacks cannot notify the Host.
        pendingCreationWait=null;detachOperation(context.record)
    }
    fun detachOperation(record: SavedOperation) {
        val flow=execution ?: return; val client=selectedClient
        if(operationRecords.none { it.id==record.id && it.target==record.target }) return
        tasks.launch { try {
            val detached=flow.journal.detach(record.target,record.id)
            operations[record.target]=flow.journal.records(record.target)
            record.sourceKey?.let { key ->
                if(busyCommands[key] in listOf(record.id,record.parentOperationId).filterNotNull()) { busyOwners[key]?.let { endBusy(key,it) } }
                if(targetKey==key) { draftVersions[key]=UUID.randomUUID().toString(); persistMetadata() }
            }
            // Persisting detach first permits another draft even if the Host is offline.
            flow.detach(client,detached); operations[record.target]=flow.journal.records(record.target)
        } catch(cancel: CancellationException) { throw cancel }
        catch(failure: Exception) { if(selectedClient.id==client.id) error=failure.message ?: "结束等待未完成" } }
    }
    fun setReplyMode(mode: String,expectedTarget: String=targetKey) { if(expectedTarget==targetKey && mode in replyModes && canSelectReplyMode) { preferredModes[targetKey]=mode; persistMetadata() } }
    /** UI callbacks carry their target, then edit only the current form value without suspension. */
    internal fun updateGeneration(expectedTarget: String,edit: GenerationPreferenceEdit,change: (GenerationSettings)->GenerationSettings?) {
        if(expectedTarget!=targetKey || !canConfigureGeneration) return
        val current=generationSettings
        val updated=change(current) ?: return
        val preferenceChanged=rememberGeneration(updated,edit)
        if(updated!=current) { generation[targetKey]=updated;draftVersions[targetKey]=UUID.randomUUID().toString() }
        if(updated!=current || preferenceChanged)persistMetadata()
    }
    private fun rememberGeneration(settings: GenerationSettings,edit: GenerationPreferenceEdit): Boolean {
        fun values(value: GenerationSettings)=GenerationPreferenceValues(value.model,value.effort,value.permissionMode,value.speed)
        val previous=generationPreferences[clientKey]
        val next=GenerationPreferenceRules.remember(values(previous ?: GenerationSettings()),values(settings),edit)
        val saved=GenerationSettings(next.model,next.effort,next.permissionMode,next.speed)
        generationPreferences[clientKey]=saved
        return previous!=saved
    }
    fun configure(settings: GenerationSettings) {
        if(!canConfigureGeneration) return
        generation[targetKey]=settings
        rememberGeneration(settings,GenerationPreferenceEdit.ALL)
        draftVersions[targetKey]=UUID.randomUUID().toString(); persistMetadata()
    }
    fun setPlanMode(enabled: Boolean) {
        if(!canSelectPlan) return
        generation[targetKey]=generationSettings.copy(collaborationMode=if(enabled) "plan" else "default")
        draftVersions[targetKey]=UUID.randomUUID().toString(); persistMetadata()
    }
    fun planActionDestination()=DraftDestination(targetKey,selectionRevision)
    fun canRespondToPlan(plan: MobileProposedPlan,destination: DraftDestination=planActionDestination())=isCurrent(destination) && runtime?.proposedPlan==plan && freshHistories[targetKey]==true && isWritable && SessionPolicies.respondToPlan(runtime?.proposedPlan?.id,plan.id,running,SessionPolicies.supports(access,"plan-mode"),selectedThread.isNotEmpty(),submitAllowed("实施此计划。",0))
    fun implementPlan(plan: MobileProposedPlan,destination: DraftDestination=planActionDestination()) { if(canRespondToPlan(plan,destination)) send(CodexContent("PLEASE IMPLEMENT THIS PLAN:\n"+plan.text,emptyList(),generationSettings.copy(collaborationMode="default")),plan.id) }
    fun revisePlan(plan: MobileProposedPlan,feedback: String,destination: DraftDestination=planActionDestination()) { if(canRespondToPlan(plan,destination) && feedback.isNotBlank()) send(CodexContent(feedback,emptyList(),generationSettings.copy(collaborationMode="plan")),plan.id) }

    private fun inheritGeneration() {
        val pending=pendingRecords
        if(SessionPolicies.inheritDefaults(selectedThread.isNotEmpty(),pending.any { it.kind in listOf("reply","open") },
            pending.any { it.kind in listOf("creation","thread-create") },text,attachments.size,null)) {
            generationPreferences[clientKey]?.let { generation[targetKey]=it.copy(collaborationMode=generationSettings.collaborationMode) }
        }
    }
    fun dismissReceiptFailure(receipt: DeliveryReceipt,expectedTarget: String) {
        if(expectedTarget!=targetKey || receipt.hostId!=selectedClient.id || receipt.threadId!=selectedThread || runtime?.receipts?.any { it.operationId==receipt.operationId && it.state=="failed" }!=true) return
        dismissedReceiptFailures[targetKey]=dismissedReceiptFailures[targetKey].orEmpty()+receipt.operationId
        persistMetadata()
    }
    fun retryModels()=loadModels()
    private fun loadModels() {
        val client=selectedClient; val key=clientKey
        if(client.isDemo || incomingEasyWorkLink!=null || !foreground || !client.online || freshWorkspaces[key]!=true || workspace?.capabilities.orEmpty().none { it in listOf("models:read","generation-settings") }) return
        tasks.launch { try { val models=commands.models(client); if(clientKey==key) { modelsByClient[key]=models; modelErrors.remove(key) } }
            catch(cancel: CancellationException) { throw cancel }
            catch(failure: Exception) { if(clientKey==key) modelErrors[key]=failure.message ?: "模型列表读取失败，请重试" } }
    }
    private fun stop() {
        val client=selectedClient; val thread=selectedThread; val turn=runtime?.turnId ?: return; val key=targetKey
        if(!SessionPolicies.stop(running,isWritable,access.online,submission.stopping)) return
        val owner=StopOwner(client,thread,turn,selectionRevision,clientNavigationRevision,revisions[client.id] ?: 0)
        val errorAtStart=errorRevision
        stoppingTargets[key]=owner
        fun current()=targetKey==key && stoppingTargets[key]===owner && stoppingCurrentTurn() &&
            selectionRevision==owner.selection && clientNavigationRevision==owner.navigation
        tasks.launch { try { commands.stop(client,thread,turn); if(current()) loadHistory() }
            catch(cancel: CancellationException) { throw cancel }
            catch(failure: Exception) { if(current() && errorRevision==errorAtStart) error=failure.message ?: "停止未确认，请刷新任务" }
            finally { if(stoppingTargets[key]===owner) stoppingTargets.remove(key) } }
    }
    private fun stoppingCurrentTurn()=stoppingTargets[targetKey]?.let { owner ->
        owner.thread==selectedThread && owner.turn==runtime?.turnId && owner.revision==(revisions[selectedClient.id] ?: 0) &&
            owner.client.id==selectedClient.id && sameScope(owner.client.scope,selectedClient.scope) && owner.client.endpoint==selectedClient.endpoint &&
            owner.client.codexDirect?.fingerprint==selectedClient.codexDirect?.fingerprint
    }==true
    val supportsQueueExecution get()=SessionPolicies.supports(access,"queue:execute")
    private fun currentQueueReceipt(receipt: DeliveryReceipt): DeliveryReceipt? {
        if(receipt.hostId!=selectedClient.id || receipt.threadId!=selectedThread || receipt.operationId.isBlank() ||
            !QueueRules.active(receipt.state,receipt.queueSource,receipt.queuePresent,receipt.queueDisposition)) return null
        return queuedReplies.firstOrNull { it.operationId==receipt.operationId }
    }
    fun queueActionPending(receipt: DeliveryReceipt)=queueActionOwners.containsKey("$targetKey:${receipt.operationId}")
    private fun queueActionAllowed(receipt: DeliveryReceipt,expectedTarget: String,execute: Boolean,expectedTurnId: String?,pending: Boolean): Boolean {
        if(expectedTarget!=targetKey || loadedHistorySelections[targetKey]!=(selectionRevision to (revisions[selectedClient.id] ?: 0)) ||
            execute && runtime?.turnId!=expectedTurnId) return false
        val current=currentQueueReceipt(receipt) ?: return false
        return QueueRules.actionAllowed(current.state,current.queueSource,current.queuePresent,current.queueDisposition,
            access.online,isWritable,pending,execute,supportsQueueExecution,current.canExecuteNow)
    }
    fun canExecuteQueue(receipt: DeliveryReceipt,expectedTarget: String,expectedTurnId: String?)=
        queueActionAllowed(receipt,expectedTarget,true,expectedTurnId,queueActionPending(receipt))
    fun canCancelQueue(receipt: DeliveryReceipt,expectedTarget: String)=
        queueActionAllowed(receipt,expectedTarget,false,null,queueActionPending(receipt))
    fun executeQueue(receipt: DeliveryReceipt,expectedTarget: String,expectedTurnId: String?)=queueAction(receipt,expectedTarget,true,expectedTurnId)
    fun cancelQueue(receipt: DeliveryReceipt,expectedTarget: String)=queueAction(receipt,expectedTarget,false,null)
    private fun queueAction(receipt: DeliveryReceipt,expectedTarget: String,execute: Boolean,expectedTurnId: String?) {
        if(!queueActionAllowed(receipt,expectedTarget,execute,expectedTurnId,queueActionPending(receipt))) return
        val sharing=if(execute) requireSharing(runtime?.settings?.model) ?: return else null
        val client=selectedClient;val key=targetKey;val selection=selectionRevision;val navigation=clientNavigationRevision
        val revision=revisions[client.id] ?: 0;val errorAtStart=errorRevision
        val pending="$key:${receipt.operationId}";val owner=UUID.randomUUID().toString()
        queueActionOwners[pending]=owner
        fun current()=targetKey==key && selectionRevision==selection && clientNavigationRevision==navigation &&
            (revisions[client.id] ?: 0)==revision && sameScope(selectedClient.scope,client.scope) &&
            selectedClient.endpoint==client.endpoint && selectedClient.codexDirect?.fingerprint==client.codexDirect?.fingerprint
        tasks.launch {
            try {
                if(!current() || queueActionOwners[pending]!=owner || !queueActionAllowed(receipt,key,execute,expectedTurnId,false) ||
                    sharing!=null && !aiSharing.permits(sharing)) return@launch
                if(execute) commands.executeQueue(client,receipt.threadId,receipt.operationId,expectedTurnId)
                else commands.cancelQueue(client,receipt.threadId,receipt.operationId)
                if(current()) loadHistory()
            } catch(cancel: CancellationException) { throw cancel }
            catch(failure: Exception) { if(current()) {
                if(errorRevision==errorAtStart) error=failure.message ?: "队列操作结果待核对，请刷新原任务"
                loadHistory()
            } }
            finally { if(queueActionOwners[pending]==owner)queueActionOwners.remove(pending) }
        }
    }
    fun approvalActionDestination()=DraftDestination(targetKey,selectionRevision)
    private fun knowsApproval(approval: MobileApproval,destination: DraftDestination)=isCurrent(destination) && approval.threadId==selectedThread && runtime?.approvals?.any { it==approval }==true
    private fun approvalAnswerKey(approval: MobileApproval)=ApprovalAnswerKey(targetKey,approval.threadId,approval.turnId,approval.id)
    fun isAnswering(approval: MobileApproval)=answeringTargets.containsKey(approvalAnswerKey(approval))
    fun canEditApproval(approval: MobileApproval,destination: DraftDestination=approvalActionDestination())=knowsApproval(approval,destination) && !isAnswering(approval)
    fun canAnswer(approval: MobileApproval,destination: DraftDestination=approvalActionDestination())=knowsApproval(approval,destination) && freshHistories[targetKey]==true && access.online && isWritable && SessionPolicies.supports(access,"approvals") && !isAnswering(approval)
    fun answer(approval: MobileApproval,decision: String,answers: Map<String,List<String>>,destination: DraftDestination) {
        if(!canAnswer(approval,destination)) return
        if(approval.kind=="question") {
            if(decision=="skip") { if(approval.interactionMode!="async") return }
            else if(decision!="" || answers.keys!=approval.questions.map { it.id }.toSet() || answers.values.any { it.isEmpty() || it.any(String::isBlank) }) return
        } else if(decision !in approval.decisions) return
        val capturedAnswers=answers.mapValues { it.value.toList() }
        val sharing=if(AISharingRules.requiresContentGrant(decision)) requireSharing(runtime?.settings?.model) ?: return else null
        val client=selectedClient; val requestKey=approvalAnswerKey(approval);val owner=UUID.randomUUID().toString()
        val connectionRevision=revisions[client.id] ?: 0;val certificate=client.codexDirect?.fingerprint;val errorAtStart=errorRevision
        fun current()=foreground && knowsApproval(approval,destination) && (revisions[client.id] ?: 0)==connectionRevision &&
            sameScope(client.scope,selectedClient.scope) && client.endpoint==selectedClient.endpoint && selectedClient.codexDirect?.fingerprint==certificate
        answeringTargets[requestKey]=owner
        tasks.launch { try {
            if(!current() || sharing!=null && !aiSharing.permits(sharing)) return@launch
            commands.answer(client,approval.threadId,approval.turnId,approval.id,decision,capturedAnswers)
            if(current()) loadHistory()
        } catch(failure: Exception) { if(current() && errorRevision==errorAtStart) error=failure.message ?: "回复未确认，请刷新请求" }
            finally { if(answeringTargets[requestKey]==owner) answeringTargets.remove(requestKey) } }
    }
    internal var externalInbox by mutableStateOf<NativeExternalAttachments?>(null)
        private set
    internal var recentPhotos: NativeRecentPhotoLibrary? by mutableStateOf(null)
        private set
    internal var photoAuthorization: NativePhotoAuthorization? by mutableStateOf(null)
        private set
    internal fun configureRecentPhotos(context: android.content.Context,source: NativeRecentPhotoSource=NativeRecentPhotos(context)) {
        if(recentPhotos==null&&storage!=null)recentPhotos=NativeRecentPhotoLibrary(source,storage.child(context,"recent-photos"))
        if(photoAuthorization==null&&storage!=null)photoAuthorization=NativePhotoAuthorization(storage.child(context,"photo-permission"),source.permissions())
    }
    internal var documentPicker: NativeDocumentPicker? by mutableStateOf(null)
        private set
    internal fun configureDocumentPicker(context: android.content.Context) { if(documentPicker==null)documentPicker=NativeDocumentPicker(context,this,storage?.child(context,"document-results")) }
    internal fun acceptsAttachmentAction(original: NativePhotoRequest): Boolean=currentAttachmentImport(original.destination)&&isCurrent(original.destination.presentation)&&canCompose&&!importing&&!localRecoveryRequired
    internal fun clearAttachmentDraft(original: NativePhotoRequest) {
        if(!acceptsAttachmentAction(original)||submission.sending)return
        val key=original.destination.key
        text="";draftFiles[key]=emptyList();attachmentImportGenerations.remove(key);draftVersions[key]=UUID.randomUUID().toString();persistMetadata()
    }
    internal val attachmentErrorGeneration get()=errorRevision
    internal fun photoSelectionFailure(original: NativePhotoRequest,message: String) { reportAttachmentImportFailure(original.destination,original.errorGeneration,IllegalStateException(message)) }
    internal var photoPicker: NativePhotoPicker? by mutableStateOf(null)
        private set
    internal var cameraCapture: NativeCameraCapture? by mutableStateOf(null)
        private set
    internal fun configureCameraCapture(context: android.content.Context,access: NativeCameraAccess=AndroidCameraAccess(context)) { if(cameraCapture==null)cameraCapture=NativeCameraCapture(context,this,storage?.child(context,"camera-results"),access) }
    internal fun configurePhotoPicker(context: android.content.Context) { if(photoPicker==null)photoPicker=NativePhotoPicker(context,this,storage?.child(context,"photo-results")) }
    internal fun configureExternalInbox(context: android.content.Context,migrationRestore: Boolean=false) {
        if(externalInbox==null&&storage!=null)externalInbox=NativeExternalAttachments(context.applicationContext,storage.child(context,"external-inbox"),{foreground},migrationRestore)
    }
    internal fun inboxFiles(destination: AttachmentImportDestination): List<CreationFile> {
        require(currentAttachmentImport(destination)) { NativeFileIntakeFailure.CHANGED }
        return draftFiles[destination.key].orEmpty().map { it.manifest }
    }
    internal suspend fun verifyInboxFile(file: CreationFile) {
        val repository=storage ?: throw NativeFileIntakeFailure(NativeFileIntakeFailure.UNAVAILABLE)
        NativeDraftFiles(repository).bytes(file)
    }
    internal suspend fun repairInboxFile(destination: AttachmentImportDestination,expected: CreationFile,input: LocalAttachmentInput) {
        require(inboxFiles(destination).any { it==expected }) { NativeFileIntakeFailure.CHANGED }
        val store=execution?.files ?: throw NativeFileIntakeFailure(NativeFileIntakeFailure.UNAVAILABLE)
        val result=store.prepare(input.name,input.mediaType,input.bytes,expected.id)
        try {
            require(result.file.manifest==expected&&currentAttachmentImport(destination)) { NativeFileIntakeFailure.CHANGED }
            // This ID was already referenced by the original draft; never discard its repaired bytes.
        } finally { result.close() }
    }
    internal suspend fun confirmInboxFiles(destination: AttachmentImportDestination,expected: List<CreationFile>): Boolean {
        if(!currentAttachmentImport(destination))return false
        val repository=storage ?: return false
        repository.awaitQueuedWrites()
        val confirmed=withContext(Dispatchers.IO) {
            val metadata=repository.metadata() ?: return@withContext false
            if(metadata.optJSONObject("attachmentImportGenerations")?.optString(destination.key)!=destination.generation)return@withContext false
            val rows=metadata.optJSONObject("draftFiles")?.optJSONArray(destination.key) ?: return@withContext false
            val persisted=(0 until rows.length()).map { n -> rows.getJSONObject(n).let { row -> CreationFile(row.getString("id"),row.getString("name"),row.getString("mediaType"),row.getLong("sizeBytes"),row.getString("sha256")) } }
            if(!expected.all { file -> persisted.any { it==file } })return@withContext false
            for(file in expected)NativeDraftFiles(repository).bytes(file)
            true
        }
        return confirmed&&currentAttachmentImport(destination)
    }
    internal suspend fun confirmPhotoFiles(destination: AttachmentImportDestination,expected: List<LocalDraftFile>): Boolean {
        if(!confirmInboxFiles(destination,expected.map {it.manifest}))return false
        val origins=withContext(Dispatchers.IO) {storage?.metadata()?.optJSONObject("photoSources")}
        return currentAttachmentImport(destination)&&expected.all {it.photoSourceId!=null&&origins?.optional(it.manifest.id)==it.photoSourceId}
    }
    fun attachmentDestination()=DraftDestination(targetKey,selectionRevision)
    fun isCurrent(destination: DraftDestination)=destination.key==targetKey && destination.selection==selectionRevision
    fun attachmentImportDestination(): AttachmentImportDestination {
        require(localReady&&canCompose&&!submission.sending) { "当前无法添加附件" }
        val key=targetKey
        val generation=attachmentImportGenerations.getOrPut(key) { UUID.randomUUID().toString() }
        persistMetadata()
        return AttachmentImportDestination(key,generation,DraftDestination(key,selectionRevision),maximum=5)
    }
    private fun currentAttachmentImport(destination: AttachmentImportDestination)=localReady &&
        AttachmentPreparationRules.canCommit(destination.key,destination.key,destination.generation,
            attachmentImportGenerations[destination.key],false)
    internal val attachmentStorageReady get()=localReady
    internal suspend fun confirmAttachmentOrigin(destination: AttachmentImportDestination): Boolean {
        if(!currentAttachmentImport(destination))return false
        val repository=storage ?: return false
        repository.awaitQueuedWrites()
        return withContext(Dispatchers.IO) { repository.metadata()?.optJSONObject("attachmentImportGenerations")?.optString(destination.key)==destination.generation }&&currentAttachmentImport(destination)
    }
    private fun reportAttachmentImportFailure(destination: AttachmentImportDestination,errorAtStart: Long,failure: Exception) {
        if(currentAttachmentImport(destination)&&isCurrent(destination.presentation)&&errorRevision==errorAtStart) {
            error=failure.message ?: "附件读取失败，原草稿已保留"
            localErrorProductKey=(failure as? NativeAttachmentQuotaFailure)?.key
        }
    }
    private fun startAttachmentImport(destination: AttachmentImportDestination,loaders: List<suspend ()->LocalAttachmentInput>,errorAtStart: Long,maximum: Int=destination.maximum,reportFailure: Boolean=true)=
        attachmentPreparation.start(destination,loaders,maximum) { if(reportFailure)reportAttachmentImportFailure(destination,errorAtStart,it) }
    fun importAttachments(destination: AttachmentImportDestination,loaders: List<suspend ()->LocalAttachmentInput>,errorAtStart: Long=errorRevision,maximum: Int=destination.maximum,reportFailure: Boolean=true): Deferred<Unit>? {
        return try { startAttachmentImport(destination,loaders,errorAtStart,maximum,reportFailure) }
            catch(failure: Exception) { if(reportFailure)reportAttachmentImportFailure(destination,errorAtStart,failure);null }
    }
    suspend fun addAttachment(name: String,mediaType: String,bytes: ByteArray,destination: AttachmentImportDestination=attachmentImportDestination()) {
        val captured=bytes.copyOf()
        startAttachmentImport(destination,listOf({ LocalAttachmentInput(name,mediaType,captured) }),errorRevision)?.await()
    }
    val canRemoveDraftAttachment get()=localReady&&!submission.sending&&documentPicker?.recovery?.blocksRemoval(targetKey,attachmentImportGenerations[targetKey])!=true&&photoPicker?.recovery?.blocksRemoval(targetKey,attachmentImportGenerations[targetKey])!=true&&cameraCapture?.recovery?.blocksRemoval(targetKey,attachmentImportGenerations[targetKey])!=true
    fun removeAttachment(id: String)=removeAttachment(id,attachmentDestination())
    fun removeAttachment(id: String,destination: DraftDestination) {
        if(!canRemoveDraftAttachment||!isCurrent(destination)||attachments.none { it.manifest.id==id })return
        draftFiles[targetKey]=attachments.filter { it.manifest.id!=id };draftVersions[targetKey]=UUID.randomUUID().toString();persistMetadata()
    }
    /** A captured current draft can read its authenticated display cache, never submission bytes. */
    suspend fun draftAttachmentThumbnail(file: LocalDraftFile,destination: DraftDestination): ByteArray? {
        if(!localReady||!isCurrent(destination)||attachments.none { it.manifest==file.manifest })return null
        val bytes=execution?.files?.thumbnail(file.manifest) ?: return null
        return if(localReady&&isCurrent(destination)&&attachments.any { it.manifest==file.manifest })bytes else null
    }
    /** Explicit local preview reads the original encrypted bytes under the captured draft. */
    internal suspend fun draftAttachmentImage(file: LocalDraftFile,destination: DraftDestination): android.graphics.Bitmap? {
        if(!file.manifest.mediaType.startsWith("image/")||!localReady||!isCurrent(destination)||attachments.none { it.manifest==file.manifest })return null
        val bytes=execution?.files?.bytes(file.manifest) ?: return null
        val image=NativeAttachmentImageDecoder.decode(bytes)
        return if(localReady&&isCurrent(destination)&&attachments.any { it.manifest==file.manifest })image else null
    }
    internal suspend fun draftAttachmentVideoFile(context: android.content.Context,file: LocalDraftFile,destination: DraftDestination): java.io.File? {
        if(!file.manifest.mediaType.startsWith("video/")||!localReady||!isCurrent(destination)||attachments.none { it.manifest==file.manifest })return null
        val bytes=execution?.files?.bytes(file.manifest) ?: return null
        if(!localReady||!isCurrent(destination)||attachments.none { it.manifest==file.manifest })return null
        return withContext(Dispatchers.IO) {
            val ext=file.manifest.name.substringAfterLast('.',"").takeIf { it.matches(Regex("[A-Za-z0-9]{1,10}")) } ?: "mp4"
            val dir=java.io.File(context.cacheDir,"draft-video-preview").apply { mkdirs() }
            val temp=java.io.File.createTempFile("preview-",".$ext",dir)
            try {
                temp.writeBytes(bytes)
                temp
            } catch(error: Throwable) {
                temp.delete();throw error
            }
        }
    }
    internal suspend fun draftAttachmentVideoThumbnail(context: android.content.Context,file: LocalDraftFile,destination: DraftDestination): android.graphics.Bitmap? {
        val temp=draftAttachmentVideoFile(context,file,destination) ?: return null
        return withContext(Dispatchers.IO) {
            val retriever=android.media.MediaMetadataRetriever()
            try {
                retriever.setDataSource(temp.absolutePath)
                retriever.getFrameAtTime(100_000L,android.media.MediaMetadataRetriever.OPTION_CLOSEST_SYNC)
                    ?: retriever.frameAtTime
            } catch(_: Exception) { null }
              finally { runCatching { retriever.release() };temp.delete() }
        }
    }
    internal class SubagentHistoryOwner(val client: MobileClient,val parentThreadId: String,val messageId: String,
        val key: String,val selection: Long,val navigation: Long,val connection: Long,val anchor: MobileMessage?=null)
    internal val supportsSubagentHistory get()=localReady && foreground && selectedClient.online && !selectedClient.isDemo &&
        selectedThread.isNotEmpty() && !selectedThread.startsWith("draft-") &&
        ((selectedClient.scope?.agentId in setOf("codex","antigravity") && selectedClient.agentConnection==null && "subagents:history:read:v1" in workspace?.capabilities.orEmpty()) ||
            (selectedClient.scope?.agentId=="easywork" && selectedClient.agentConnection!=null && workspace?.mode=="easywork-runtime"))
    internal val supportsParentLineageHistory get()=supportsSubagentHistory && selectedClient.scope?.agentId=="codex" &&
        "subagents:history:parent-lineage:v1" in workspace?.capabilities.orEmpty()
    internal fun captureSubagentHistory(message: MobileMessage): SubagentHistoryOwner? {
        if(!supportsSubagentHistory || message.kind!="subAgent" || messages.none {it.id==message.id && it.kind=="subAgent"})return null
        return SubagentHistoryOwner(selectedClient,selectedThread,message.id,targetKey,selectionRevision,clientNavigationRevision,revisions[selectedClient.id]?:0,message)
    }
    internal fun subagentHistoryCurrent(owner: SubagentHistoryOwner)=supportsSubagentHistory && targetKey==owner.key &&
        selectedClient.id==owner.client.id && selectedClient.endpoint==owner.client.endpoint && sameScope(selectedClient.scope,owner.client.scope) &&
        selectedThread==owner.parentThreadId && selectionRevision==owner.selection && clientNavigationRevision==owner.navigation &&
        (revisions[owner.client.id]?:0)==owner.connection && messages.any {it.id==owner.messageId && it.kind=="subAgent"}
    internal fun parentLineageCurrent(owner: SubagentHistoryOwner)=subagentHistoryCurrent(owner) &&
        supportsParentLineageHistory && owner.anchor!=null && messages.count {it==owner.anchor && it.kind=="subAgent"}==1
    internal suspend fun readSubagentHistory(owner: SubagentHistoryOwner,child: String?,cursor: String?,lineage: Boolean=false): MobileSubagentHistory {
        fun current()=if(lineage)parentLineageCurrent(owner) else subagentHistoryCurrent(owner)

        if(!current())throw CancellationException("Subagent read target changed")
        val result=reads.subagentHistory(owner.client,MobileSubagentHistoryRequest(owner.parentThreadId,owner.messageId,child,cursor,if(lineage)"parent-thread-lineage" else null))
        if(!current())throw CancellationException("Subagent read target changed")
        require(result.hostId==owner.client.id && sameScope(result.target,owner.client.scope) &&
            result.parentThreadId==owner.parentThreadId && result.messageId==owner.messageId &&
            (child==null || result.childId==child) && result.children.any {it.id==result.childId} &&
            result.source in setOf("saved-history","desktop-runtime") && (!lineage || result.source=="saved-history") &&
            result.association==(if(lineage)"parent-thread-lineage" else "typed-tool"))
        return result
    }
    internal data class MessageLinkContext(val key: String,val selection: Long,val connection: Long,val message: MobileMessage,
        val resourceThread: String?=null,val subagentCurrent: (() -> Boolean)?=null)
    internal fun messageLinkContext(message: MobileMessage)=MessageLinkContext(targetKey,selectionRevision,revisions[selectedClient.id] ?: 0,message,selectedThread)
    internal fun resolveMessageResourceOwner(owner: MessageLinkContext,immutable: Boolean=true): MessageLinkContext? =
        MessageResourceOwnerResolver.resolve(owner,targetKey,selectionRevision,revisions[selectedClient.id] ?: 0,selectedThread,messages,immutable)
    internal fun messageLinkCurrent(context: MessageLinkContext)=resolveMessageResourceOwner(context,false)!=null
    // Immutable main-chat previews survive ordinary status/text changes; child owners remain strict.
    private fun documentLinkCurrent(context: MessageLinkContext)=resolveMessageResourceOwner(context)!=null
    internal data class PreparedMessageResource(val name: String,val mediaType: String,val local: java.io.File,
        val sourceFile: MobileFile?=null,val initialAnchor: String?=null,val initialReference: String?=null,
        val readingIdentity: String?=null)
    internal suspend fun downloadMessageResource(owner: MessageLinkContext,client: MobileClient,file: MobileFile,cache: java.io.File,
        progress: ResourceDownloadProgressHandler?,current: ()->Boolean={messageLinkCurrent(owner)}): PreparedMessageResource {
        val snapshot=commands.downloadResourceWithProgress(client,file,cache,progress)
        if(!current()||snapshot.file.id!=file.id||snapshot.file.hostId!=client.id||snapshot.file.threadId!=file.threadId)
            throw CodexCommandError("文件不属于当前电脑和对话",appOwnedCopy=true)
        if(!CodexResources.verifyLocalSnapshot(snapshot.local,snapshot.file))
            throw CodexCommandError("下载文件完整性校验失败",appOwnedCopy=true)
        if(!current())throw CodexCommandError("文件不属于当前电脑和对话",appOwnedCopy=true)
        return PreparedMessageResource(snapshot.file.name,snapshot.file.mediaType,snapshot.local,snapshot.file,
            readingIdentity=MessageResourceOwnerResolver.readingIdentity(owner,snapshot.file))
    }
    internal suspend fun prepareDocumentResource(owner: MessageLinkContext,source: PreparedMessageResource,reference: String,
        sourceSha256: String,cache: java.io.File,progress: ResourceDownloadProgressHandler?=null): PreparedMessageResource {
        if(!documentLinkCurrent(owner))throw CodexCommandError("文件不属于当前电脑和对话",appOwnedCopy=true)
        val file=source.sourceFile ?: throw CodexCommandError("当前连接程序不支持文档内文件链接，请更新电脑连接程序后重试。",appOwnedCopy=true)
        val client=selectedClient;val thread=owner.resourceThread?:selectedThread
        if(file.hostId!=client.id||file.threadId!=thread||sourceSha256!=file.sha256||
            !CodexResources.verifyLocalSnapshot(source.local,file))
            throw CodexCommandError("文件不属于当前电脑和对话",appOwnedCopy=true)
        if(!documentLinkCurrent(owner))throw CodexCommandError("文件不属于当前电脑和对话",appOwnedCopy=true)
        require(MessageLinkDestination.documentReference(reference)) { "不是有效的文档文件链接" }
        val authorized=if(client.scope?.agentId=="easywork"&&file.documentSource==null&&file.documentMessageSource==null) {
            val original=MessageLinkDestination.originalDocumentReference(owner.message.text,file)
                ?: throw CodexCommandError("此文件尚未由电脑提供，请刷新对话后重试。",appOwnedCopy=true)
            val refreshed=commands.resolveMessageFile(client,thread,owner.message.id,original)
            if(!documentLinkCurrent(owner)||refreshed.hostId!=file.hostId||refreshed.threadId!=file.threadId||
                refreshed.name!=file.name||refreshed.sha256!=file.sha256||refreshed.sizeBytes!=file.sizeBytes)
                throw CodexCommandError("文件不属于当前电脑和对话",appOwnedCopy=true)
            refreshed
        } else file
        currentCoroutineContext().ensureActive()
        val resolved=commands.resolveDocumentFile(client,authorized,reference,sourceSha256)
        currentCoroutineContext().ensureActive()
        if(!documentLinkCurrent(owner)||resolved.hostId!=client.id||resolved.threadId!=thread)
            throw CodexCommandError("文件不属于当前电脑和对话",appOwnedCopy=true)
        val result=downloadMessageResource(owner,client,resolved,cache,progress){documentLinkCurrent(owner)}
        if(!CodexResources.verifyLocalSnapshot(source.local,file)||!documentLinkCurrent(owner))
            throw CodexCommandError("文件不属于当前电脑和对话",appOwnedCopy=true)
        return result.copy(initialAnchor=android.net.Uri.parse(reference).fragment,initialReference=reference,
            readingIdentity=source.readingIdentity?.let { PreviewReadingIdentity.child(it,reference) })
    }
    internal suspend fun resolveMessageFileOnly(owner: MessageLinkContext,reference: String): Pair<MobileClient,MobileFile> {
        if(!messageLinkCurrent(owner))throw CodexCommandError("文件不属于当前电脑和对话",appOwnedCopy=true)
        val client=selectedClient;val thread=owner.resourceThread?:selectedThread
        val destination=MessageLinkDestination.resolve(reference)
        val file=when(destination.kind) {
            "attachment" -> owner.message.attachments.firstOrNull { candidate->
                MessageLinkDestination.sameAttachmentId(candidate.id,destination.attachmentId)
            } ?: throw CodexCommandError("此文件尚未由电脑提供，请刷新对话后重试。",appOwnedCopy=true)
            "computerFile" -> commands.resolveMessageFile(client,thread,if(owner.subagentCurrent!=null)owner.message.replyMessageId?:owner.message.id else owner.message.id,reference)
            else -> throw CodexCommandError("手机暂不支持此类链接，可复制后在对应应用中打开。",appOwnedCopy=true)
        }
        if(!messageLinkCurrent(owner)||file.hostId!=client.id||file.threadId!=thread)throw CodexCommandError("文件不属于当前电脑和对话",appOwnedCopy=true)
        return client to file
    }
    internal suspend fun downloadVideoForShare(owner: MessageLinkContext,client: MobileClient,file: MobileFile,cache: java.io.File): PreparedMessageResource =
        downloadMessageResource(owner,client,file,cache,null)
    internal suspend fun prepareMessageResource(owner: MessageLinkContext,reference: String,cache: java.io.File,
        progress: ResourceDownloadProgressHandler?=null): PreparedMessageResource {
        if(!messageLinkCurrent(owner))throw CodexCommandError("文件不属于当前电脑和对话",appOwnedCopy=true)
        val client=selectedClient;val thread=owner.resourceThread?:selectedThread
        val destination=MessageLinkDestination.resolve(reference)
        val file=when(destination.kind) {
            "attachment" -> owner.message.attachments.firstOrNull { candidate->
                MessageLinkDestination.sameAttachmentId(candidate.id,destination.attachmentId)
            } ?: throw CodexCommandError("此文件尚未由电脑提供，请刷新对话后重试。",appOwnedCopy=true)
            "computerFile" -> commands.resolveMessageFile(client,thread,if(owner.subagentCurrent!=null)owner.message.replyMessageId?:owner.message.id else owner.message.id,reference)
            else -> throw CodexCommandError("手机暂不支持此类链接，可复制后在对应应用中打开。",appOwnedCopy=true)
        }
        if(!messageLinkCurrent(owner)||file.hostId!=client.id||file.threadId!=thread)throw CodexCommandError("文件不属于当前电脑和对话",appOwnedCopy=true)
        val result=downloadMessageResource(owner,client,file,cache,progress)
        currentCoroutineContext().ensureActive()
        val stableTarget=client.scope?.let { ThreadReadingIdentity.key(it,thread) } ?: (client.id+":"+thread)
        val originalReference=if(destination.kind=="attachment")
            file.documentMessageSource?.reference ?: MessageLinkDestination.originalDocumentReference(owner.message.text,file)
                ?: PreviewReadingIdentity.attachment(file)
            else reference
        val resourceMessage=if(owner.subagentCurrent!=null)owner.message.replyMessageId?:owner.message.id else owner.message.id
        val originalMessage=if(client.scope?.agentId=="easywork")EasyWorkDocumentFileResolution.originalMessageId(resourceMessage) else resourceMessage
        return result.copy(readingIdentity=PreviewReadingIdentity.message(stableTarget,originalMessage,originalReference),
            initialAnchor=if(destination.kind=="computerFile")android.net.Uri.parse(reference).fragment else null,
            initialReference=reference)
    }
    private fun startEvents(initialReadGraceMillis: Long=0) {
        if(selectedClient.migrationEasyWork!=null || selectedClient.connectionPhase==ConnectionPhase.FAILED)return
        if(!foreground || incomingEasyWorkLink!=null || selectedClient.isDemo || selectedThread.isEmpty() || "events" !in workspace?.capabilities.orEmpty() || "commands:target-bound:v1" !in workspace?.capabilities.orEmpty()) return
        val client=selectedClient; val thread=selectedThread; val key=targetKey; val selection=selectionRevision; val revision=revisions[client.id] ?: 0
        val recoveryIdentity=Triple(key,selection,revision)
        if(historyRecoveryJob?.isActive!=true || historyRecoveryIdentity!=recoveryIdentity) {
            historyRecoveryJob?.cancel();historyRecoveryIdentity=recoveryIdentity
            val progressKey=conversationProgressKey(key,client)
            val graceUntil=android.os.SystemClock.elapsedRealtime()+initialReadGraceMillis
            historyRecoveryJob=tasks.launch {
                // Independent of long polls and receipt observers. Repeated cached
                // checkedAt values cannot postpone recovery, and unsuccessful reads
                // remain bounded to the active/idle attempt interval too.
                var attemptedAt=if(initialReadGraceMillis>0)null else android.os.SystemClock.elapsedRealtime()
                while(isActive && foreground && incomingEasyWorkLink==null && targetKey==key && selectionRevision==selection && (revisions[client.id] ?: 0)==revision) {
                    val active=runtime?.state=="running" || pendingRecords.isNotEmpty() || conversationSyncIssues[key]!=null
                    val now=android.os.SystemClock.elapsedRealtime()
                    if(!historyLoading && OperationPolicies.historyCatchUpDue(now,
                        usefulConversationProgress.lastUsefulAt(progressKey) ?: -1,attemptedAt ?: -1,active,graceUntil)) {
                        attemptedAt=now
                        loadHistory()?.join()
                    }
                    delay(1_000)
                }
            }
        }
        if(eventJob?.isActive==true)return
        val stream=Any();eventReadOwner=stream
        val fence=currentSnapshotFence()
        eventJob=tasks.launch {
            loadCachedHistory()?.join()
            var epoch=historyPages[key]?.epoch.orEmpty(); var cursor=historyPages[key]?.cursor ?: 0
            var retryDelay=1_000L
            var observedSnapshotRevision=conversationSnapshotRevisions[key] ?: 0
            while(isActive && foreground && eventReadOwner===stream && targetKey==key && selectionRevision==selection && (revisions[client.id] ?: 0)==revision) {
                val successAtStart=connectionSuccesses[client.cacheKey(null)] ?: 0
                val snapshotAtStart=conversationSnapshotRevisions[key] ?: 0
                if(snapshotAtStart!=observedSnapshotRevision) {
                    // Another accepted read may advance or replace the epoch while this stream waits.
                    // Do not reset on quiet cursor-only advances, which publish no new snapshot.
                    epoch=historyPages[key]?.epoch.orEmpty();cursor=historyPages[key]?.cursor ?: 0
                    observedSnapshotRevision=snapshotAtStart
                }
                var failureStage="events-request-or-decode"
                var readRevision=fence.beginRead()
                val foregroundRevision=foregroundReadiness.revision
                try {
                    val batch=commands.events(client,thread,epoch,cursor)
                    if(!foreground || eventReadOwner!==stream || targetKey!=key || selectionRevision!=selection || (revisions[client.id] ?: 0)!=revision) break
                    failureStage="events-target-validation"
                    require(batch.hostId==client.id&&batch.snapshots.all { page -> page.hostId==client.id&&page.threadId==thread&&(!client.requiresReadTarget||page.scope!=null)&&sameScope(page.scope,client.scope) }) { "事件快照不属于当前电脑、对话和完整目标" }
                    val decision=OperationPolicies.event(epoch,cursor,batch.epoch,batch.cursor,batch.reset,batch.ready!=false,batch.snapshots.size,threadScoped=true)
                    val currentBatch=fence.accepts(readRevision,batch.epoch,batch.cursor)
                    if(!currentBatch) {
                        // A superseded poll cannot regress the next request checkpoint.
                        epoch=historyPages[key]?.epoch.orEmpty();cursor=historyPages[key]?.cursor ?: 0
                        observedSnapshotRevision=conversationSnapshotRevisions[key] ?: 0
                        delay(50);continue
                    }
                    failureStage="events-policy-and-apply"
                    if(batch.ready==false&&currentBatch) {
                        freshHistories[key]=false; freshWorkspaces[clientKey]=false
                        fence.accepted(batch.epoch,batch.cursor);readRevision=fence.beginRead()
                    }
                    if(currentBatch)batch.capabilities?.let { caps -> workspace?.let { old -> putWorkspace(clientKey, selectedClient, old.copy(capabilities=if (isAntigravityActive) AntigravityAgentClient.normalizedCapabilities(caps, old.mode) else SessionPolicies.codexCapabilities(caps,old.mode))) } }
                    if(decision.apply) {
                        epoch=decision.epoch; cursor=decision.cursor
                        batch.snapshots.forEach { page ->
                            if(!fence.accepts(readRevision,page.epoch.orEmpty(),page.cursor ?: -1))return@forEach
                            restoreHistoryPaging(key,page,selection)
                            failureStage="events-snapshot-apply"
                            val prior=historyPages[key]
                            val sameReadGeneration=loadedHistorySelections[key]==(selection to revision)
                            val incomingIds=page.messages.map { it.id }.toSet()
                            val compatiblePrefix=com.agenthub.core.HistoryWindowPolicy.compatiblePrefix(prior?.toWindowPage(),page.toWindowPage(),histories[key].orEmpty().any { it.id in incomingIds },sameReadGeneration)
                            val plainPaging=!page.windowed && historyPaging[key]?.windowed==false && pagedSelections[key]==selection &&
                                histories[key].orEmpty().any { it.id in incomingIds }
                            val retain=com.agenthub.core.ReadingPolicy.preserveHistoryPrefix(page.windowed,pagedSelections.containsKey(key),
                                pagedSelections[key]==selection && sameReadGeneration,compatiblePrefix) || plainPaging || page.windowed&&chatSearchJump?.context?.key==key
                            val incoming=page.messages.map { it.id }.toSet()
                            val merged=if(retain)histories[key].orEmpty().takeWhile { it.id !in incoming }+page.messages else page.messages
                            val unchangedMessages=histories[key]==merged
                            val stored=if(retain)page.copy(nextCursor=prior?.nextCursor,wire=JSONObject(page.wire).put("nextCursor",prior?.nextCursor).toString()) else page
                            if(page.windowed&&!retain)pagedSelections.remove(key)
                            invalidatePanelNoticeForHistory(key,stored);historyPages[key]=stored; histories[key]=merged; runs.remove(key)
                            loadedHistorySelections[key]=selection to revision
                            fence.accepted(page.epoch.orEmpty(),page.cursor ?: -1);readRevision=fence.beginRead()
                            if(foreground && batch.ready!=false && page.runtimePresent)foregroundReadiness.confirmThread(proofScope(client),thread,foregroundRevision)
                            freshHistories[key]=batch.ready!=false
                            if(batch.ready!=false)readyHistorySelection=Triple(key,selection,revision)
                            receivedConversationSnapshot(key,client,page,batch.ready!=false)
                            failureStage="events-cache-enqueue"
                            persistHistory(key,client,thread,stored,merged,reuseUnchangedFragments=unchangedMessages)
                            failureStage="events-journal-observe"
                            operations[NativeOperationJournal.target(client,thread)].orEmpty().filter { it.kind=="reply" }.forEach { saved ->
                                page.runtime?.receipts?.firstOrNull { it.operationId==saved.id }?.let { receipt -> execution?.journal?.observed(saved.target,saved.id,receipt.state,encodeReceipt(receipt),receipt.error) }
                            }
                        }
                    }
                    failureStage="events-post-apply"
                    if(currentBatch&&decision.reload && batch.snapshots.isEmpty()) { freshHistories[key]=false; refresh(); loadHistory() }
                    if(currentBatch&&batch.ready==true&&batch.snapshots.isNotEmpty()) {
                        recordConnectionSuccess(client)
                        replaceClient((realClients.firstOrNull { it.id == client.id } ?: client).copy(online=true))
                        if(freshWorkspaces[clientKey]!=true)refresh()
                    }
                    observedSnapshotRevision=conversationSnapshotRevisions[key] ?: 0
                    retryDelay=1_000L
                    loadOperations(); delay(if(batch.snapshots.isEmpty()) 300 else 50)
                } catch(cancel: CancellationException) { throw cancel }
                catch(failure: Exception) {
                    val classified=eventReadFailure(failure)
                    if(foreground&&eventReadOwner===stream&&targetKey==key&&selectionRevision==selection&&(revisions[client.id]?:0)==revision) {
                        if(!classified.transient||(conversationSnapshotRevisions[key] ?: 0)<=snapshotAtStart)freshHistories[key]=false
                        recordConnectionFailure(client,classified,failureStage,successAtStart,displayError=false)
                    }
                    delay(retryDelay);retryDelay=minOf(retryDelay*2,15_000L)
                }
            }
        }
    }
    suspend fun connect(name: String, address: String, secret: String, editing: MobileClient? = null, backupEndpoints: List<String> = emptyList(), expectedFingerprintPrefix: String? = null): MobileClient {
        val directoryObservation=captureWorkspacePublications()
        val acceptanceTiming=NativeReadAcceptanceTiming.capture();val startedAt=android.os.SystemClock.elapsedRealtimeNanos()
        require(name.trim().isNotEmpty() && name.length <= 256) { "请输入客户端名称" }
        val normalizedAddress = address.trim().let { if ("://" in it) it else "https://$it" }
        NativeHostReads.baseAddress(normalizedAddress)
        val trimmedSecret = secret.trim()
        val parsedShare = AccessGrantShareParser.parse(trimmedSecret)
        val extractedGrant = parsedShare?.code ?: AccessGrantShareParser.extractCode(trimmedSecret)
        val priorSecret = editing?.let { withContext(Dispatchers.IO) { storage?.token(it.id).orEmpty() } }.orEmpty()
        val shouldClaimGrant = extractedGrant != null ||
            (editing?.codexDirect != null && trimmedSecret.isNotEmpty() && trimmedSecret != priorSecret)
        if (shouldClaimGrant) {
            val candidates = (listOf(normalizedAddress) + backupEndpoints + parsedShare?.endpoints.orEmpty()).distinct()
            return connectCodexManualGrant(
                endpoints = candidates,
                name = name.trim(),
                grantCode = extractedGrant ?: trimmedSecret,
                expectedFingerprintPrefix = expectedFingerprintPrefix ?: parsedShare?.fingerprintPrefix,
                editing = editing,
            )
        }
        require(trimmedSecret.isEmpty() || trimmedSecret.length in 32..512 && trimmedSecret.none { it.isWhitespace() }) { "客户端密钥格式无效" }
        val generation = editing?.let { revisions[it.id] ?: 0 }
        val candidate = editing?.copy(name = name.trim(), endpoint = normalizedAddress) ?: MobileClient("", name.trim(), endpoint = normalizedAddress, isDemo = false)
        val transport = providers.initialCodexReads(trimmedSecret)
        val result = transport.workspace(candidate)
        require(editing == null || result.hostId == editing.id) { "电脑身份不匹配，未修改原连接" }
        require(editing == null || (revisions[editing.id] ?: 0) == generation) { "连接已改变，请重试" }
        val scope = result.scope ?: TargetScope("codex", null, null, result.hostId, result.hostId, result.mode)
        val prior = realClients.firstOrNull { it.id == result.hostId && sameScope(it.scope, scope) }
        val client = candidate.copy(id = result.hostId, scope = scope, online = true, mode = result.mode,
            readerId = editing?.readerId ?: prior?.readerId ?: UUID.randomUUID().toString(), requiresReadTarget=result.scope != null,
            authorization = result.authorization, authorizationExpired = false)
        invalidatePanelNoticeCredential(client.id);chatNotifications?.connectionsWillChange()
        withContext(Dispatchers.IO) { storage?.setToken(client.id, trimmedSecret) }
        revisions[client.id] = (revisions[client.id] ?: 0) + 1
        val remembered = replaceClient(client); installWorkspaceDirectory(remembered.cacheKey(null),result,observed=directoryObservation)
        selectVerifiedClient(remembered);acceptanceTiming?.record(NativeReadAcceptanceTiming.Point.CONNECTION_SUCCESS,remembered.id,startedAtNanos=startedAt); return remembered
    }
    suspend fun connectCodexManualGrant(
        endpoints: List<String>,
        name: String,
        grantCode: String,
        expectedFingerprintPrefix: String? = null,
        editing: MobileClient? = null,
    ): MobileClient {
        val candidates = endpoints.map { raw ->
            val t = raw.trim()
            if ("://" in t) t else "https://$t"
        }.filter { it.isNotEmpty() }.distinct()
        require(candidates.isNotEmpty()) { "连接地址无效" }
        var lastError: Exception = HostReadError("无法连接电脑，请检查地址和连接程序。")
        for (endpoint in candidates) {
            try {
                val localEndpoint = CodexEndpoints.local(endpoint)
                val expected = editing?.codexDirect?.let { CodexPublicSource(it.target, it.fingerprint, it.routes.map { r -> r.endpoint }) }
                val descriptor = CodexDiscoveryAPI.discoverForConnection(localEndpoint, expected)
                require(editing == null || descriptor.target.hostId == editing.id) { "电脑身份不匹配，未修改原连接" }
                if (!expectedFingerprintPrefix.isNullOrBlank()) {
                    require(descriptor.fingerprint.lowercase().startsWith(expectedFingerprintPrefix.lowercase())) { "电脑证书指纹不匹配，未保存连接" }
                }
                val discovered = DiscoveredCodexHost(
                    id = descriptor.target.hostId,
                    name = name.ifBlank { descriptor.name },
                    endpoint = localEndpoint,
                    known = false,
                    reachable = true,
                    target = descriptor.target,
                    fingerprint = descriptor.fingerprint,
                )
                return connectCodexDiscovered(discovered, hostKey = grantCode, customName = name.ifBlank { null }, expectedFingerprintPrefix = expectedFingerprintPrefix)
            } catch (cancel: CancellationException) {
                throw cancel
            } catch (failure: Exception) {
                val readErr = failure as? HostReadError
                if (readErr?.status in listOf(401, 403) || failure is IllegalArgumentException) throw failure
                lastError = failure
            }
        }
        throw lastError
    }
    private fun replaceClient(client: MobileClient): MobileClient {
        val index = realClients.indexOfFirst { it.id == client.id }
        val prior=realClients.getOrNull(index)
        val candidate = if (prior != null && prior.scope?.agentId == "codex" && client.scope?.agentId == "antigravity" && !client.isAntigravityOnly) {
            client.copy(scope = prior.scope, mode = prior.mode)
        } else {
            client
        }
        if(prior!=null&&(!sameScope(prior.scope,candidate.scope)||prior.readerId!=candidate.readerId))readingRecoveryEpoch.incrementAndGet()
        val remembered=if(candidate.storageIdentity==null && prior?.storageIdentity!=null && sameScope(candidate.scope,prior.scope)) candidate.copy(storageIdentity=prior.storageIdentity) else candidate
        if (index < 0) realClients.add(remembered) else realClients[index] = remembered
        if (rawSelectedClient.id == remembered.id) { rawSelectedClient = remembered;synchronizeReadingPresentation() }
        chatNotifications?.updateComputers(realClients.toList());chatNotifications?.reconcile()
        if(prior!=remembered)reconcilePhoneReading()
        return remembered
    }
    suspend fun credential(id: String): String = withContext(Dispatchers.IO) { storage?.token(id).orEmpty() }
    suspend fun createProject(name: String,directory: String): Boolean {
        require(canCreateProject) { "此电脑尚未开放项目创建" };val flow=execution?:error("本地安全存储不可用")
        val client=selectedClient;val key=targetKey;val target=NativeOperationJournal.target(client,null)
        val previous=flow.journal.records(target).lastOrNull { it.kind=="project-create"&&!it.detached&&it.phase !in listOf("confirmed","failed","rejected") }
        require(previous==null) { "先查询原项目创建记录或结束等待，原操作不会重放。" }
        val workspace=reads.workspace(client);require(sameScope(workspace.scope,client.scope)&&workspace.runtimeConnected==true&&"projects:create" in workspace.capabilities)
        val id=UUID.randomUUID().toString();val intent=JSONObject().put("version",1).put("hostId",client.id).put("clientOperationId",id).put("name",name).put("directory",directory)
        var record=flow.journal.prepare(client,null,"project-create",intent,key,version(key));val owner=beginBusy(key,id,"添加项目…")
        try {
            require(targetKey==key&&sameScope(selectedClient.scope,client.scope)) { "目标已改变，原意图已保留" }
            record=flow.journal.markSubmitting(target,id)
            val project=commands.createProject(client,name,directory,id)
            acceptFlow(client,CodexFlowResult(flow.journal.observed(target,id,"confirmed",encodeProject(project)),project=project));return true
        } catch(cancel: CancellationException) { throw cancel }
        catch(failure: Exception) {
            val rejected=failure is AgentOperationNotSubmitted
            if(rejected) { // The adapter has not dispatched project/create.
                record=flow.journal.projectNotSubmitted(record.target,id,failure.message)
            } else record=flow.journal.uncertain(record.target,id,failure.message)
            operations[target]=flow.journal.records(target);throw failure
        } finally { endBusy(key,owner);loadOperations() }
    }
    suspend fun connectEasyWorkQR(text: String,name: String,onPending: (String)->Unit = {}): MobileClient = withEasyWorkConnectionAction(this,EasyWorkConnectionInput("qr",name,"",text)) { lease->
        require(foreground);version(targetKey);lease.bindDraftRevision {draftVersions[targetKey].orEmpty()};lease.checkpoint()
        val presentation=incomingEasyWorkLink?.presentation
        val client=if(android.net.Uri.parse(text.trim()).scheme=="easywork") {
            val offer=EasyWorkDeviceOffer.parse(text)
            connectEasyWorkCode(name,offer.origin,offer.code,onPending)
        } else {
            val identity=EasyWorkIdentity.load(storage?:error("本地安全存储不可用"))
            val (binding,candidates)=EasyWorkPairing.lan(text,android.os.Build.MODEL,identity)
            lease.checkpoint();saveEasyWork(name,binding,candidates)
        }
        lease.finish {dismissIncomingLink(presentation)}
        client
    }
    suspend fun connectEasyWorkCode(name: String,endpoint: String,code: String,onPending: (String)->Unit = {}): MobileClient = withEasyWorkConnectionAction(this,EasyWorkConnectionInput("code",name,endpoint,code)) { lease->
        require(foreground);version(targetKey);lease.bindDraftRevision {draftVersions[targetKey].orEmpty()};lease.checkpoint()
        val offer=EasyWorkDeviceOffer(EasyWorkDeviceOffer.origin(endpoint),EasyWorkDeviceOffer.code(code))
        val (binding,ref)=easyWorkDeviceAuthorization!!.pair(offer) {if(lease.currentForUi())onPending(it)}
        lease.checkpoint()
        saveEasyWork(name,binding,listOf(AgentCandidate("relay","relay-http",offer.origin)),grantRef=ref)
    }
    suspend fun connectEasyWorkRelay(name: String,endpoint: String,code: String,token: String?): MobileClient = withEasyWorkConnectionAction(this,EasyWorkConnectionInput("legacy-relay",name,endpoint,code)) { lease->
        require(foreground);version(targetKey);lease.bindDraftRevision {draftVersions[targetKey].orEmpty()};lease.checkpoint()
        val identity=EasyWorkIdentity.load(storage?:error("本地安全存储不可用"));val login=easyWorkLogin!!
        val access=login.validToken(token)
        val binding=EasyWorkPairing.relay(endpoint,code,identity) { access }
        lease.checkpoint()
        saveEasyWork(name,binding,listOf(AgentCandidate("relay","relay-http",NativeHostReads.baseAddress(endpoint).toString().trimEnd('/'))),access)
    }
    internal suspend fun saveEasyWork(name: String,binding: EasyWorkBinding,candidates: List<AgentCandidate>,token: String?=null,grantRef: String?=null): MobileClient {
        val active=currentCoroutineContext()[EasyWorkConnectionActionLease]
        if(active!=null) {
            require(active.authority===easyWorkConnectionAuthority(this)&&active.input.name==name)
            return saveEasyWorkLeased(name,binding,candidates,token,grantRef,active)
        }
        return withEasyWorkConnectionAction(this,EasyWorkConnectionInput("save",name,"",binding.value)) {saveEasyWorkLeased(name,binding,candidates,token,grantRef,it)}
    }
    private suspend fun saveEasyWorkLeased(name: String,binding: EasyWorkBinding,candidates: List<AgentCandidate>,token: String?,grantRef: String?,lease: EasyWorkConnectionActionLease): MobileClient {
        val directoryObservation=captureWorkspacePublications()
        require(foreground);version(targetKey);lease.bindDraftRevision {draftVersions[targetKey].orEmpty()};lease.checkpoint()
        require(name.isNotBlank()&&name.length<=256);val store=storage?:error("本地安全存储不可用")
        val identity=EasyWorkIdentity.load(store);binding.verify(identity)
        val scope=binding.target.scope();val id="easywork-"+easyHash(easyCanonical(CodexCommandCodec.target(scope)).toByteArray())
        val existing=realClients.firstOrNull { it.id==id };val revision=revisions[id]?:0L
        val previousRef=NativeMigrationEasyWorkGate.previousCredentialRef(existing)
        // Candidate bytes are unactivated until this action commits the metadata pointer.
        // A crash leaves an unreferenced original; recovery never promotes or replays it.
        val ref="agent-$id-${lease.id}"
        val previous=if(previousRef==null)null else withContext(Dispatchers.IO) { store.read("easywork-credential:$previousRef") }
        lease.checkpoint()
        val old=previous?.let { EasyWorkCredential.decode(JSONObject(it)) }
        require(old==null||old.binding.target==binding.target&&old.privateKey==identity.privateKey)
        val legacy=old?.takeIf { it.grantRef==null }
        val credential=if(grantRef!=null) EasyWorkCredential(binding,identity.privateKey,relayBinding=binding,grantRef=grantRef)
            else if(candidates.first().transportId=="relay-http") (legacy?:EasyWorkCredential(binding,identity.privateKey)).copy(relayBinding=binding,accessToken=token)
            else (legacy?:EasyWorkCredential(binding,identity.privateKey)).copy(binding=binding)
        val pin=candidates.firstOrNull { it.transportId=="lan-wss" }?.peerFingerprint
        val saved=existing?.agentConnection?.candidates.orEmpty().filter { (grantRef!=null||old?.grantRef==null)&&(it.transportId!="lan-wss"||pin==null||it.peerFingerprint==pin) }
        val merged=(candidates+saved).distinctBy { it.transportId to it.endpoint }.take(32)
        var connection=AgentConnection(scope,merged,ref,existing?.agentConnection?.preference?:existing?.migrationEasyWork?.preference?:"automatic")
        lease.checkpoint()
        easyWorkSessions!!.remove(id)
        val authorization: EasyWorkRequestHeaders?=grantRef?.let { grant->{ method,url,body->easyWorkDeviceAuthorization!!.headers(grant,binding,method,url,body) } }
        val incoming=EasyWorkRemoteSession(connection.copy(candidates=candidates,preference="automatic"),credential,{ easyWorkLogin!!.validToken(token,binding.target) },authorize=authorization,ownerContext=easyWorkMigrationContext)
        try {
            val context=incoming.request("runtime/context");lease.checkpoint();require(EasyWorkTarget.decode(context.getJSONObject("target"))==binding.target)
            if(grantRef!=null) {
                val routes=context.optJSONArray("connectionCandidates")?.objects().orEmpty();require(routes.size<=32)
                val authenticated=routes.flatMap { route->
                    require(route.getString("transportId")=="lan-wss")
                    EasyWorkPairing.directCandidates(listOf(route.getString("endpoint")),fingerprint=route.getString("peerFingerprint"))
                }
                connection=connection.copy(candidates=(authenticated+connection.candidates).distinctBy { it.transportId to it.endpoint }.take(32))
            }
        } finally { incoming.close() }
        lease.checkpoint()
        require((revisions[id]?:0L)==revision) { "连接已改变，请重试" }
        var displayName=name.trim()
        if(displayName=="EasyWork"||displayName.startsWith("EasyWork device-")) {
            candidates.firstOrNull { it.transportId=="lan-wss"&&it.peerFingerprint!=null }?.let { candidate->
                try { displayName=EasyWorkPairing.readHost(candidate.endpoint,candidate.peerFingerprint,binding.target,binding.desktopPublicKey).displayName }
                catch(cancel: CancellationException) { throw cancel } catch(_: Exception) {}
            }
        }
        lease.checkpoint()
        require((revisions[id]?:0L)==revision) { "连接已改变，请重试" }
        var client=MobileClient(id,displayName,scope,candidates.first().endpoint,false,"easywork-runtime",false,requiresReadTarget=true,agentConnection=connection)
        val credentialBody=credential.json().toString();var credentialWritten=false
        try {
            withContext(Dispatchers.IO) {EasyWorkConnectionCredentialWrites.write(store,"easywork-credential:$ref",credentialBody,lease);credentialWritten=true}
            lease.checkpoint()
            val workspace=reads.workspace(client);require((revisions[id]?:0L)==revision&&sameScope(workspace.scope,scope))
                lease.checkpoint()
            return lease.commit {
                EasyWorkConnectionCredentialWrites.committed(store,"easywork-credential:$ref",lease)
                client=client.copy(online=true,readerId=realClients.firstOrNull {it.id==id&&sameScope(it.scope,scope)}?.readerId ?: UUID.randomUUID().toString());replaceClient(client);revisions[id]=revision+1
                installWorkspaceDirectory(MobileRules.cacheKey(id,scope,null,null),workspace,observed=directoryObservation);select(client);version(targetKey);easyWorkDiscovery?.scan()
                client
            }
        } catch(failure: Exception) {
            easyWorkSessions.remove(id);if(credentialWritten)withContext(NonCancellable+Dispatchers.IO) {EasyWorkConnectionCredentialWrites.rollback(store,"easywork-credential:$ref",credentialBody,previous,lease)};throw failure
        }
    }
    fun setEasyWorkPreference(client: MobileClient,preference: String) {
        require(preference in listOf("automatic","lan-only","relay-only"))
        val imported=realClients.firstOrNull {it.id==client.id&&sameScope(it.scope,client.scope)}
        imported?.migrationEasyWork?.let {replaceClient(imported.copy(migrationEasyWork=it.withPreference(preference)));persistMetadata();return}
        require(preference in listOf("automatic","lan-only","relay-only"));val latest=realClients.firstOrNull { it.id==client.id }?:return
        val connection=latest.agentConnection?:return;replaceClient(latest.copy(agentConnection=connection.copy(preference=preference),online=false))
        val revision=(revisions[client.id]?:0)+1;revisions[client.id]=revision;persistMetadata()
        val oldWorkspace=workspaceJob.takeIf { selectedClient.id==client.id }
        val oldHistory=historyJob.takeIf { selectedClient.id==client.id }
        val oldEvents=eventJob.takeIf { selectedClient.id==client.id }
        tasks.launch {
            // Join the prior read before refreshing; its finalizer owns the loading flag.
            oldWorkspace?.cancelAndJoin();oldHistory?.cancelAndJoin();oldEvents?.cancelAndJoin()
            if(eventJob===oldEvents)eventJob=null
            easyWorkSessions?.remove(client.id)
            if(selectedClient.id==client.id&&revisions[client.id]==revision) { refresh();loadHistory() }
        }
    }
    fun renameEasyWork(client: MobileClient,name: String) {
        if(name.isBlank()||name.length>256)return
        realClients.firstOrNull { it.id==client.id&&(it.agentConnection!=null||it.migrationEasyWork!=null) }?.let { replaceClient(it.copy(name=name));persistMetadata() }
    }
    internal suspend fun updateEasyWorkCandidates(client: MobileClient,binding: EasyWorkBinding,candidates: List<AgentCandidate>,displayName: String?=null): Boolean {
        val current=realClients.firstOrNull { it.id==client.id }?:return false;val connection=current.agentConnection?:return false
        if(!sameScope(connection.target,binding.target.scope()))return false
        val revision=revisions[client.id]?:0L
        val saved=withContext(Dispatchers.IO) { storage?.read("easywork-credential:${connection.credentialRef}") }?:return false
        if(EasyWorkCredential.decode(JSONObject(saved)).binding!=binding)return false
        // Credential IO yields Main. Never publish the pre-read client/connection snapshot.
        val latest=realClients.firstOrNull {it.id==client.id}?:return false
        val live=latest.agentConnection?:return false
        if((revisions[client.id]?:0L)!=revision||!sameScope(live.target,connection.target)||live.credentialRef!=connection.credentialRef||live.preference!=connection.preference)return false
        val merged=(candidates+live.candidates).distinctBy { it.transportId to it.endpoint }.take(32)
        val refreshedName=if(latest.name=="EasyWork"||latest.name.startsWith("EasyWork device-"))displayName?:latest.name else latest.name
        if(merged!=live.candidates||refreshedName!=latest.name) { replaceClient(latest.copy(name=refreshedName,agentConnection=live.copy(candidates=merged)));persistMetadata() }
        return true
    }
    suspend fun connectDiscoveredEasyWork(host: DiscoveredEasyWorkHost,name: String?=null): MobileClient = withEasyWorkConnectionAction(this,EasyWorkConnectionInput("discovered",name?.trim()?.takeIf { it.isNotEmpty()&&it!="EasyWork" }?:host.name,host.endpoint,host.deviceId.orEmpty())) { lease->
        require(foreground);version(targetKey);lease.bindDraftRevision {draftVersions[targetKey].orEmpty()};lease.checkpoint()
        val selection=selectionRevision; val sourceKey=targetKey; val sourceVersion=version(sourceKey)
        val identity=EasyWorkIdentity.load(storage?:error("本地安全存储不可用"))
        val (binding,candidates)=EasyWorkPairing.discovered(host.endpoint,android.os.Build.MODEL,identity,host.deviceId) {
            lease.checkpoint()
            require(selectionRevision==selection && targetKey==sourceKey && version(sourceKey)==sourceVersion) { "所选目标或草稿已改变，未申请凭据" }
        }
        require(host.deviceId==null||host.deviceId==binding.target.desktopDeviceId) { "发现的电脑身份已变化" }
        require(selectionRevision==selection && targetKey==sourceKey && version(sourceKey)==sourceVersion) { "所选目标或草稿已改变，未替换连接" }
        lease.checkpoint()
        saveEasyWork(name?.trim()?.takeIf { it.isNotEmpty()&&it!="EasyWork" }?:host.name,binding,candidates)
    }
    /** A saved discovery row is selected by identity, independently of its available routes.
     * The manual-address form keeps its separate LAN lookup contract below.
     */
    suspend fun connectSavedEasyWork(clientId: String): MobileClient = withEasyWorkConnectionAction(this,EasyWorkConnectionInput("saved","","",clientId)) { lease->
        val directoryObservation=captureWorkspacePublications()
        require(foreground);version(targetKey);lease.bindDraftRevision {draftVersions[targetKey].orEmpty()};lease.checkpoint()
        val selection=selectionRevision; val sourceKey=targetKey; val sourceVersion=version(sourceKey)
        val known=realClients.firstOrNull { it.id==clientId&&it.agentConnection?.target?.agentId=="easywork" }?:error("原连接已移除")
        NativeMigrationEasyWorkGate.requireReady(known)
        // An online row opens immediately, as on iOS. Disconnected rows read the
        // same saved target using its actual candidate set and route preference.
        val snapshot=if(known.online)null else reads.workspace(known)
        require(selectionRevision==selection && targetKey==sourceKey && version(sourceKey)==sourceVersion && realClients.any { it==known }) { "所选目标、草稿或连接已改变" }
        lease.checkpoint()
        lease.commit {
            val client=if(snapshot==null)known else known.copy(online=true)
            if(snapshot!=null) {replaceClient(client);installWorkspaceDirectory(client.cacheKey(null),snapshot,observed=directoryObservation)}
            select(client);version(targetKey);client
        }
    }
    suspend fun connectKnownEasyWork(address: String): MobileClient = withEasyWorkConnectionAction(this,EasyWorkConnectionInput("known","",address,"")) { lease->
        val directoryObservation=captureWorkspacePublications()
        require(foreground);version(targetKey);lease.bindDraftRevision {draftVersions[targetKey].orEmpty()};lease.checkpoint()
        val selection=selectionRevision; val sourceKey=targetKey; val sourceVersion=version(sourceKey)
        val endpoint=CodexEndpoints.local(address)
        val known=realClients.firstOrNull { it.agentConnection?.target?.agentId=="easywork"&&it.agentConnection.candidates.any { c->c.transportId=="lan-wss"&&c.endpoint==endpoint } }?:error("首次连接请扫描电脑二维码")
        val snapshot=reads.workspace(known)
        require(selectionRevision==selection && targetKey==sourceKey && version(sourceKey)==sourceVersion && realClients.any { it==known }) { "所选目标、草稿或连接已改变" }
        lease.checkpoint()
        lease.commit {val client=known.copy(online=true);replaceClient(client);installWorkspaceDirectory(client.cacheKey(null),snapshot,observed=directoryObservation);select(client);version(targetKey);client}
    }
    fun dismissIncomingLink(presentation: String?) { if(presentation!=null&&incomingEasyWorkLink?.presentation==presentation) { incomingEasyWorkLink=null;if(hasClient) { refresh();loadHistory() } } }
    fun receiveLink(uri: android.net.Uri) {
        if(uri.scheme in listOf("easywork-host","easywork")&&uri.host=="pair") { incomingEasyWorkLink=PendingAgentLink(payload=uri.toString());selectionRevision++;workspaceJob?.cancel();historyJob?.cancel();eventJob?.cancel();historyRecoveryJob?.cancel();return }
        if(uri.scheme=="com.easyai.remote"&&uri.host=="oauth")tasks.launch { try { easyWorkLogin?.callback(uri) } catch(failure: Exception) { error=failure.message?:"登录未完成" } }
    }
    internal fun storedCredential(id: String): String = storage?.token(id).orEmpty()
    suspend fun connectKnownCodex(host: DiscoveredCodexHost, openAntigravity: Boolean = false) {
        val directoryObservation=captureWorkspacePublications()
        check(android.os.Looper.myLooper()==android.os.Looper.getMainLooper())
        check(localReady&&codexDiscoveryAllowed)
        val store=storage;val migrationVersion=migrationEpoch
        var client = realClients.firstOrNull { it.id == host.id && it.scope?.agentId == "codex" } ?: error("原连接已移除")
        val selection = selectionRevision; val sourceKey = targetKey; val sourceVersion = version(sourceKey)
        fun checkpoint() {
            check(android.os.Looper.myLooper()==android.os.Looper.getMainLooper());tasks.coroutineContext.ensureActive()
            check(localReady&&codexDiscoveryAllowed&&storage===store&&migrationEpoch==migrationVersion)
            require(selectionRevision==selection&&targetKey==sourceKey&&version(sourceKey)==sourceVersion) { "所选目标或连接已改变" }
        }
        return NativeCodexFormAction.run(tasks,migrationIo,::checkpoint) {
        if (host.reachable && client.codexDirect != null) {
            val direct = client.codexDirect!!
            val descriptor = CodexDiscoveryAPI.discoverForConnection(host.endpoint, CodexPublicSource(direct.target, direct.fingerprint, direct.routes.map { it.endpoint }))
            checkpoint()
            require(updateCodexRoute(client, host.endpoint, descriptor)) { "连接已变化，原连接已保留" }
            client = realClients.first { it.id == host.id }
        }
        val revision = revisions[host.id] ?: 0
        val snapshot = reads.workspace(client)
        checkpoint()
        require(selectionRevision == selection && targetKey == sourceKey && version(sourceKey) == sourceVersion && (revisions[host.id] ?: 0) == revision && realClients.any { it == client }) { "所选目标或连接已改变" }
        val connected = replaceClient(client.copy(online = true, authorization = snapshot.authorization ?: client.authorization, authorizationExpired = false))
        installWorkspaceDirectory(connected.cacheKey(null),snapshot,observed=directoryObservation)
        selectVerifiedClient(connected)
        if (openAntigravity || connected.isAntigravityOnly) {
            selectedClientAgents[connected.id] = "antigravity"
            persistAntigravityState()
            selectClient(connected, refreshAutomatically = true)
        }
        }
    }
    suspend fun connectCodexRelay(
        presence: RelayHostPresence,
        hostKey: String,
        confirmedFingerprint: String,
        customName: String = "",
    ): MobileClient {
        val (directoryObservation, store, prior, revision) = withContext(Dispatchers.Main.immediate) {
            val s = storage ?: error("本地安全存储不可用")
            Tuple4Relay(captureWorkspacePublications(), s, realClients.firstOrNull { it.id == presence.hostId }, revisions[presence.hostId] ?: 0)
        }
        val paired = withContext(Dispatchers.IO) {
            val identity = EasyWorkIdentity.load(store)
            RelayTransportManager.pairViaRelay(
                presence = presence,
                rawHostKey = hostKey,
                confirmedFingerprint = confirmedFingerprint,
                identity = identity,
                customName = customName,
            )
        }
        val target = paired.descriptor.target.toTargetScope()
        require(prior == null || sameScope(prior.scope, target)) { "电脑运行时身份已变化，原连接已保留" }
        require(prior?.codexDirect == null || prior.codexDirect.fingerprint == paired.descriptor.fingerprint.lowercase()) { "已配对电脑证书发生变化，原连接已保留" }
        val preservedEndpoint = prior?.endpoint?.takeIf { !MobileClient.isRelaySyntheticEndpoint(it) } ?: paired.client.endpoint
        val preservedDirect = prior?.codexDirect ?: paired.client.codexDirect
        val resolvedName = customName.trim().takeIf { it.isNotEmpty() } ?: prior?.name ?: paired.descriptor.name
        val client = paired.client.copy(
            name = resolvedName,
            endpoint = preservedEndpoint,
            readerId = prior?.readerId ?: paired.client.readerId,
            codexDirect = preservedDirect,
            storageIdentity = prior?.storageIdentity,
            authorization = paired.workspace.authorization,
            authorizationExpired = false,
        )
        withContext(Dispatchers.IO) {
            CodexConnectionVault(store).save(client, paired.deviceToken)
        }
        return withContext(Dispatchers.Main.immediate) {
            invalidatePanelNoticeCredential(presence.hostId); chatNotifications?.connectionsWillChange()
            revisions[presence.hostId] = revision + 1
            val remembered = replaceClient(client)
            installWorkspaceDirectory(remembered.cacheKey(null), paired.workspace, observed = directoryObservation)
            selectVerifiedClient(remembered)
            remembered
        }
    }
    private data class Tuple4Relay<A, B, C, D>(val a: A, val b: B, val c: C, val d: D)

    suspend fun connectCodexDiscovered(host: DiscoveredCodexHost, hostKey: String = "", customName: String? = null, expectedFingerprintPrefix: String? = null, openAntigravity: Boolean = false): MobileClient {
        val directoryObservation=captureWorkspacePublications()
        check(android.os.Looper.myLooper()==android.os.Looper.getMainLooper())
        check(localReady&&codexDiscoveryAllowed)
        val store = storage ?: error("本地安全存储不可用")
        val prior = realClients.firstOrNull { it.id == host.id }
        val revision = revisions[host.id] ?: 0
        val selection = selectionRevision; val sourceKey = targetKey; val sourceVersion = version(sourceKey)
        val migrationVersion=migrationEpoch
        fun checkpoint() {
            check(android.os.Looper.myLooper()==android.os.Looper.getMainLooper())
            tasks.coroutineContext.ensureActive()
            check(localReady&&codexDiscoveryAllowed&&storage===store&&migrationEpoch==migrationVersion)
            require((revisions[host.id] ?: 0)==revision&&selectionRevision==selection&&targetKey==sourceKey&&version(sourceKey)==sourceVersion) { "连接或所选目标已改变，原申请未重放" }
        }
        return NativeCodexFormAction.run(tasks,migrationIo,::checkpoint) {
        val identity = EasyWorkIdentity.load(store)
        val authorized = CodexDiscoveryAPI.authorize(host, identity, store, hostKey, expectedFingerprintPrefix = expectedFingerprintPrefix, checkpoint=::checkpoint) { descriptor ->
            require(prior == null || sameScope(prior.scope, descriptor.target)) { "电脑运行时身份已变化，原连接已保留" }
            require(prior?.codexDirect == null || prior.codexDirect.fingerprint == descriptor.fingerprint) { "已配对电脑证书发生变化，原连接已保留" }
            require((revisions[host.id] ?: 0) == revision && selectionRevision == selection && targetKey == sourceKey && version(sourceKey) == sourceVersion) { "连接或所选目标已改变，未申请凭据" }
        }
        checkpoint()
        val target = authorized.descriptor.target
        require(prior == null || sameScope(prior.scope, target)) { "电脑运行时身份已变化，原连接已保留" }
        require(prior?.codexDirect == null || prior.codexDirect.fingerprint == authorized.descriptor.fingerprint) { "已配对电脑证书发生变化，原连接已保留" }
        require((revisions[host.id] ?: 0) == revision && selectionRevision == selection && targetKey == sourceKey && version(sourceKey) == sourceVersion) { "连接或所选目标已改变，未替换原连接" }
        val routes = (listOf(CodexRoute(CodexEndpoints.local(host.endpoint), host.networkKind ?: "unknown")) + authorized.descriptor.routes).distinctBy { it.endpoint }.take(32)
        val resolvedName = customName?.trim()?.takeIf { it.isNotEmpty() } ?: prior?.name ?: authorized.descriptor.name
        val client = MobileClient(id=host.id, name=resolvedName, scope=target, endpoint=routes.first().endpoint,
            online=true, mode="desktop-runtime", isDemo=false, readerId=prior?.readerId ?: UUID.randomUUID().toString(), requiresReadTarget=true,
            codexDirect=PairedCodexConnection(target, authorized.descriptor.fingerprint, (routes + prior?.codexDirect?.routes.orEmpty()).distinctBy { it.endpoint }.take(32),
                com.agenthub.core.CodexRouteRules.mergeSystemEndpoints(prior?.codexDirect?.systemEndpoints.orEmpty(), authorized.descriptor.systemEndpoints, prior?.endpoint?.takeIf { address -> prior.codexDirect?.routes?.none { it.endpoint == address } != false }),
                authorized.descriptor.discoveryNetworks ?: prior?.codexDirect?.discoveryNetworks.orEmpty()),
            storageIdentity=prior?.storageIdentity, authorization = authorized.workspace.authorization, authorizationExpired = false)
        // No suspension between the final generation check, atomic credential/client publication and UI commit.
        invalidatePanelNoticeCredential(host.id);chatNotifications?.connectionsWillChange()
        CodexConnectionVault(store).save(client, authorized.token)
        revisions[host.id] = revision + 1
        val remembered = replaceClient(client)
        installWorkspaceDirectory(remembered.cacheKey(null),authorized.workspace,observed=directoryObservation)
        selectVerifiedClient(remembered); discovery?.scan()
        if (openAntigravity || remembered.isAntigravityOnly) {
            selectedClientAgents[remembered.id] = "antigravity"
            persistAntigravityState()
            selectClient(remembered, refreshAutomatically = true)
        }
        remembered
        }
    }
    suspend fun connectCodexQR(text: String, name: String): MobileClient {
        val directoryObservation=captureWorkspacePublications()
        check(android.os.Looper.myLooper()==android.os.Looper.getMainLooper())
        check(localReady&&codexDiscoveryAllowed)
        val store=storage;val migrationVersion=migrationEpoch
        val selection=selectionRevision;val sourceKey=targetKey;val sourceVersion=version(sourceKey)
        val offer = CodexDescriptor.parsePairing(text)
        require(name.length <= 256) { "客户端名称过长" }
        val prior = realClients.firstOrNull { it.id == offer.target.hostId }
        require(prior == null || sameScope(prior.scope, offer.target)) { "电脑运行时身份发生变化，原连接已保留" }
        val revision = revisions[offer.target.hostId] ?: 0
        fun checkpoint() {
            check(android.os.Looper.myLooper()==android.os.Looper.getMainLooper());tasks.coroutineContext.ensureActive()
            check(localReady&&codexDiscoveryAllowed&&storage===store&&migrationEpoch==migrationVersion)
            require(selectionRevision==selection&&targetKey==sourceKey&&version(sourceKey)==sourceVersion&&(revisions[offer.target.hostId] ?: 0)==revision) { "所选目标或连接已改变" }
        }
        return NativeCodexFormAction.run(tasks,migrationIo,::checkpoint) {
        var last: Exception = HostReadError("无法连接电脑，请检查局域网或 VPN")
        for(route in offer.routes) {
            try {
                checkpoint()
                val direct = PairedCodexConnection(offer.target, offer.fingerprint, offer.routes)
                var client = MobileClient(offer.target.hostId, name.trim().ifEmpty { offer.name }, offer.target, route.endpoint, false, "desktop-runtime", false, prior?.readerId ?: UUID.randomUUID().toString(), true, direct)
                val descriptor = NativeHostReads { "" }.connectionDescriptor(client)
                checkpoint()
                val merged = (listOf(route) + descriptor.routes + offer.routes).distinctBy { it.endpoint }.take(32)
                client = client.copy(codexDirect = direct.copy(routes = merged))
                val snapshot = NativeHostReads { offer.token!! }.workspace(client)
                checkpoint()
                val supplied = NativeHostReads { offer.token!! }.connectionRoutes(client, offer.target)
                checkpoint()
                val learnedNetworks = NativeHostReads { offer.token!! }.discoveryNetworks(client, offer.target)
                checkpoint()
                client = client.copy(codexDirect = direct.copy(routes = (merged + prior?.codexDirect?.routes.orEmpty()).distinctBy { it.endpoint }.take(32), systemEndpoints =
                    com.agenthub.core.CodexRouteRules.mergeSystemEndpoints(prior?.codexDirect?.systemEndpoints.orEmpty(), supplied, prior?.endpoint?.takeIf { address -> prior.codexDirect?.routes?.none { it.endpoint == address } != false }),
                    discoveryNetworks = learnedNetworks ?: prior?.codexDirect?.discoveryNetworks.orEmpty()))
                require(snapshot.mode == "desktop-runtime" && sameScope(snapshot.scope, offer.target)) { "电脑运行时身份不匹配" }
                require((revisions[client.id] ?: 0) == revision) { "连接已改变，请重试" }
                invalidatePanelNoticeCredential(client.id);chatNotifications?.connectionsWillChange()
                withContext(Dispatchers.IO) { storage?.setToken(client.id, offer.token!!) }
                checkpoint()
                client = client.copy(online = true)
                revisions[client.id] = revision + 1; client = replaceClient(client)
                installWorkspaceDirectory(client.cacheKey(null),snapshot,observed=directoryObservation)
                selectVerifiedClient(client); discovery?.scan(); return@run client
            } catch(cancel: CancellationException) { throw cancel }
            catch(failure: Exception) { checkpoint();last = failure }
        }
        throw last
        }
    }
    internal fun updateCodexRoute(original: MobileClient, endpoint: String, descriptor: CodexDescriptor): Boolean {
        val current = realClients.firstOrNull { it.id == original.id } ?: return false
        if(current.endpoint != original.endpoint || current.codexDirect != original.codexDirect || !sameScope(current.scope, original.scope) || !sameScope(descriptor.target, current.scope)) return false
        if(current.codexDirect != null && current.codexDirect.fingerprint != descriptor.fingerprint) return false
        val preferred=descriptor.routes.firstOrNull { it.endpoint==endpoint } ?: current.codexDirect?.routes?.firstOrNull { it.endpoint==endpoint } ?: CodexRoute(endpoint)
        val legacy = current.endpoint?.takeIf { address -> current.codexDirect?.routes?.none { it.endpoint == address } != false }
        val systems = com.agenthub.core.CodexRouteRules.mergeSystemEndpoints(current.codexDirect?.systemEndpoints.orEmpty(), descriptor.systemEndpoints, legacy)
        val directRoutes = ((if (endpoint in systems) emptyList() else listOf(preferred)) + descriptor.routes + current.codexDirect?.routes.orEmpty()).distinctBy { it.endpoint }.take(32)
        val learned = descriptor.discoveryNetworks ?: current.codexDirect?.discoveryNetworks.orEmpty()
        val direct = PairedCodexConnection(descriptor.target, descriptor.fingerprint, directRoutes, systems, learned)
        val changed=endpoint != current.endpoint || direct != current.codexDirect
        val transportChanged=endpoint != current.endpoint
        val updated=current.copy(endpoint=endpoint,codexDirect=direct)
        if(changed) {
            if(transportChanged) { invalidatePanelNoticeContext();phoneReading.lifecycle.leave();chatNotifications?.connectionsWillChange() }
            try { storage?.let { CodexConnectionVault(it).updateClient(updated) } } catch(_: Exception) { storageFailure();return false }
            // Verified address hints do not change the authenticated transport or invalidate its in-flight reply.
            if(transportChanged) revisions[current.id] = (revisions[current.id] ?: 0) + 1
        }
        replaceClient(updated); persistMetadata()
        if(transportChanged && selectedClient.id==current.id) {
            workspaceJob?.cancel();historyJob?.cancel();eventJob?.cancel();eventJob=null
            freshWorkspaces[clientKey]=false;freshHistories[targetKey]=false
            loadingTargets.remove(clientKey);historyTargets.remove(targetKey)
            refresh();loadHistory()
        }
        return true
    }
    fun removeClient(id: String) {
        val removed=realClients.firstOrNull { it.id==id } ?: return
        readingRecoveryEpoch.incrementAndGet()
        val retainedReaders=realClients.filter {it.id!=id}.toList()
        readingRecovery?.takeIf {it.enabled}?.let {cache ->
            storage?.enqueueSnapshot("reading-recovery-remove:$id",{cache.reconcile(retainedReaders)}) {storageFailure()}
        }
        invalidatePanelNoticeCredential(id);chatNotifications?.connectionsWillChange()
        // A removed private client must not be recovered from its atomic credential record after a crash.
        if(removed.agentConnection==null) try { storage?.setToken(id,"") } catch(_: Exception) { storageFailure();return }
        revisions[id] = (revisions[id] ?: 0) + 1
        connectionSuccesses.remove(removed.cacheKey(null))
        phoneReading.lifecycle.leave();attemptedPhoneReading=null
        phoneReadingAcknowledgements.values.forEach { it.cancel() };phoneReadingAcknowledgements.clear();deniedPhoneReads.clear()
        realClients.removeAll { it.id == id };antigravityWorkspaces.remove(id);selectedClientAgents.remove(id);selectedThreads.remove("antigravity:$id");newProjects.remove("antigravity:$id");expandedProjects.remove("antigravity:$id");sidebarStates.remove("antigravity:$id");persistAntigravityState();reconcilePhoneReading();chatNotifications?.updateComputers(realClients.toList());chatNotifications?.reconcile()
        if (rawSelectedClient.id == id) select(realClients.firstOrNull() ?: DemoMobileData.clients.first())
        tasks.launch(Dispatchers.IO) {
            easyWorkSessions?.remove(id)
            removed?.agentConnection?.let { storage?.remove("easywork-credential:${it.credentialRef}") }
            if(removed.agentConnection!=null) storage?.setToken(id, "")
        }
        persistMetadata()
    }
    private fun storageFailure() { tasks.launch { error = "本地保存失败，请保留当前内容并检查手机存储" } }
    private fun persistAntigravityState() {
        val context = uploadContext ?: return
        val prefs = context.getSharedPreferences("agenthub-antigravity-state-v1", android.content.Context.MODE_PRIVATE)
        val root = JSONObject()
            .put("version", 1)
            .put("selectedClientAgents", JSONObject(selectedClientAgents.toMap()))
            .put("workspaces", JSONObject(antigravityWorkspaces.mapValues { JSONObject(it.value.wire) }))
        prefs.edit().putString("state", root.toString()).apply()
    }
    private fun restoreAntigravityState(
        agentsOut: MutableMap<String, String>,
        workspacesOut: MutableMap<String, MobileWorkspace>,
    ) {
        val context = uploadContext ?: return
        val raw = context.getSharedPreferences("agenthub-antigravity-state-v1", android.content.Context.MODE_PRIVATE)
            .getString("state", null) ?: return
        runCatching {
            val root = JSONObject(raw)
            root.optJSONObject("selectedClientAgents")?.let { v ->
                v.keys().forEach { hostId -> agentsOut[hostId] = v.getString(hostId) }
            }
            root.optJSONObject("workspaces")?.let { v ->
                v.keys().forEach { hostId ->
                    workspacesOut[hostId] = HostReadCodec.workspace(v.getJSONObject(hostId).toString())
                }
            }
        }
    }
    private fun persistMetadata() {
        if (storage == null || !localReady) return
        storage.rejectInspectionMutation()
        metadataEnqueueRevision++
        storage.enqueue("metadata",metadataSnapshot()) {storageFailure()}
        persistAntigravityState()
    }
    private fun metadataSnapshot(): String {
        val json = JSONObject().put("version", 1).put("appearance", appearance).put("language",language).put("demo", demo).put("selected", rawSelectedClient.id)
            .put("clients", JSONArray(realClients.map(::encodeClient)))
            .put("drafts", JSONObject(drafts.toMap())).put("selectedThreads", JSONObject(selectedThreads.toMap()))
            .put("draftVersions",JSONObject(draftVersions.toMap())).put("attachmentImportGenerations",JSONObject(attachmentImportGenerations.toMap())).put("newProjects",JSONObject(newProjects.toMap()))
            .put("draftFiles",JSONObject(draftFiles.mapValues { JSONArray(it.value.map { f -> f.manifest.body() }) })).put("photoSources",NativePhotoOrigins.encode(draftFiles.values.flatten()))
            .put("generation",JSONObject(generation.mapValues { it.value.append(JSONObject()) })).put("replyModes",JSONObject(preferredModes.toMap()))
            .put("generationPreferences",JSONObject(generationPreferences.mapValues { it.value.append(JSONObject()) }))
            .put("dismissedReceiptFailures",JSONObject(dismissedReceiptFailures.mapValues { JSONArray(it.value.toList()) }))
            .put("expanded", JSONObject(expandedProjects.mapValues { JSONArray(it.value.toList()) }))
            .put("sidebar", JSONObject(sidebarStates.mapValues { (_,state) -> JSONObject().put("recent",state.recentExpanded).put("projects",state.projectsExpanded).put("lists",JSONArray(state.expandedLists.toList()))
                .put("pinnedSection",state.pinnedSectionExpanded).put("recentSection",state.recentSectionExpanded) }))
            .put("workspaces", JSONObject(workspaces.mapValues { JSONObject(it.value.wire) }))
        if(recentProjectIDs.isNotEmpty()) json.put("recentProjects",NativeRecentProjects.encode(recentProjectIDs.toMap()))
        return json.toString()
    }
    private fun persistHistory(key: String, client: MobileClient, thread: String, result: MobileHistory, messages: List<MobileMessage>, reuseUnchangedFragments: Boolean=false,
        readingChanged: Boolean=!reuseUnchangedFragments) {
        if (storage == null) return
        if(readingChanged)readingCheckpointVersions.getOrPut(key){ReadingCheckpointVersion()}.content.incrementAndGet()
        val snapshot=messages.toList()
        storage.enqueueSnapshot("history:$key",{ NativeHistoryCache(storage).save(key,client,thread,result,snapshot,reuseUnchangedFragments) }) { storageFailure() }
    }

    private fun loadCachedHistory(): Job? {
        val acceptanceTiming=NativeReadAcceptanceTiming.capture()
        val storage = storage ?: return null; val key = targetKey; val selection = selectionRevision
        if (histories.containsKey(key) || selectedThread.isEmpty()) return null
        historyCacheReads[key]?.second?.takeIf { it.isActive }?.let { return it }
        val owner=Any();val client=selectedClient;val thread=selectedThread
        val job=tasks.launch(start=CoroutineStart.LAZY) {
            try {
                val cached = withContext(Dispatchers.IO) {
                    val ordinary=NativeHistoryCache(storage).read(key)
                    val recovery=if(ordinary!=null&&ordinary.hostId==client.id&&ordinary.threadId==thread&&sameScope(ordinary.scope,client.scope))
                        runCatching {readingRecovery?.read(client,thread)}.getOrElse {storageFailure();null} else null
                    ordinary to recovery
                }
                val page=cached.first ?: return@launch
                if (targetKey == key && selectionRevision == selection && !histories.containsKey(key) && page.hostId == selectedClient.id && page.threadId == selectedThread && (!selectedClient.requiresReadTarget || sameScope(page.scope, selectedClient.scope))) {
                    releasePhoneReadingProof();acceptanceTiming?.record(NativeReadAcceptanceTiming.Point.CACHE_APPLYING,page.hostId,page.threadId)
                    val recovery=cached.second
                    if(recovery!=null) {
                        recovery.paging?.let {historyPaging[key]=it}
                        recovery.viewport?.let {historyViewports[key]=it;durableHistoryViewports[key]=it}
                        protectedReadingKeys.add(key)
                        readingCheckpointVersions.getOrPut(key){ReadingCheckpointVersion()}.let {it.durable.set(it.content.get())}
                    }
                    val messages=recovery?.messages ?: page.messages
                    historyViewports[key]?.let { visibleMessageLimit=com.agenthub.core.HistoryCacheRecovery.visibleLimit(it.messageLimit.toLong(),messages.size.toLong()).toInt() }
                    histories[key] = messages;invalidatePanelNoticeForHistory(key,page)
                    historyPages[key] =if(recovery!=null)page.copy(messages=messages,nextCursor=recovery.paging?.nextCursor,
                        historyRevision=recovery.paging?.revision,windowed=recovery.paging?.windowed ?: false) else page
                }
            } catch (cancel: CancellationException) { throw cancel }
            catch (_: Exception) { if (targetKey == key) error = "本地缓存无法读取，原缓存已保留" }
            catch (_: OutOfMemoryError) { if(targetKey == key) error = "本地缓存内存不足，原缓存已保留" }
            finally { if(historyCacheReads[key]?.first===owner)historyCacheReads.remove(key) }
        }
        historyCacheReads[key]=owner to job;job.start();return job
    }
    fun retryLocalRecovery() { if(localRecoveryRequired&&!restoring) restore() }
    fun restore()=restoreUsingGeneration(null)
    private fun restoreUsingGeneration(preparedGeneration: Long?) {
        if(migrationPaused)return
        invalidatePanelNoticeContext();chatNotifications?.connectionsWillChange()
        val storage=storage ?: return
        if(restoreJob?.isActive==true) return
        readingRecoveryEpoch.incrementAndGet()
        voiceSettings.pausePreferences();voice?.suspendRecording();questionVoice?.suspendRecording();stopPhoneReadingDirectory();phoneReadingEpoch++;phoneReading.reset();phoneReadingProof=null;phoneReadingFingerprint.clear();attemptedPhoneReading=null;cachedPhoneReading=null;phoneWorkspaceHead=null
        phoneReadingAcknowledgements.values.forEach { it.cancel() };phoneReadingAcknowledgements.clear();deniedPhoneReads.clear()
        restoring=true;localRecoveryAllowsAttachmentStaging=false
        check(!storage.localInspectionOnly || preparedGeneration==null)
        if(storage.localInspectionOnly)foreground=false
        val generation=preparedGeneration ?: storage.beginRestore()
        restoreJob=tasks.launch {
            var authenticatedParentRead=false
            try {
                aiSharing.restore()
                val applyState=withContext(Dispatchers.IO) {
                    val raw=storage.read("metadata")
                    authenticatedParentRead=raw!=null
                    val json=raw?.let(::JSONObject)
                    val privateClients=CodexConnectionVault(storage).clients()
                    val realClients=mutableListOf<MobileClient>()
                    var appearance="system";var language="system";var demo=false
                    var selectedClient=DemoMobileData.clients.first()
                    val drafts=this@MobileSession.drafts.toMutableMap().apply { clear() }
                    val draftVersions=this@MobileSession.draftVersions.toMutableMap().apply { clear() }
                    val newProjects=this@MobileSession.newProjects.toMutableMap().apply { clear() }
                    val recentProjectIDs=mutableMapOf<String,List<String>>()
                    val draftFiles=this@MobileSession.draftFiles.toMutableMap().apply { clear() }
                    val attachmentImportGenerations=this@MobileSession.attachmentImportGenerations.toMutableMap().apply { clear() }
                    val generation=this@MobileSession.generation.toMutableMap().apply { clear() }
                    val generationPreferences=this@MobileSession.generationPreferences.toMutableMap().apply { clear() }
                    val dismissedReceiptFailures=this@MobileSession.dismissedReceiptFailures.toMutableMap().apply { clear() }
                    val preferredModes=this@MobileSession.preferredModes.toMutableMap().apply { clear() }
                    val selectedThreads=this@MobileSession.selectedThreads.toMutableMap().apply { clear() }
                    val expandedProjects=this@MobileSession.expandedProjects.toMutableMap().apply { clear() }
                    val sidebarStates=this@MobileSession.sidebarStates.toMutableMap().apply { clear() }
                    val antigravityAgents=this@MobileSession.selectedClientAgents.toMutableMap().apply { clear() }
                    val antigravityWorkspaces=this@MobileSession.antigravityWorkspaces.toMutableMap().apply { clear() }
                    restoreAntigravityState(antigravityAgents, antigravityWorkspaces)
                    val workspaces=this@MobileSession.workspaces.toMutableMap().apply { clear() }
                    val historyPaging=mutableMapOf<String,NativeHistoryPagingCheckpoint>()
                    val historyViewports=mutableMapOf<String,NativeHistoryViewportBookmark>()
                    if (json != null) {
                        require(json.getInt("version") == 1)
                        val storageKeys=listOf("drafts","draftVersions","draftFiles","attachmentImportGenerations","selectedThreads","newProjects","generation","generationPreferences","replyModes","dismissedReceiptFailures","expanded","sidebar","workspaces","historyPaging","historyViewports").flatMap { field -> json.optJSONObject(field)?.keys()?.asSequence()?.toList().orEmpty() }.distinct()
                        realClients.clear(); realClients.addAll(json.getJSONArray("clients").objects().map(::decodeClient).map { it.copy(online = false, storageIdentity=it.storageIdentity?.withKeys(storageKeys)) })
                        appearance = json.getString("appearance");language=NativeAppLanguage.from(json.optString("language","system")).value; demo = json.getBoolean("demo")
                        json.getJSONObject("drafts").let { v -> v.keys().forEach { drafts[it] = v.getString(it) } }
                        json.optJSONObject("draftVersions")?.let { v -> v.keys().forEach { draftVersions[it]=v.getString(it) } }
                        json.optJSONObject("attachmentImportGenerations")?.let { v -> v.keys().forEach { attachmentImportGenerations[it]=v.getString(it) } }
                        json.optJSONObject("newProjects")?.let { v -> v.keys().forEach { newProjects[it]=v.optional(it) } }
                        recentProjectIDs.putAll(NativeRecentProjects.read(json))
                        json.optJSONObject("historyPaging")?.let { v -> v.keys().forEach { key -> v.optJSONObject(key)?.let(NativeHistoryPagingCheckpoint::decode)?.let { historyPaging[key]=it } } }
                        json.optJSONObject("historyViewports")?.let { v -> v.keys().forEach { key -> v.optJSONObject(key)?.let(NativeHistoryViewportBookmark::decode)?.let { historyViewports[key]=it } } }
                        json.optJSONObject("draftFiles")?.let { v -> v.keys().forEach { key -> draftFiles[key]=v.getJSONArray(key).objects().map { f -> NativePhotoOrigins.attach(LocalDraftFile(CreationFile(f.getString("id"),f.getString("name"),f.getString("mediaType"),f.getLong("sizeBytes"),f.getString("sha256"))),json.optJSONObject("photoSources")) } } }
                        NativePhotoOrigins.validate(json.optJSONObject("photoSources"),draftFiles.values.flatten())
                        json.optJSONObject("generation")?.let { v -> v.keys().forEach { key -> val s=v.getJSONObject(key); generation[key]=GenerationSettings(s.optional("model"),s.optional("effort"),s.optional("permissionMode"),s.optional("speed"),s.optional("collaborationMode")) } }
                        json.optJSONObject("generationPreferences")?.let { v -> v.keys().forEach { key -> val g=v.getJSONObject(key); generationPreferences[key]=GenerationSettings(g.optional("model"),g.optional("effort"),g.optional("permissionMode"),g.optional("speed")) } }
                        json.optJSONObject("dismissedReceiptFailures")?.let { v -> v.keys().forEach { key -> dismissedReceiptFailures[key]=v.getJSONArray(key).strings().toSet() } }
                        json.optJSONObject("replyModes")?.let { v -> v.keys().forEach { preferredModes[it]=v.getString(it) } }
                        json.getJSONObject("selectedThreads").let { v -> v.keys().forEach { selectedThreads[it] = v.getString(it) } }
                        json.getJSONObject("expanded").let { v -> v.keys().forEach { expandedProjects[it] = v.getJSONArray(it).strings().toSet() } }
                        json.optJSONObject("sidebar")?.let { v -> v.keys().forEach { key -> val state=v.getJSONObject(key); sidebarStates[key]=SidebarDisplayState(state.getBoolean("recent"),state.getBoolean("projects"),state.getJSONArray("lists").strings().toSet(),
                            state.optBoolean("pinnedSection",true),state.optBoolean("recentSection",true)) } }
                        json.getJSONObject("workspaces").let { v -> v.keys().forEach { workspaces[it] = MobileSnapshotCodec.workspace(v.getJSONObject(it).toString()) } }
                        selectedClient = (realClients+if(demo) DemoMobileData.clients else emptyList()).firstOrNull { it.id == json.getString("selected") } ?: (realClients+if(demo) DemoMobileData.clients else emptyList()).firstOrNull() ?: DemoMobileData.clients.first()
                    }
                    // The credential and verified client survive even if the later ordinary metadata write never ran.
                    privateClients.forEach { verified ->
                        val index=realClients.indexOfFirst { it.id==verified.id }
                        if(index<0) realClients.add(verified.copy(online=false)) else {
                            val prior=realClients[index]
                            require(sameScope(prior.scope,verified.scope) && (prior.codexDirect==null || prior.codexDirect.fingerprint==verified.codexDirect?.fingerprint))
                            // Connection+credential are authoritative together; newer UI name/storage choices remain ordinary metadata.
                            realClients[index]=prior.copy(scope=verified.scope,endpoint=verified.endpoint,codexDirect=verified.codexDirect,
                                mode=verified.mode,isDemo=false,online=false,requiresReadTarget=true,readerId=prior.readerId ?: verified.readerId)
                        }
                    }
                    if (json == null && privateClients.isNotEmpty()) selectedClient = realClients.first()
                    else realClients.firstOrNull { it.id==selectedClient.id }?.let { selectedClient=it }

                    val publish: ()->Unit = {
                        this@MobileSession.realClients.apply { clear();addAll(realClients) }
                        this@MobileSession.appearance=appearance;this@MobileSession.language=language;this@MobileSession.demo=demo
                        this@MobileSession.drafts.apply { clear();putAll(drafts) }
                        this@MobileSession.draftVersions.apply { clear();putAll(draftVersions) }
                        this@MobileSession.newProjects.apply { clear();putAll(newProjects) }
                        this@MobileSession.recentProjectIDs.apply { clear();putAll(recentProjectIDs) }
                        this@MobileSession.draftFiles.apply { clear();putAll(draftFiles) }
                        this@MobileSession.attachmentImportGenerations.apply { clear();putAll(attachmentImportGenerations) }
                        this@MobileSession.generation.apply { clear();putAll(generation) }
                        this@MobileSession.generationPreferences.apply { clear();putAll(generationPreferences) }
                        this@MobileSession.dismissedReceiptFailures.apply { clear();putAll(dismissedReceiptFailures) }
                        this@MobileSession.preferredModes.apply { clear();putAll(preferredModes) }
                        this@MobileSession.selectedThreads.apply { clear();putAll(selectedThreads) }
                        this@MobileSession.expandedProjects.apply { clear();putAll(expandedProjects) }
                        this@MobileSession.sidebarStates.apply { clear();putAll(sidebarStates) }
                        this@MobileSession.workspaces.apply { clear();putAll(workspaces) }
                        this@MobileSession.historyPaging.apply { clear();putAll(historyPaging) }
                        this@MobileSession.historyViewports.apply { clear();putAll(historyViewports) }
                        durableHistoryViewports.apply { clear();putAll(historyViewports) }
                        restoredPagingKeys.clear()
                        this@MobileSession.selectedClientAgents.apply { clear();putAll(antigravityAgents) }
                        this@MobileSession.antigravityWorkspaces.apply { clear();putAll(antigravityWorkspaces) }
                        this@MobileSession.rawSelectedClient=selectedClient
                    }
                    publish
                }
                // Publication and write authorization happen only after the complete snapshot and vault decode.
                if(preparedGeneration!=null) {
                    val permit=withContext(Dispatchers.IO){storage.prepareRestorePublication(generation)}
                    storage.finishPreparedRestore(permit,applyState)
                } else storage.finishRestore(generation,applyState)
                // Inspect the disk carrier before initializing legacy nil readers. A failed
                // invalidation cannot be hidden by stamping the same derived identity again.
                if(readingRecovery?.enabled==true) {
                    try {
                        val original=realClients.toList()
                        withContext(Dispatchers.IO){readingRecovery.reconcile(original)}
                        val stamped=original.map {if(!it.isDemo&&it.migrationEasyWork==null&&it.scope!=null&&it.readerId.isNullOrEmpty())it.copy(readerId=UUID.randomUUID().toString()) else it}
                        if(stamped!=original) {
                            realClients.clear();realClients.addAll(stamped)
                            stamped.firstOrNull {it.id==rawSelectedClient.id}?.let {rawSelectedClient=it}
                            val metadata=metadataSnapshot()
                            withContext(Dispatchers.IO){storage.write("metadata",metadata);check(storage.read("metadata")==metadata)}
                        }
                    } catch(_:Exception) {readingRecovery.disable();storageFailure()}
                }
                localRecoveryRequired=false;error=null
            } catch (cancel: CancellationException) { localRecoveryRequired=true;throw cancel }
            catch (failure: Exception) {
                // Known authenticated-data format failures can still seal an original
                // result in its independent journal. Crypto/I/O failures retain the
                // original OS callback until a successful explicit parent retry.
                localRecoveryAllowsAttachmentStaging=authenticatedParentRead&&(failure is org.json.JSONException||failure is IllegalArgumentException)
                localRecoveryRequired=true;error="本地连接与缓存无法读取，原文件已保留"
            }
            finally { restoring=false;if(migrationReadingRestoreOwner==null)resumeRestoredRuntime() }
            if (!storage.localInspectionOnly && preparedGeneration==null && localReady && hasClient && !selectedClient.isDemo) { loadCachedHistory();refresh();loadHistory();loadOperations() }
        }
    }
    private fun resumeRestoredRuntime() {
        if(storage?.localInspectionOnly==false)uploadJobs?.let {center->tasks.launch {
            try {center.restore()}catch(_:Exception) {/* Center exposes a fixed local recovery error; no network/reset. */}
        }}
        val store=storage ?: return
        if(!store.localInspectionOnly) {
            chatNotifications?.languageChanged(language);synchronizeReadingPresentation();reconcilePhoneReading()
            chatNotifications?.updateComputers(realClients.toList());chatNotifications?.reconcile()
            if(localReady && foreground)voiceSettings.resumePreferences()
        }
    }
    internal val localInspectionQuiescent get()=storage?.localInspectionOnly==true&&!foreground&&!restoring&&chatNotifications==null
    internal suspend fun closeLocalInspection() {check(storage?.localInspectionOnly==true);tasks.coroutineContext[Job]?.cancelAndJoin();storage.retireWriter()}
    internal fun resetAcceptance(reader: HostReads? = null,commandProvider: CodexCommands? = null,
        acceptanceEasyWorkPorts: Pair<HostReads,CodexCommands>?=null) {
        check(!freshQ04ReplyFenceBound) {"Fresh Q04 cannot replace its bound original provider flow"}
        if(acceptanceEasyWorkPorts!=null)check(BuildConfig.DEBUG&&BuildConfig.APPLICATION_ID=="com.easyai.agenthub.android.acceptance"&&reader!=null&&commandProvider!=null)
        invalidatePanelNoticeContext();panelBlockedCredentialRevisions.clear()
        chatNotifications?.dispose();chatNotifications=null
        voiceSettings.pausePreferences();voice?.cancel();questionVoice?.cancel();questionVoiceKey=null
        stopPhoneReadingDirectory();phoneReadingEpoch++;phoneReading.reset();phoneReadingProof=null;phoneReadingFingerprint.clear();phoneReadingAcknowledgements.clear();deniedPhoneReads.clear();phoneReadingAcknowledgementOwners.clear();attemptedPhoneReading=null;cachedPhoneReading=null;phoneWorkspaceHead=null;phoneReadingRetry++;phoneReadingUncovered=false
        workspaceManagementRevisions.clear();workspaceArchiveBusy.clear();chatActionBusy.clear();locatedChatSearch=null;pendingChatSearch=null
        recentProjectIDs.clear()
        aiSharing.clearAcceptance();aiSharingRequest=null
        readingRecoveryEpoch.incrementAndGet();protectedReadingKeys.clear();readingCheckpointVersions.clear();desktopSuggestionReader.clear();suggestionReadAhead.cancel();suggestionSurfaceOwner=null;suggestionSurfaceInteractive=false;suggestionNeedsFreshHistory=false;suggestionUndo=null;textRevisions.clear();handledSuggestions.clear();clientNavigationRevision++;tasks.coroutineContext.cancelChildren(); pagedSelections.clear(); historyPaging.clear(); historyViewports.clear(); durableHistoryViewports.clear(); restoredPagingKeys.clear(); historyCacheReads.clear(); realClients.clear(); selectedThreads.clear(); drafts.clear(); histories.clear(); historyPages.clear(); runs.clear(); workspaces.clear(); loadingTargets.clear(); manualWorkspaceLanes.clear(); workspaceRequests.clear(); workspaceApplied.clear(); historyTargets.clear(); expandedProjects.clear(); sidebarStates.clear(); revisions.clear()
        selectedClientAgents.clear(); antigravityWorkspaces.clear(); rawSelectedClient = DemoMobileData.clients.first(); selectionRevision++; visibleMessageLimit = ReadingPolicy.initialMessageLimit().toInt(); revealedEarlier = false
        // Existing native fixtures own Chinese app copy; language tests explicitly override it.
        demo = false; appearance = "system";language="zh-Hans"; restoring = false; localRecoveryRequired=false;localRecoveryAllowsAttachmentStaging=false; error = null
        providers=if(acceptanceEasyWorkPorts==null)registry(reader,commandProvider)else
            AgentRegistry(checkNotNull(reader),checkNotNull(commandProvider)).apply {
                register("easywork",acceptanceEasyWorkPorts.first,acceptanceEasyWorkPorts.second)
                if(reader is AntigravityReadTransport && commandProvider is AntigravityWriteTransport) {
                    val antigravity=AntigravityAgentClient(reader,commandProvider)
                    register("antigravity",antigravity,antigravity)
                }
            }
        reads=providers
        queueActionOwners.clear();replyRecordQueryOwners.clear();replyRecordQueryErrors.clear();busyOwners.clear(); busyCommands.clear(); freshWorkspaces.clear(); freshHistories.clear();attachmentPreparation.reset();attachmentImportGenerations.clear(); draftVersions.clear(); draftFiles.clear(); generation.clear(); generationPreferences.clear(); dismissedReceiptFailures.clear(); modelErrors.clear(); preferredModes.clear(); newProjects.clear(); operations.clear(); preparingCreationMessages.clear(); creationMessageCache=null; pendingCreationWait=null; busyTargets.clear(); stoppingTargets.clear(); answeringTargets.clear(); modelsByClient.clear(); foreground=true
        commands=providers; execution=storage?.let { NativeCodexFlow(it,reads,commands).apply { confirmedReplyReads=::confirmedReplyReads } }; eventJob=null;eventReadOwner=null;historyRecoveryJob=null;networkRecoveryJob=null;networkReadPath=null
        observingOperations.clear();connectionSuccesses.clear();learnedDiscoveryNetworkKeys.clear();connectionReadFailures.clear();conversationSyncIssues.clear();conversationSnapshotRevisions.clear();usefulConversationProgress.clear();historyRecoveryIdentity=null;readyHistorySelection=null;loadedHistorySelections.clear()
        forkNavigation.clear();forkOptions.clear();forkOptionErrors.clear();forkOptionsLoading.clear();forkRequests.clear();presentationTargetKey=targetKey
    }
    internal fun installAcceptanceHistory(messages: List<MobileMessage>, cursor: String? = null) { histories[targetKey] = messages; visibleMessageLimit = ReadingPolicy.initialMessageLimit().toInt(); revealedEarlier = false;presentationTargetKey=targetKey }
    internal fun installAcceptanceClient(client: MobileClient) { realClients.removeAll { it.id == client.id }; realClients.add(client) }
}

internal fun encodeClient(client: MobileClient) = JSONObject().put("id", client.id).put("name", client.name).put("endpoint", client.endpoint).put("requiresReadTarget", client.requiresReadTarget).put("codexDirect", client.codexDirect?.let(::encodeCodexDirect)).put("agentConnection",client.agentConnection?.json()).put("migrationEasyWork",client.migrationEasyWork?.json())
    .put("storageIdentity",client.storageIdentity?.json() ?: JSONObject.NULL).put("mode", client.mode).put("readerId", client.readerId).put("scope", client.scope?.let { s -> JSONObject().put("agentId", s.agentId).put("hostId", s.hostId).put("workspaceId", s.workspaceId).put("runtimeId", s.runtimeId).apply { if (s.accountAuthority != null) put("account", JSONObject().put("authority", s.accountAuthority).put("subject", s.accountSubject)) } })
    .put("authorization", client.authorization?.json() ?: JSONObject.NULL)
    .put("authorizationExpired", client.authorizationExpired)
    .apply { client.relayRoute?.let { put("relayRoute", it.toJson()) } }
internal fun decodeClient(json: JSONObject) = MobileClient(json.getString("id"), json.getString("name"), HostReadCodec.target(json.optJSONObject("scope")), json.getString("endpoint"), false, json.getString("mode"), false, json.optional("readerId"), json.optBoolean("requiresReadTarget"), json.optJSONObject("codexDirect")?.let { decodeCodexDirect(it, allowEmptyRoutes = json.optJSONObject("relayRoute") != null) },agentConnection=json.optJSONObject("agentConnection")?.let(AgentConnection::decode),migrationEasyWork=json.optJSONObject("migrationEasyWork")?.let(MigratedEasyWorkConnection::decode),storageIdentity=json.optJSONObject("storageIdentity")?.let(MobileStorageIdentity::decode) ?: if(json.has("storageIdentity")) null else HostReadCodec.target(json.optJSONObject("scope"))?.takeIf { it.agentId=="codex" }?.let { MobileStorageIdentity(it,emptyList()) }, relayRoute = json.optJSONObject("relayRoute")?.let(RelayPeerRoute::fromJson), authorization = json.optJSONObject("authorization")?.let(ClientAuthorizationInfo::decode), authorizationExpired = json.optBoolean("authorizationExpired", false)).also { require(it.codexDirect == null || sameScope(it.scope, it.codexDirect.target));require(it.agentConnection==null||sameScope(it.scope,it.agentConnection.target));NativeMigrationEasyWorkGate.validate(it) }
internal fun encodeWorkspace(w: MobileWorkspace) = MobileWorkspaceMetadata.encode(w)
internal fun encodeMessage(m: MobileMessage) = JSONObject().put("id", m.id).put("role", m.role).put("text", m.text).put("status", m.status).put("kind", m.kind).put("detail", m.detail).put("runId", m.runId).put("replyPhase", m.replyPhase).put("replyMessageId", m.replyMessageId).put("files", JSONArray(m.files)).put("blocks", m.blocks?.let(::JSONArray)).put("attachments", JSONArray(m.attachments.map { f -> JSONObject().put("id", f.id).put("name", f.name).put("mediaType", f.mediaType).put("sizeBytes", f.sizeBytes).put("hostId", f.hostId).put("threadId", f.threadId).put("sha256", f.sha256).put("resourceId",f.resourceId) })).apply { m.createdAt?.let { put("createdAt", it) } }

object DemoMobileData {
    val clients = listOf(MobileClient("demo-mac", "我的 MacBook", online = true), MobileClient("demo-pc", "办公电脑", online = true), MobileClient("demo-home", "家里的 Mac"))
    val projects = listOf(MobileProject("mobile", "demo-mac", "Agent Hub", emptyList()), MobileProject("api", "demo-mac", "api-service", emptyList()), MobileProject("design", "demo-mac", "design-system", emptyList()), MobileProject("web", "demo-pc", "web-studio", emptyList()))
    val threads = listOf("设计移动端导航", "梳理设备配对流程", "优化查询性能", "统一组件间距", "核对审批流程", "补齐安卓页面", "验收长列表").mapIndexed { index, title -> MobileThread(if (index == 0) "demo-chat" else "demo-thread-$index", "demo-mac", title, if (index == 4) "waiting-for-approval" else "idle", if (index < 2) "mobile" else if (index == 2) "api" else "design", unread = index == 3) } + MobileThread("demo-chat", "demo-pc", "设计网页布局", "idle", "web")
    val messages = listOf(MobileMessage("demo-user", "user", "照着 ChatGPT APP 来做界面，右上角能切换不同的 Codex 客户端。"),
        MobileMessage("demo-assistant", "assistant", "可以，我们保留熟悉的聊天结构。\n\n1. 左侧栏：选择项目、继续对话或新建对话。\n2. 聊天区：保留清晰的消息排版和底部输入框。\n3. 右上角：切换任务所在的 Agent 客户端。\n\n当前对话属于 Agent Hub。", "completed"))
}
