package com.agenthub.android

import androidx.compose.foundation.*
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.*
import androidx.compose.foundation.shape.*
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.platform.LocalSoftwareKeyboardController
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.*
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.agenthub.core.WorkspaceSidebarRules
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive

@OptIn(ExperimentalMaterial3Api::class)
@Composable internal fun Sidebar(session: MobileSession,close: () -> Unit,clients: () -> Unit,newChat: () -> Unit,settings: () -> Unit,addProject: ()->Unit={},fileTransfers: ()->Unit={},scheduledTasks: ()->Unit={},active: Boolean=true) {
    val colors=MaterialTheme.colorScheme
    val clock = remember { mutableLongStateOf(System.currentTimeMillis()) }
    LaunchedEffect(active) {
        while (active && isActive) {
            clock.longValue = System.currentTimeMillis()
            delay(30_000)
        }
    }
    var searchVisible by remember { mutableStateOf(false) }
    val display=session.sidebarDisplay
    val query=session.search
    val searching=query.isNotEmpty()
    val list=rememberLazyListState()
    val focus=LocalFocusManager.current
    val keyboard=LocalSoftwareKeyboardController.current
    val view=LocalView.current
    val nativeKeyboard=remember(view) { androidx.core.view.SoftwareKeyboardControllerCompat(view) }
    val searchFocus=remember { FocusRequester() }
    val resultsFocus=remember { FocusRequester() }
    fun finishSearchEditing() {
        if(active)resultsFocus.requestFocus()
        keyboard?.hide();nativeKeyboard.hide()
    }
    LaunchedEffect(active) { if(active&&searchVisible)finishSearchEditing() }
    val client=session.selectedClient
    LaunchedEffect(active,client.id,client.scope) {
        if(active&&!client.isDemo) {
            delay(220)
            while(isActive) { session.refreshSidebarDirectory()?.join();delay(3_000) }
        }
    }
    val source=if(session.hasClient)clientSourceText(client) else productText("尚未连接客户端")
    val connection=if(session.hasClient)clientConnectionText(client) else productText("未连接")
    val switchDescription=if(session.isAntigravityActive) productText("切换客户端，Antigravity，%@，%@",if(session.hasClient)client.name else productText("未连接"),source)
        else productText("切换客户端，%@，%@",if(session.hasClient)client.name else productText("未连接"),source)
    val threads=session.threads
    val projects=session.projects
    val scopeKey=session.workspaceKey(client)
    val order=remember(scopeKey,client.cacheKey(null),threads,projects,session.workspace?.pinnedThreadIds,session.workspace?.sidebar) {
        mobileSidebarOrder(client,threads,projects,session.workspace)
    }
    val byThread=remember(scopeKey,threads) { threads.filter { it.hostId==client.id }.distinctBy { it.id }.associateBy { it.id } }
    val byProject=remember(scopeKey,projects) { projects.filter { it.hostId==client.id }.distinctBy { it.id }.associateBy { it.id } }
    val children=remember(order,byThread) { order.projectThreads.associate { it.projectId to it.threadIds.mapNotNull(byThread::get) } }
    fun matches(text: String)=!searching||text.contains(query,ignoreCase=true)
    fun projectMatches(project: MobileProject)=matches(project.name)||children[project.id].orEmpty().any { matches(it.title) }
    fun projectChildren(project: MobileProject)=children[project.id].orEmpty().filter { matches(it.title)||matches(project.name) }
    val pinned=order.pinned.filter { item -> if(item.kind=="thread")byThread[item.id]?.let { matches(it.title) }==true else byProject[item.id]?.let(::projectMatches)==true }
    val recent=order.recentThreadIds.mapNotNull(byThread::get).filter { matches(it.title) }
    val folders=order.projectIds.mapNotNull(byProject::get).filter(::projectMatches)
    val pendingFolders=order.pendingProjectIds.mapNotNull(byProject::get).filter(::projectMatches)
    Column(Modifier.fillMaxSize().background(colors.surface).padding(horizontal=10.dp).testTag("sidebar")) {
        Row(verticalAlignment=Alignment.CenterVertically) {
            Column(Modifier.weight(1f).heightIn(min=48.dp).padding(start=9.dp).testTag("sidebar-client-switch")
                .semantics { role=Role.Button;contentDescription=switchDescription;stateDescription=connection }
                .clickable(onClick=clients)) {
                Row(verticalAlignment=Alignment.CenterVertically) {
                    Text(if(session.hasClient) session.selectedClient.name else "Agent Hub",Modifier.weight(1f,fill=false),fontSize=20.sp,fontWeight=FontWeight.SemiBold,maxLines=1,overflow=androidx.compose.ui.text.style.TextOverflow.Ellipsis)
                    Spacer(Modifier.width(6.dp));ProductIcon("down",Modifier.size(12.dp),colors.onSurfaceVariant)
                }
                Text(source,fontSize=11.sp,color=colors.onSurfaceVariant)
            }
            IconAction("search",productText("搜索项目和对话"),"sidebar-search-toggle") {
                searchVisible=!searchVisible
                if(!searchVisible) { session.search="";focus.clearFocus();keyboard?.hide() }
            }
        }
        if(searchVisible) {
            Row(Modifier.fillMaxWidth().heightIn(min=48.dp).clip(RoundedCornerShape(12.dp)).background(colors.background).padding(start=12.dp),verticalAlignment=Alignment.CenterVertically) {
                ProductIcon("search",Modifier.size(18.dp),colors.onSurfaceVariant)
                BasicTextField(session.search,{ session.search=it },Modifier.weight(1f).padding(start=8.dp,top=12.dp,bottom=12.dp).focusRequester(searchFocus).testTag("sidebar-search"),singleLine=true,enabled=active,
                    keyboardOptions=KeyboardOptions(imeAction=ImeAction.Search),keyboardActions=KeyboardActions(onSearch={ finishSearchEditing() }),
                    textStyle=androidx.compose.ui.text.TextStyle(color=colors.onSurface,fontSize=17.sp),decorationBox={ inner -> if(session.search.isEmpty()) Text(productText("搜索项目和对话"),fontSize=17.sp,color=colors.onSurfaceVariant);inner() })
                if(searching)IconAction("close",productText("清除搜索"),"sidebar-search-clear") { session.search="" }
            }
            LaunchedEffect(Unit) { if(active)searchFocus.requestFocus() }
        }
        TextButton(onClick=newChat,enabled=session.hasClient&&!session.restoring,modifier=Modifier.fillMaxWidth().testTag("sidebar-new")) { ProductIcon("new");Spacer(Modifier.width(8.dp));Text(productText("新聊天"),Modifier.weight(1f),color=colors.onSurface) }
        if(!client.isDemo&&session.hasClient)TextButton(onClick=scheduledTasks,enabled=active,
            modifier=Modifier.fillMaxWidth().heightIn(min=48.dp).testTag("sidebar-scheduled-tasks")) {
            ProductIcon("history");Spacer(Modifier.width(8.dp));Text(productText("定时任务"),Modifier.weight(1f),color=colors.onSurface)
        }
        if(!client.isDemo)TextButton(onClick=fileTransfers,enabled=active&&session.canOpenComputerFiles,
            modifier=Modifier.fillMaxWidth().heightIn(min=48.dp).testTag("sidebar-file-transfers")) {
            ProductIcon("file-transfer");Spacer(Modifier.width(8.dp));Text(productText("文件互传"),Modifier.weight(1f),color=colors.onSurface)
        }
        androidx.compose.material3.pulltorefresh.PullToRefreshBox(isRefreshing=session.loading,onRefresh={ session.refresh(userInitiated=true) },modifier=Modifier.weight(1f).fillMaxWidth().testTag("sidebar-refresh")) {
            LazyColumn(Modifier.fillMaxSize().focusRequester(resultsFocus).focusable(enabled=active).testTag("sidebar-list"),state=list) {
                if(pinned.isNotEmpty()) {
                    val expanded=WorkspaceSidebarRules.expanded(display.pinnedSectionExpanded,searching)
                    item(key="pinned-section") { SidebarSection(productText("置顶"),expanded,!searching,"sidebar-pinned-toggle",session::toggleSidebarPinnedSection) }
                    if(expanded)pinned.forEach { pin ->
                        if(pin.kind=="thread")item(key="pinned-thread-${pin.id}") { ThreadRow(byThread.getValue(pin.id),session,"pinned-thread",close,active,clock) }
                        else sidebarProjectRows(byProject.getValue(pin.id),projectChildren(byProject.getValue(pin.id)),session,searching,close,active,clock)
                    }
                }
                if(recent.isNotEmpty()) {
                    val expanded=WorkspaceSidebarRules.expanded(display.recentSectionExpanded,searching)
                    item(key="recent-section") { SidebarSection(productText("最近"),expanded,!searching,"sidebar-recent-toggle",session::toggleSidebarRecentSection) }
                    if(expanded) {
                        val visible=WorkspaceSidebarRules.visibleIds(recent.map { it.id },display.recentExpanded,searching)
                        items(visible,key={ "recent-$it" }) { ThreadRow(byThread.getValue(it),session,"recent-thread",close,active,clock) }
                        if(!searching&&recent.size>5)item { TextButton(onClick=session::toggleSidebarRecent,modifier=Modifier.testTag("sidebar-more-recent")) { Text(productText(if(display.recentExpanded) "收起显示" else "展开显示"),color=colors.onSurfaceVariant) } }
                    }
                }
                if(folders.isNotEmpty()||session.canCreateProject) {
                    val expanded=WorkspaceSidebarRules.expanded(display.projectsExpanded,searching)
                    item(key="projects-section") { Row(Modifier.fillMaxWidth(),verticalAlignment=Alignment.CenterVertically) {
                        Box(Modifier.weight(1f)) { SidebarSection(productText("项目"),expanded,!searching,"sidebar-projects-toggle",session::toggleSidebarProjects) }
                        if(session.canCreateProject)IconAction("plus","添加项目","add-project",onClick=addProject)
                    } }
                    if(expanded)folders.forEach { project -> sidebarProjectRows(project,projectChildren(project),session,searching,close,active,clock) }
                }
                if(pendingFolders.isNotEmpty()) {
                    item(key="pending-projects-section") { Text(productText("待同步项目"),Modifier.padding(start=9.dp,top=12.dp).testTag("sidebar-pending-projects"),fontSize=12.sp,color=colors.onSurfaceVariant) }
                    pendingFolders.forEach { project -> sidebarProjectRows(project,projectChildren(project),session,searching,close,active,clock) }
                }
                if(folders.isEmpty()&&pendingFolders.isEmpty()&&recent.isEmpty()&&pinned.isEmpty())item { Text(productText(if(!searching) "还没有项目或对话" else "没有找到相关内容"),Modifier.padding(vertical=24.dp,horizontal=9.dp),fontSize=14.sp,color=colors.onSurfaceVariant) }
                if(session.workspace?.nextProjectCursor!=null||session.workspace?.nextThreadCursor!=null)item { TextButton(onClick={ session.refresh(more=true,userInitiated=true) },enabled=!session.loading,modifier=Modifier.testTag("sidebar-load-more")) { Text(productText("加载更多"),color=colors.onSurfaceVariant) } }
                item { Spacer(Modifier.height(24.dp)) }
            }
        }
        LaunchedEffect(list.isScrollInProgress) { if(list.isScrollInProgress)finishSearchEditing() }
        HorizontalDivider(color=colors.onSurface.copy(alpha=.08f))
        Row(Modifier.fillMaxWidth().padding(top=6.dp,bottom=8.dp),verticalAlignment=Alignment.CenterVertically) {
            Row(Modifier.width(60.dp).heightIn(min=48.dp).testTag("sidebar-settings").semantics { role=Role.Button }.clickable { close();settings() },verticalAlignment=Alignment.CenterVertically) {
                ProductIcon("settings",Modifier.size(16.dp))
                Spacer(Modifier.width(7.dp));Text("设置",fontSize=13.sp,color=colors.onSurface)
            }
            Spacer(Modifier.weight(1f))
            UsageFooter(session,client,active)
            IconAction("sidebar","收起侧栏","close-sidebar",onClick=close)
        }
    }
}

