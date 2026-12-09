# iOS 统一客户端连接改版方案

本次统一添加与发现入口，完成 App 和帮助页的双语文案及 App 备案展示。大陆发布范围、商店资料和提审由后续发布任务决定。本次修改延续现有 App 身份和电脑端接入协议。

## 连接入口

1. 进入「添加客户端」后查看同一份可连接列表。聚合已有 LAN、VPN、办公室子网发现和已保存连接，显示设备名称及连接状态。两套适配器沿用各自的身份命名空间。已保存的多个账户或运行环境分别保留条目。同名条目用短连接标识和可用地址辅助区分，用户可为已保存连接设置独立备注。公开发现仅在证实完整目标、公钥和证书指纹相符时，归入对应的已保存绑定。无法关联时独立展示，经用户确认目标后连接。
2. 点选结果时使用识别到的适配器处理首次授权、需要扫描旧二维码、已配对重连及密钥失效重授权。两类适配器沿用各自的证书、绑定、能力与访问检查。发现属于只读操作。
3. 保留扫码、粘贴链接、手动地址和中继连接码。三种入口都接受现有 `codex-host`、`easywork-host`、`easywork` 连接链接，继续校验完整载荷。中继连接码继续要求电脑端确认；Task Hub 主服务扫码继续识别其原有格式。
4. 手动输入地址时，未填密钥会探测支持的公开描述，或用唯一已保存绑定重连。新发现的目标显示电脑名称，用户点「确认并连接」后再开始首次授权。已保存多目标共用一个地址时，提示从列表选择或扫码。旧端缺少公开描述或自动授权能力时，支持原地址／密钥和旧二维码。使用历史只读服务时，可显式选「连接只读历史」，验证服务类型后才保存。只有按下明确的「使用地址和密钥连接」才走旧手动授权。无法证明目标、证书变化或网络故障时保持原绑定，探测失败不会自动携密钥重试。旧手动连接返回已有 ID 时，写入前核对已有类型、地址及能取得的目标，保留原显示名称。已有证书绑定走原绑定重连或显式重授权。
5. 一个页面允许一条连接操作执行。等待授权时保持本次操作页面，来自系统的新链接需要在本次操作结束后重新打开。旧页面清理仅作用于自己的链接标识。完成配对后继续调用原保存和刷新流程。滑动取消和链接被替换场景在验收矩阵中覆盖。
6. 编辑已保存连接时沿原目标加载表单。继续保留用户自定义名字、连接偏好、草稿、缓存和原操作回执。iOS 单独更新页面及测试。Android 的现有入口继续按双端规范维护。

## 文案与备案

- 统一中英文系统默认设备名、关于、连接及任务状态、错误提示、授权提醒、备份和语音入口。旧系统默认名通过显示层转换，用户保存的内容继续保留。设备备注、模型 ID、诊断用的适配器 ID、导入备份和会话正文延续原值。
- 手机录音路径将原录音交给所选电脑的 Host。现有其中一个桌面适配器会再调用 `chatgpt.com/backend-api/transcribe`，另一个桌面路径使用本地识别。以「电脑端转写」命名操作，授权与隐私政策按当前连接披露实际处理方、处理方式和撤回入口。手机系统转写支持在设备处理，部分场景可使用 Apple 在线识别。继续沿用现有授权门禁、原回执查询、录音恢复和按原规则清理。需要动态识别模型提供方及提供方变更后的授权策略，列入地区发布前核对。
- 关于区以「APP 备案号」展示 `皖ICP备2024030146号-8A`，链接工信部备案查询。该号码已与阿里云的 Agent Hub 备案详情核对。两种语言的帮助与隐私页面共四页，分别同步连接步骤和数据流。帮助页同步备案查询。线上发布时逐页确认真实内容和可访问性。

## 验证与后续发布

