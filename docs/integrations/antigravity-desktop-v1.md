# Antigravity 原桌面 Host 接入 v1

首版绑定一个已经存在的 Antigravity App 会话。电脑端指定并核对桌面会话 UUID 和工作区。已配对的手机在 Agent Hub 设置里打开 Antigravity，查看绑定，发送文字，回读回复和完成状态。已有的任务通知订阅按用户设置接收完成、失败或中断提醒。

## 本机绑定

1. 在原 Antigravity App 的目标工作区创建专用会话并取得真实 UUID。配置写入由当前系统用户持有的私有 JSON 文件。conversationId 是会话 UUID，workspace 是工作区绝对路径，directory 是桥接状态目录的绝对路径。可选 dataRoot 指定 Antigravity App 数据根，默认 ~/.gemini/antigravity。
2. 仅为该工作区配置 SessionStart、PreInvocation、PostInvocation 和 Stop。四个 Hook 均由本机 Node 运行构建产物 apps/host-agent/dist/antigravity/hook-entry.js，传入同一份私有绑定文件路径。Windows 适用原生 DACL 校验，Hook 启动预算建议 15 秒。
3. 按 [Google Sidecars 文档](https://antigravity.google/docs/sidecars/) 启用 Sidecar。command 为可信 Node 的绝对路径，args 依次是 apps/host-agent/dist/antigravity/sidecar-entry.js 的绝对路径及绑定文件。Host、Sidecar 和 Hook 应以同一系统用户运行。Windows 使用受保护的 Host 程序目录和原生存储配置。Sidecar 启动后完成一轮原桌面交互，建立本实例的运行观察。
4. 在 Host 环境设置 HOST_ANTIGRAVITY_BINDING_FILE。手机刷新已配对电脑的工作区，通过设置的 Antigravity 入口进入。停用或换绑前先核对旧操作回执。

## 协议和断线恢复

GET /v1/antigravity?hostId=... 返回版本、Antigravity 完整目标、绑定会话和最近回执。附 operationId 时只返回该操作。POST 使用同一 Host 鉴权，严格核对 Antigravity 完整目标、会话 UUID 和稳定操作 UUID。每条消息最多 4000 UTF-16 单元。

Host 持久化不可变请求，原桌面 Sidecar 取得独占本地提交标记后才调用 agentapi。Host 或 Sidecar 退出后保留提交标记和原回执。手机断线时只按同一 ID 查询。实际投递依据会话日志中的系统消息及操作标记，完成依据同一会话的 Stop、结束原因和模型回复。通知通过已配对电脑的现有订阅发出。

Google agentapi 将消息显示为系统消息。首版提供指定会话的发送记录和回复。新建、主动打开、附件输入、停止和审批未开放。

## iOS 接入机器模式（v2）

iOS 从电脑能力进入同一个 Antigravity 页面。没有 `mode` 的旧 Host 继续使用固定会话路径。机器模式的 `GET /v1/antigravity` 可以返回空的 `conversationId`，iOS 通过同一已认证电脑的 `GET /v1/antigravity/conversations` 读取会话列表。直接恢复完整运行目标上次打开的未归档会话。首次进入或上次会话已不可用时，按最近活动时间打开会话，也可以手动切换。发送前重新核对 Host、运行目标、会话和就绪状态。

固定模式的请求仍使用版本 1 及原绑定目标。机器模式通过版本 2 的 `send` 动作提交选中的会话 UUID。手机继续使用同一个操作查询接口，结果未知时仅查询原操作 ID，两种模式均按会话显示回执。首次发送文字前提示该电脑上 Antigravity 的模型处理范围，允许后由用户再次主动发送。

机器模式的 iOS 页面支持现有会话选择及文字往返。Android 继续使用固定会话模式。当前实现和适用验收按 [F78](../plans/android-ios-alignment-20261107/progress.md) 登记。

## 验收

辅助测试覆盖丢弃 POST 回包、重建 HTTP 服务、原操作恢复、重复请求和冲突拒绝、不同会话 Hook 拒绝，以及回复和通知事件去重。运行 node --test scripts/antigravity-desktop.test.mjs；Windows 真实 DACL 测试使用受保护候选编译目录。

独立原桌面和真机分别记录实际投递、回复和完成状态，断线重连验证一次投递，通知分别记录 Host 事件、供应商接受和手机系统到达。