@Composable private fun SidebarSection(title: String,expanded: Boolean,enabled: Boolean,tag: String,toggle: ()->Unit) {
    val expansion=productText(if(expanded)"已展开" else "已折叠")
    Row(Modifier.fillMaxWidth().heightIn(min=48.dp).padding(horizontal=9.dp).testTag(tag)
        .semantics { role=Role.Button;stateDescription=expansion }
        .clickable(enabled=enabled,onClick=toggle),verticalAlignment=Alignment.CenterVertically) {
        Text(title,fontSize=14.sp,color=MaterialTheme.colorScheme.onSurfaceVariant);Spacer(Modifier.width(6.dp))
        ProductIcon(if(expanded) "down" else "chevron",Modifier.size(12.dp),MaterialTheme.colorScheme.onSurfaceVariant)
    }
}

private fun LazyListScope.sidebarProjectRows(project: MobileProject,children: List<MobileThread>,session: MobileSession,searching: Boolean,close: ()->Unit,active: Boolean,clock: LongState) {
    val expanded=WorkspaceSidebarRules.expanded(session.projectExpanded(project.id),searching)
    val all=project.id in session.sidebarDisplay.expandedLists
    item(key="project-${project.id}") {
        val colors=MaterialTheme.colorScheme
        val expansion=productText(if(expanded)"已展开" else "已折叠")
        Row(Modifier.fillMaxWidth(),verticalAlignment=Alignment.CenterVertically) {
            Row(Modifier.weight(1f).heightIn(min=48.dp).padding(horizontal=9.dp).testTag("project-${project.id}")
                .semantics { stateDescription=expansion;role=Role.Button }.clickable(enabled=!searching) { session.toggleProject(project.id) },verticalAlignment=Alignment.CenterVertically) {
                ProductIcon("folder");Spacer(Modifier.width(10.dp));Text(project.name,Modifier.weight(1f),maxLines=1,fontSize=16.sp,overflow=androidx.compose.ui.text.style.TextOverflow.Ellipsis)
                Spacer(Modifier.width(8.dp));ProductIcon(if(expanded) "down" else "chevron",Modifier.size(12.dp),colors.onSurfaceVariant)
            }
            project.desktopVisibility?.let { visibility -> Text(productText(if(visibility=="pending") "待同步" else "待核对"),Modifier.padding(horizontal=4.dp).testTag("project-sync-${project.id}"),fontSize=11.sp,color=colors.onSurfaceVariant) }
            if(session.canCreateThread) {
                val target=session.captureNewChatTarget()
                IconAction("new",productText("在 %@ 新建对话",project.name),"new-in-${project.id}") {
                    if(project.hostId==target.client.id && session.newChat(project.id,target))close()
                }
            }
        }
    }
    if(expanded) {
        val byId=children.associateBy { it.id }
        items(WorkspaceSidebarRules.visibleIds(children.map { it.id },all,searching),key={ "project-${project.id}-$it" }) { id -> Box(Modifier.padding(start=24.dp)) { ThreadRow(byId.getValue(id),session,"project-thread-${project.id}",close,active,clock,project) } }
        if(children.size>5&&!searching)item { TextButton(onClick={ session.toggleSidebarList(project.id) },modifier=Modifier.padding(start=24.dp).testTag("project-more-${project.id}")) { Text(productText(if(all) "收起显示" else "展开显示"),color=MaterialTheme.colorScheme.onSurfaceVariant) } }
    }
}