- 检查两类新旧连接同时发现、同目标多路径、同名不同目标、取消和重试、设备超时或离线后的状态。覆盖同设备两套绑定、同地址多目标、同 ID 不同身份拒绝，以及旧描述缺少自动授权能力时的显式兼容。验证两种旧局域网链接与中继链接在扫码、粘贴、冷启动和热启动的入口、连接码确认、手动地址配对、旧密钥重授权、已保存连接升级和独立草稿恢复。等待 A 电脑确认时尝试退出并打开 B 链接，随后检查原保存与回执、请求次数和最终显示目标。
- 检查简中、英文、超大动态字体、相机不可用时粘贴、权限拒绝安全恢复、备案链接与帮助页。使用现有 UI 测试更新路径断言。原生构建和自动化辅助结果分别登记，真机复用既有验收并对改变的权限和连接链路补验。
- 后续核对实际大陆可发布的生成能力、模型与语音处理方、APP 备案记录一致性、拟用跨网链路及审核演示。按实际对公众提供的能力确认模型或算法资料、技术授权、数据出境及适用安全评估和 4.2.7 审核分类。地区能力和商店资料在后续发布中按结论更新。帮助网页的公开部署与商店更新均走后续发布流程。沿本项目双端清单登记本次影响与新增证据。

## 中国大陆首版方案

首版审核演示聚焦 iPhone 在同一局域网内连接用户自己的 EasyWork 桌面端。用户在电脑上授权配对，手机可读取授权工作区、发送明确的文本任务，并显示 EasyWork 返回的状态与结果。EasyWork 在用户电脑上接收、执行任务并管理其桌面服务配置。

### 功能范围与发布条件

| 能力               | 首版方案                                                                                                 | 定版前核对                                                                                                                                                                       |
| ------------------ | -------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 连接用户自己的电脑 | 在同一局域网内找到 EasyWork，由用户在电脑端批准或使用电脑端显示的一次性配对信息。                        | 验证正式候选包从统一客户端列表选中 EasyWork、自动识别、配对、撤销与断开。既有真机补验已点选 EasyWork 并读到对应工作区，该次测试目标为只读授权。                                  |
| 读取工作区         | 查看桌面已授权的项目、会话、任务状态及已有结果。保留手机本地草稿，对缓存标明状态。                       | 在电脑上独立对照项目和结果，验证撤销后停止新读取以及既有草稿保留。                                                                                                               |
| 发任务             | 手机把用户确认的文本提交到已配对的 EasyWork，桌面接收和执行，手机显示桌面回传的状态和结果。              | 以审核候选包真机验证同一项任务从手机发出、电脑接收和完成、结果回到手机。演示用纯文本和合成工作区。附件、队列和其他控制入口的实际开放范围在定版时核对。                           |
| 语音输入           | 演示使用键盘。经验证的手机设备内听写仍为首发可选项，识别文字写入本机草稿。电脑端转写与在线转写继续暂缓。 | 若首发包含设备内听写，核验语言资源和设备支持、权限及离线行为。旧 API 需验证 `supportsOnDeviceRecognition` 并启用 `requiresOnDeviceRecognition`。设备或语言不支持时保留键盘入口。 |
| 网络与其他入口     | 演示限定同一局域网，首版拟暂缓 VPN、公网中继、跨网重连、独立 Task Hub 及远程文件写入。                   | 定版时核对统一列表、保存过的连接、手动地址、扫码、深链和故障回退。商店资料及审核备注按候选包实际可用能力填写。                                                                   |

实现与验收依据见 [EasyWork 工作区读取](../../apps/ios/Sources/EasyWorkAgentClient.swift#L678)、[EasyWork 任务发送](../../apps/ios/Sources/EasyWorkAgentClient.swift#L1020)、[手机语音识别](../../apps/ios/Sources/LocalVoiceInput.swift)和[真机验收记录](../acceptance/mobile-parity.md#L7)。

### 审核备注草稿

> Agent Hub is a remote companion for EasyWork. Connect your iPhone and the computer running EasyWork to the same local network. Approve pairing on the computer, then select the computer in Agent Hub to view its workspace. A text task you submit goes to that computer. EasyWork runs the task and returns its status and result for the iPhone to display.

> Agent Hub 是 EasyWork 的局域网远程工具。将 iPhone 和运行 EasyWork 的电脑接到同一个局域网，在电脑上批准配对后，从手机选择这台电脑并打开授权工作区。手机把您提交的文本任务交给这台电脑，EasyWork 执行任务并将状态和结果返回手机。

审核及隐私说明以正式候选包核验的通信为准。对上述路径，手机与电脑交换配对信息、工作区内容、任务文本、状态和结果。手机通过 EasyWork 桌面接口提交任务。模型调用及其后续处理由 EasyWork 按桌面配置发起。若此路径依赖由我们提供的在线服务，或候选包开放其他核心连接和数据处理能力，按实际依赖、接收方、用途和可用范围补充审核备注与隐私说明。 [Apple 审核资料要求](https://developer.apple.com/help/app-review/before-submitting-for-review/complete-review)

大陆首版以局域网远程工具为审核说明的主场景。说明 iPhone 如何连接用户自己的电脑，以及任务文本和回显的传递边界。请 Apple 按实际功能确认两项合规申报是否适用。收到补件要求时，提供该要求所对应功能的材料。

### 资质和发布核对

- **工信部 APP 备案。** 工信部的要求适用于在境内从事互联网信息服务的 APP 主办者。Apple 核对备案号和简体中文商店信息。阿里云备案详情显示 Agent Hub 正式备案号为 `皖ICP备2024030146号-8A`，对应 Apple ID `6821946521`、Bundle ID `com.easyai.agenthub`。按下文核对商店核验状态及实际构建内显示的备案号。 [工信部通知](https://www.miit.gov.cn/zwgk/zcwj/wjfb/tz/art/2023/art_920db564162e4312916a01bed6540ad8.html) · [Apple 大陆 App 信息](https://developer.apple.com/help/app-store-connect/reference/app-information/app-and-compliance-information/)
- **网信办生成式 AI 备案或登记。** 先按远程工具的实际行为说明手机与 EasyWork 的边界。是否需要另行备案或登记，取决于实际向大陆公众提供的能力、服务提供方及完整处理路径，也需对应 Apple 对该构建的审核要求。若苹果仍将发起任务并回显结果认定为受规管的生成式功能，按真实使用的产品、模型和处理方核资质，使用第三方技术时按要求提供授权或协议。已核验的博璀 EasyAI 图像视频生成算法记录为 `网信算备340111029697701250017号`，登记应用产品及用途是图像、视频生成，作为该产品的资质备查。 [网信办备案与登记公告](https://www.cac.gov.cn/2026-11/20/c_1796918603542950.htm) · [算法备案清单第 151 条](https://www.cac.gov.cn/2026-03/12/c_1775050837565188.htm) · [Apple 大陆 App 信息](https://developer.apple.com/help/app-store-connect/reference/app-information/app-and-compliance-information/)
- **其他条件按实际能力核对。** 保存已有结果的来源信息。若正式候选包含对外分发生成内容或 Apple 列明的其他受规管功能，再核对标识与适用安全评估材料。说明 App 实际接收、留存和删除的资料。若涉及第三方收集或境外处理，再核对适用的数据处理要求。向 Apple 演示原生工作区和任务控制流程，由 Apple 判断适用的审核条款。 [Apple 大陆 App 信息](https://developer.apple.com/help/app-store-connect/reference/app-information/app-and-compliance-information/) · [Apple App 审核指南](https://developer.apple.com/app-store/review/guidelines/)

### 主体名称核对与补件

Agent Hub 的公开 App Store 销售方显示为 Hefei Bocui Artificial Intelligence Technology Co., Ltd.，仓库的发布记录使用「合肥博璀人工智能科技有限公司」。网信办公开清单第 151 条载明算法备案现主体为同一中文名称，备注登记原主体名称为「合肥博璀信息技术有限公司」。既有 10 月 15 日 Apple 反馈针对大陆生成式 AI 资质。现有记录中未见 Apple 对公司名称提出异议。 [App Store 销售方](https://apps.apple.com/tw/app/agent-hub-by-easyai/id6821946521) · [网信办公开清单](https://www.cac.gov.cn/2026-03/12/c_1775050837565188.htm) · [既有 Apple 审核记录](../../apps/ios/AppStore/README.md#L26)

若 Apple 询问名称差异，可在审核回复附网信办原清单并标注第 151 条，再附现行营业执照与工商变更说明。工商原件仍待归集。按原件核对旧名、新名、统一社会信用代码和变更日期。若现有说明为公司自行出具，另以登记机关的变更通知或企业登记档案支持。简短审核备注引用相应附件与页码，并说明图像视频算法登记的应用产品和用途。 [Apple 审核回复与附件](https://developer.apple.com/help/app-store-connect/manage-submissions-to-app-review/reply-to-app-review-messages)

### EasyWork 真机演示与放行条件

1. 准备运行 EasyWork 的测试电脑、iPhone、同一局域网、可下载的桌面版本和一个合成工作区。同时准备测试账户或一次性配对方式、审核员可按顺序执行的步骤及联系入口。
2. 用外部摄像设备拍到 iPhone 和电脑两块屏幕。打开手机的局域网权限，从列表点选 EasyWork 电脑，在桌面确认配对，进入工作区并与桌面项目名称对照。手机提交一条纯文本测试任务，展示桌面收到和完成同一任务，再切回手机确认状态和结果。使用正式候选包和可复现的桌面版本。 [Apple 全面审核资料](https://developer.apple.com/help/app-review/before-submitting-for-review/complete-review)
3. 实拍前核对目标电脑、授权撤销、草稿保留及正式候选的地区可用范围。审核备注附 EasyWork 安装版本、系统要求、同网步骤和实际依赖。若审核员无法搭建同网环境，先与 Apple 确认可复现的测试办法。
4. 根据正式候选包核对中英文商店资料、截图、隐私标签和网页内容。适用资质、APP 备案后台核验、审核演示和可复现路径齐备后，再决定大陆区供应及提审。本次交付为方案与审核备注草稿。

### 2026-11-28 App Store Connect 核对

- App 合规当时显示 `皖ICP备2024030146号-7A`，后经核对为 EasyWork 的备案号。大陆区「人工智能生成或合成内容」和「安全评估」均显示「缺少信息」。大陆区未供应，现有 174 个地区正常供应。合规申报应对应实际提供的功能。若 Apple 将文字任务及结果交互纳入 AIGC，需提交覆盖实际服务的模型或算法备案资料，涉及第三方技术时按要求附授权或使用协议。若安全评估适用，需附平台通过记录和盖章报告。 [Apple 中国大陆合规资料](https://developer.apple.com/help/app-store-connect/manage-compliance-information/view-china-mainland-compliance-information/)
- 线上为 0.1.4，0.1.5 (121) 已通过审核、等待开发者发布。同一 App 记录的 iOS 新版本需等当前版本进入可分发状态。销售范围作用于整个 App，新增地区可能使当时已分发的版本在该地区可用。 [创建新版本](https://developer.apple.com/help/app-store-connect/update-your-app/create-a-new-version/) · [设置 App 供应范围](https://developer.apple.com/help/app-store-connect/manage-your-apps-availability/manage-availability-for-your-app-on-the-app-store/)
- 构建 116 的 iPhone 局域网演示已记录 EasyWork 配对、读取工作区、发送文本及收到结果。该次实际桌面任务使用 `gpt-6-astra`，现有图像视频算法备案无法为这次文本处理提供资质证明。评审资料需如实说明实际处理方。已有视频为真机镜像录屏。若 Apple 将配套电脑视为所需硬件，按其指南补拍 iPhone 与电脑实际交互。 [真机验收记录](../acceptance/mobile-parity.md) · [Apple 审核资料指南](https://developer.apple.com/help/app-review/before-submitting-for-review/complete-review)
- **0.1.6 (122) 本地归档并导出分发 IPA。** 以主线 `8d64c12f` 和统一连接改动 `4164318d` 为基线，整合现有的工作区刷新保护并保留原配对和授权路径。主 App 与三个扩展版本一致，分发签名及双语检查通过。该构建继续支持现有通用连接，尚未实施大陆区仅限 EasyWork 局域网的能力范围。构建 116 的真机素材只证明该次测试。当前未上传 122，中国大陆区未提交审核。

### 2026-11-29 发布与提审

- 已按确认的 174 个现有地区手动发布 0.1.5 (121)，App Store Connect 显示「可分发」。美国和台湾地区公开商店均已显示 0.1.5。中国大陆不在本次发布清单中。
- 按本次用户确认，0.1.6 保留现有功能。简体中文描述以在同一局域网连接用户自己的桌面 Agent 为主，审核备注以 EasyWork 的配对、工作区、文字任务与结果回显演示为主，同时披露实际保留的其他功能。该版本使用手动发布。
- **0.1.6 (122) 已提交 App 版本审核。** App Review 回执显示一项「等待审核」，当前发布方式为手动。简体中文描述、中英文更新说明及审核备注已保存，EasyWork 演示随提交附上。演示来自已验收的物理 iPhone 构建 116，审核备注已注明。 [Apple 审核回执](https://appstoreconnect.apple.com/apps/6821946521/distribution/reviewsubmissions/details/eba957ec-0a06-4026-a260-cbf1230056ff)
- 大陆区 AIGC 和安全评估仍显示「缺少信息」。审核备注请 Apple 按所披露的功能确认适用要求。销售范围仍为上述 174 个地区。 [中国大陆合规信息](https://developer.apple.com/help/app-store-connect/manage-compliance-information/view-china-mainland-compliance-information/)

### 2026-11-29 合规提示处理

- 已在 App Store Connect 保存「共享位置」和「约会与人际关系」两项，均为「否」。重新打开问卷确认两项已保存，原 18+ 年龄覆盖继续生效，版本页的年龄分级提示已消除。0.1.6 (122) 仍在等待审核，采用手动发布。 [App 信息](https://appstoreconnect.apple.com/apps/6821946521/distribution/info) · [Apple 年龄分级定义](https://developer.apple.com/help/app-store-connect/reference/app-information/age-ratings-values-and-definitions/)
- 销售范围核实为 174 个地区可供应，中国大陆是唯一未供应的地区。大陆 AIGC 与安全评估均显示「缺少信息」，当前分发范围无需补交这两项。若后续开放大陆区，两项均须按届时实际可用功能如实申报。适用 AIGC 时提供相符的已批准模型或算法备案名称和编号，使用第三方技术时附授权或使用协议。安全评估适用时提交全国互联网安全管理服务平台的审核通过截图和盖章报告。Apple 规定已在大陆供应的 App 须在 2027 年 1 月 31 日前完成核验。 [中国大陆合规信息](https://developer.apple.com/help/app-store-connect/manage-compliance-information/view-china-mainland-compliance-information/)
- 已录入的 ICP 备案号仍有名称核验问题。App 信息提示商店 App 名称与该号关联的工信部记录不符。大陆发布前用备案正式回执核对登记名称和简体中文商店名称，再确认需要修正的一侧。 [App 信息](https://appstoreconnect.apple.com/apps/6821946521/distribution/info)

### 2026-11-29 大陆区提审与备案名称复核

- 本次销售范围沿用已发布版本的 174 个地区。App Store Connect 的国家或地区管理界面明确显示「中国大陆」未勾选，回执只有 0.1.6 (122) App 版本一项，状态为「等待审核」。审核备注里的大陆合规询问未完成大陆区申报，大陆首发仍是发布目标。销售范围作用于整个 App，调整后可能使当时线上版本在新地区可用。保持待审版本及地区现状，待实际大陆能力与合规材料核实后再安排开通。 [审核回执](https://appstoreconnect.apple.com/apps/6821946521/distribution/reviewsubmissions/details/eba957ec-0a06-4026-a260-cbf1230056ff) · [Apple 销售范围说明](https://developer.apple.com/help/app-store-connect/manage-your-apps-availability/manage-availability-for-your-app-on-the-app-store/)
- App 信息的简体中文名称为 `Agent Hub`，主语言英语（美国）的名称为 `Agent Hub by EasyAI`。Apple 按简体中文本地化比对工信部记录。阿里云备案控制台要求登录，正式登记名称待从已备案 App 详情读取。 [Apple ICP 核验规则](https://developer.apple.com/help/app-store-connect/reference/app-information/app-and-compliance-information/) · [阿里云备案控制台](https://bsn.console.aliyun.com/)

### 2026-11-30 正式备案对账与构建核查

- 阿里云已备案 App 列表及详情显示 `Agent Hub` 为正式登记名称，主办单位为合肥博璀人工智能科技有限公司，备案号为 `皖ICP备2024030146号-8A`。`皖ICP备2024030146号-7A` 属于 EasyWork。Apple 的简体中文名称与正式记录一致。更正位置是 App Store Connect 的「App 合规 → 中国大陆 ICP 备案号」。 [阿里云备案管理](https://beian.aliyun.com/pcContainer/myorder) · [Apple App 合规](https://appstoreconnect.apple.com/apps/6821946521/distribution/compliance)
- 在 Apple 的 ICP 表单输入正确号码后，Apple 要求开发者确认英文主体为备案提供商或其关联方。已在 Apple 商务的「中国大陆开发者信息」核对中文公司名，与阿里云显示的主办单位一致。声明待人类授权，App 合规仍显示旧号。0.1.6 (122) 已获批，状态为「等待开发者发布」。 [Apple 商务](https://appstoreconnect.apple.com/business) · [App 合规](https://appstoreconnect.apple.com/apps/6821946521/distribution/compliance) · [审核回执](https://appstoreconnect.apple.com/apps/6821946521/distribution/reviewsubmissions/details/eba957ec-0a06-4026-a260-cbf1230056ff)
- 直接读取分发 IPA 的清单及主可执行文件，核实其为 `com.easyai.agenthub` 0.1.6 (122)，SHA-256 `445c5d90d2f1af7d3fd798037f03bb69565f10e4020f1c41b4032a11168bdaec`。设置页备案号是构建内的 `-7A`，原提审备注也引用了旧号。已在工作区修正设置页、双语界面测试预期、商店元数据及双语帮助页。大陆发行候选还需确认实际显示 `-8A`、可打开工信部查询，并完成 AIGC 和安全评估申报。若要保留 `0.1.6` 为大陆首发版本号，须在获得授权后取消当前待发布构建，以更正后的构建重新提审。若保留构建 122 的审批，则由后续已获批准的正确构建承担大陆首发。 [工信部备案展示要求](https://www.miit.gov.cn/zwgk/zcwj/wjfb/tz/art/2023/art_920db564162e4312916a01bed6540ad8.html) · [Apple 中国大陆合规要求](https://developer.apple.com/help/app-store-connect/manage-compliance-information/view-china-mainland-compliance-information/) · [Apple 更换待发布构建的要求](https://developer.apple.com/help/app-store-connect/manage-submissions-to-app-review/remove-a-submission-from-review/)
- 更正后的源码通过 Xcode 27.2 隔离模拟器构建，双语 UI 测试尚未运行。本次验证未生成发布候选或部署帮助页，已回收隔离构建目录。

### 2026-12-01 大陆合规办理

- 已核实线上 0.1.6 (122) 为「可分发」，审核回执仅批准一项 App 版本。经用户授权，已确认备案主体并在 App 合规保存 `皖ICP备2024030146号-8A`，刷新后再次确认该记录。已创建 0.1.7 草稿，更正简体中文商店描述和审核备注中的备案号，保留 EasyWork 演示并采用手动发布。 [App 合规](https://appstoreconnect.apple.com/apps/6821946521/distribution/compliance) · [0.1.6 审核回执](https://appstoreconnect.apple.com/apps/6821946521/distribution/reviewsubmissions/details/eba957ec-0a06-4026-a260-cbf1230056ff)
- **AIGC** 询问 App 是否在中国大陆提供生成或合成服务。适用时，后台要求登记名称和号码对应已获批准的大模型或算法。使用第三方技术时，还需提供技术权利方出具的授权或使用协议。现有图像视频算法登记仅证明登记所列用途。当前工作流由 iPhone 向已授权电脑传递任务，桌面按配置调用模型，iPhone 显示返回结果，适用性待书面确认。 [Apple 大陆合规](https://developer.apple.com/help/app-store-connect/manage-compliance-information/view-china-mainland-compliance-information/) · [网信办备案和登记公告](https://www.cac.gov.cn/2026-11/20/c_1796918603542950.htm)
- **安全评估** 询问 App 的功能是否触发大陆安全评估，例如端到端加密即时通信、AIGC 内容分发。Apple 表单中「是」要求上传全国互联网安全管理服务平台的通过截图和盖章报告。正式评估如适用，可由服务方自行开展或委托，经平台向所在地地市级以上网信、公安机关提交。私人设备间加密传输、历史访问及结果回显已在咨询中如实说明，适用性待确认。 [Apple 大陆合规](https://developer.apple.com/help/app-store-connect/manage-compliance-information/view-china-mainland-compliance-information/) · [网信部门和公安机关安全评估规定](https://www.cac.gov.cn/2018-11/15/c_1123716072.htm)
- 已向 Apple Developer Support 提交书面咨询，案例 `103029904405`。咨询包括 EasyWork 局域网流程、桌面使用其配置的模型、私有加密跨网连接及中继、附件、电脑转写、通知和可选 Task Hub。两项后台均为「缺少信息」，等待书面答复。若 Apple 或属地主管部门认定适用，补对应合规材料。申报完成、Apple 验证通过、正确备案号的构建可分发后，才在销售范围选择中国大陆并核对公开商店。 [Apple 供应地区管理](https://developer.apple.com/help/app-store-connect/manage-your-apps-availability/manage-availability-for-your-app-on-the-app-store/)
- **0.1.7 (123) 已上传并关联审核草稿。** 构建基于已发布的 122 源码，只更正备案号及相关文案。归档、分发签名、模拟器构建和双语检查通过。主可执行文件确认含 `皖ICP备2024030146号-8A` 与工信部查询链接。Apple 已处理构建并接受出口加密申报，刷新确认 123 已关联「准备提交」的草稿。等待大陆两项分类答复后再按适用要求提交，不影响现有 174 个地区。 [0.1.7 草稿](https://appstoreconnect.apple.com/apps/6821946521/distribution/ios/version/inflight) · [Apple 支持案例](https://developer.apple.com/contact/recent-cases)
- **0.1.7 (123) 已正式提交版本审核。** 按用户最新指示，版本审核与大陆合规咨询并行。Apple 回执显示一个 App 版本项目「等待审核」，采用手动发布。刷新审核详情和支持案例列表，均未见新意见。大陆两项合规仍待处理，中国大陆仍未开放分发。 [0.1.7 审核回执](https://appstoreconnect.apple.com/apps/6821946521/distribution/reviewsubmissions/details/fb40c277-37e1-4506-a8b9-77320675604a) · [Apple 支持案例](https://developer.apple.com/contact/recent-cases)
- 已完成 0.1.7 (123) 的 AIGC 与安全评估两份可编辑申报材料。AIGC 材料含完整功能、实际数据流、后台字段和待补资质，安全评估材料含第五条核对事项、结论签批及两个上传槽位的原件要求。签批、通过凭证和适用性结论待取得后再完成正式申报。两份材料及指纹保存在本次发布私有档案。
- 按用户要求，两份材料作为说明补件上传至 0.1.7 (123) 的 App 审核信息。附件 ZIP 包含原 EasyWork 真机演示，已逐个核对压缩包成员指纹并刷新确认附件及审核备注持久保存。0.1.7 仍为「等待审核」。Apple 已受理同一案例 `103029904405` 的补充消息。App 合规两栏仍显示「缺少信息」。 [版本审核](https://appstoreconnect.apple.com/apps/6821946521/distribution/reviewsubmissions/details/fb40c277-37e1-4506-a8b9-77320675604a) · [App 合规](https://appstoreconnect.apple.com/apps/6821946521/distribution/compliance)

## 源码依据

- [现有连接入口与系统链接](../../apps/ios/Sources/Sheets.swift)
- [电脑配对与中继](../../apps/ios/Sources/EasyWorkPairing.swift)
- [电脑转写调用及保留机制](../voice-transcription.md)
- [App 备案号来源](../../apps/ios/AppStore/store-metadata-zh-CN.json)
- [Apple 大陆合规资料](https://developer.apple.com/cn/help/app-store-connect/reference/app-information/app-and-compliance-information/)
- [Apple App 审核指南](https://developer.apple.com/app-store/review/guidelines/)
- [国家网信办生成式 AI 服务备案与登记公告](https://www.cac.gov.cn/2026-11/20/c_1796918603542950.htm)
- [工信部 APP 备案通知](https://www.miit.gov.cn/zwgk/zcwj/wjfb/tz/art/2023/art_920db564162e4312916a01bed6540ad8.html)