@Composable private fun ThreadRow(thread: MobileThread,session: MobileSession,prefix: String,close: () -> Unit,active: Boolean,clock: LongState,project: MobileProject?=null) {
    val client=session.selectedClient
    val colors=MaterialTheme.colorScheme
    val unread = session.showsPhoneUnread(thread)
    val activity = thread.displayState
    val elapsed = if (unread || (thread.pendingAsyncQuestionCount ?: 0) > 0) null else
        WorkspaceSidebarRules.elapsedLabel(activity, thread.lastTurnStatus, thread.lastTurnCompletedAt ?: thread.lastActivityAt, clock.longValue)
    val status=when {
        activity=="background" && unread->productText("%@，%@",productText("后台执行中"),productText("未读"))
        activity=="background"->productText("后台执行中")
        elapsed!=null->elapsed
        thread.state=="running"->productText("运行中")
        thread.state=="waiting-for-approval"->productText("待处理")
        !session.selectedClient.isDemo && !session.phoneUnreadKnown->productText("未读 %@","—")
        else->productText(if(session.showsPhoneUnread(thread))"未读" else "已读")
    }
    val description=productText("%@，%@",thread.title,status)
    Row(Modifier.fillMaxWidth().heightIn(min=48.dp).clip(RoundedCornerShape(10.dp)).background(if(thread.id==session.selectedThread) colors.onSurface.copy(alpha=.06f) else Color.Transparent).testTag("$prefix-${thread.id}").semantics { contentDescription=description }.clickable { if(session.selectedClient.id==client.id && sameScope(session.selectedClient.scope,client.scope)) {
            val currentThread=session.threads.firstOrNull { it.id==thread.id && it.hostId==client.id } ?: return@clickable
            val currentProject=project?.let { prior -> session.projects.firstOrNull { it.id==prior.id && it.hostId==client.id } ?: return@clickable }
            if(currentProject!=null && !currentThread.belongs(currentProject)) return@clickable
            session.selectThread(currentThread,currentProject);close()
        } }.padding(horizontal=9.dp,vertical=9.dp),verticalAlignment=Alignment.CenterVertically) {
        Text(thread.title,Modifier.weight(1f),fontSize=16.sp,maxLines=1,overflow=androidx.compose.ui.text.style.TextOverflow.Ellipsis)
        when { thread.state=="running" -> if(active) CircularProgressIndicator(Modifier.size(14.dp),strokeWidth=1.5.dp)
                else CircularProgressIndicator(progress={ .25f },modifier=Modifier.size(14.dp),strokeWidth=1.5.dp)
            thread.state=="waiting-for-approval" -> Text(productText("待处理"),fontSize=11.sp,color=Color(0xFFD68B00))
            activity=="background" -> Text(productText("后台执行中"),Modifier.padding(start=8.dp).testTag("background-${thread.id}"),
                fontSize=12.sp,color=Color(0xFF007AFF),maxLines=1)
            elapsed!=null -> Text(elapsed,Modifier.padding(start=8.dp).testTag("elapsed-${thread.id}"),
                fontSize=14.sp,color=colors.onSurfaceVariant,maxLines=1)
        }
        if (unread) Box(Modifier.padding(start=6.dp).size(6.dp).clip(CircleShape).background(Color(0xFF007AFF)).testTag("unread-${thread.id}"))
    }
}
