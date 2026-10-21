# CoursePilot (`course-ai`) 用户体验全链路重构与对标设计方案

> **方案定位**：本文档结合对本地 `course-ai` 源码的全量走查，深度融合 **Google NotebookLM、YouLearn.ai、RemNote、Granola、Descript、Linear** 及仓库既有 **`DESIGN-apple.md`（Apple HIG）** 的优秀产品设计理念，对所有交互分歧做出**明确拍板**，直接作为后续迭代的产品与工程规范。

---

## 一、 标杆产品设计理念借镜（Benchmark & Design Philosophy）

我们将行业内最优秀的 AI 学习、音视频工作台与效率工具的核心交互范式映射到 `course-ai` 的具体模块中：

| 标杆产品 | 核心设计理念（Design Pattern） | 在 `course-ai` 中的映射与落地场景 |
| :--- | :--- | :--- |
| **Google NotebookLM** | **1. Studio 产出状态可视化**<br>**2. 可交互知识脑图（Interactive Mindmap）**<br>**3. 消除空白框焦虑（Starter Pills）** | • 统一 `AiViewPanel.tsx` 双空态为「本集学习指南生成卡」<br>• `MindmapPanel.tsx` 节点支持点击跳转视频时间点与追问<br>• 问答/搜索空态提供基于本集文稿的推荐问题胶囊 |
| **YouLearn.ai & RemNote** | **被动看课 → 主动回忆（Active Recall）无缝闭环**：<br>做题即交互、错题直接转间隔复习（SRS）、任意素材一键入笔记 | • 改造 `QuizPanel.tsx` 为点击选项即时判分（对齐 `ReviewSession.tsx`）<br>• 支持「仅将错题加入每日复习」<br>• 课程库首页 `LibraryOverview.tsx` 顶置「今日待复习到期卡」 |
| **Granola & Craft** | **人机协同笔记（Human + AI Co-authoring）**：<br>尊重用户手写输入，AI 生成绝不粗暴覆盖人工记录；上下文随手采摘 | • `NotesPanel.tsx` 有手写改动时，AI 生成提供「追加到末尾 / 覆盖」双模式<br>• `NotesToolbar.tsx` 增加「插当前时间戳」「截当前视频帧」<br>• 文稿行、课件页、AI 回答底部均支持一键「➕ 摘录到笔记」 |
| **Descript & MacWhisper** | **1. 全局拖入即处理（Drop-to-Ingest）**<br>**2. 内联渐进式进度（Inline Progressive Disclosure）** | • 拖入文件夹自动建课扫描、拖入视频直接入库并衔接预处理<br>• 工作台内看视频时，`TranscriptPanel.tsx` 等面板直接内联展示后台 ASR/纠错实时进度条 |
| **Linear & Raycast** | **零摩擦配置与即时反馈（Zero-Friction Setup）**：<br>预设优先于手填，配置即刻验证连通性 | • `LlmSettingsPanel.tsx` 内置 DeepSeek / 通义千问 / SiliconFlow / Ollama 预设与「⚡ 测试连接」<br>• 首次启动提供非阻塞的 3 步环境就绪引导条 |
| **Bilibili & Apple TV+** | **沉浸选集切换与片尾动作承接（End-of-Lesson Flow）** | • 工作台顶栏 `第 X/Y 集` 升级为可点击选集 Popover + 上/下一集按钮<br>• 视频播完浮出「做本集测验（N 题） / 5 秒连播下一集」完课卡 |

---

## 二、 核心设计分歧拍板（Finalized Decisions）

针对此前梳理出的架构取舍，结合上述标杆理念与 `DESIGN-apple.md`「克制、少即是多、界面退后让内容说话」的原则，拍板决定如下：

1. **工作台右侧导航（`TabsPanel` + `MoreStudyPanel`）怎么改？**
   - **拍板方案**：采用 **「响应式容器自适应一级栏 + 二级胶囊全量徽标 + 记忆子视图」**（借鉴 Linear 与 Apple 自适应工具栏，不增加复杂的用户自定义钉选配置项，保持零学习成本）：
     - 当右侧面板宽度 `>= 540px` 时，将最高频的 **「课件（Slides）」** 直接提升为第 4 个一级标签（一级栏变为：`AI看` · `文稿` · `笔记` · `课件` · `更多`）；当面板拖窄 `< 540px` 时，「课件」自动收拢回「更多」。
     - `MoreStudyPanel` 内的每个胶囊全部补齐轻量徽标（如 `练习 5`、`课件 18`、`片段 2`、`脑图 ·`），且当前选中的二级视图持久化到 `resumeState.ts`。
2. **「更多 → 搜索（`RagSearchPanel`）」与右下角「全局 AI 助手（`AssistantPanel`）」如何分工？**
   - **拍板方案**：参考 **Descript（精准定位）+ NotebookLM（对话追问）** 的分工：
     - `MoreStudyPanel` 中的「搜索」聚焦于 **「课程/视频语义定位（Find in Video/Slides）」**（输入关键词或概念，秒出带时间戳的字幕句与课件缩略图，点一下直跳视频）；
     - 取消两处重复的聊天框心智——在检索结果旁提供「💬 针对此片段向 AI 提问」（调用 `useInlineAsk` 拉起 `AssistantPanel`），让所有多轮问答与工具调用统一收口到全局助手。
3. **AI 笔记生成与用户手写笔记冲突怎么处理？**
   - **拍板方案**：参考 **Granola / Notion AI** 的非破坏性设计：
     - 当编辑器为空时，点击「生成」直接填入 AI 笔记；
     - 当编辑器已有内容且 `hasLocalEdits` 为真时，弹出轻量双选确认：**「追加在现有笔记下方（推荐）」** 与 **「覆盖现有笔记」**，杜绝误操作冲掉手写心血。
4. **落地优先级怎么排？**
   - **拍板方案**：按 **Phase 1（P0 交互断层修复与核心闭环）→ Phase 2（P1 工作台效率与配置零摩擦）→ Phase 3（P2 跨面板富媒体联动）** 推进。

---

## 三、 六大体验域详细设计规格（Detailed UX Specs）

### 体验域 1：冷启动与极速导入（Descript / Linear 模式）

#### 1.1 首屏「3 步环境就绪引导卡（Setup Readiness Banner）」
- **触发条件**：`courses.length === 0` 或（未下载任何本地 Whisper 模型且未配置云端 ASR Key）或（无有效 LLM Profile Key）。
- **UI 形态**：位于 `CourseLibraryView.tsx` 空状态上方的一组 Apple 风格轻量横向步骤卡（可随时点 `×` 隐藏）：
  - **Step 1 · 语音转写**：已就绪打绿勾 `✓`；未就绪提供一键跳至 `AsrSection` 下载 `base`/`small` 模型。
  - **Step 2 · AI 大模型**：已配置打绿勾 `✓`；未配置点击直接打开 LLM 快速配置弹窗。
  - **Step 3 · 导入视频**：提供「选择视频/文件夹」与「粘贴 B 站/网课链接」双入口（即使尚未建课，选完文件或贴入链接后也自动以文件名/合集名创建第一门课，彻底消灭「必须先手动建个空文件夹才能导视频」的反直觉步骤）。

#### 1.2 修复本地单视频导入断层 & 增加全局拖拽导入
- **代码改动落点**：
  - 在 `ImportVideoDialog.tsx` 的 `local` mutation 中，`ipc.videos.addLocal` 返回新 `Video` 对象后，联动触发轻提示或按用户偏好调用 `onStartProcessing?.(video)`。
  - 在 `CourseLibraryView.tsx` 挂载 Tauri 窗口级文件拖放事件（`onDragDropEvent`）：显示毛玻璃高亮边框「松手导入视频或课程文件夹」，自动识别拖入路径是目录还是音视频文件并分流处理。

---

### 体验域 2：工作台内联进度与透明预处理（NotebookLM / MacWhisper 模式）

#### 2.1 工作台内联后台任务进度（Inline Job Progress）
- **痛点根因**：用户在视频刚导入、后台正在跑 ASR 转写时点进工作台，`TranscriptPanel.tsx` 和 `SummaryPanel.tsx` 只展示静态「暂无文稿 / 暂无整体摘要」，与后台正在运行的 `useJobs` 脱节。
- **交互设计**：
  - 封装通用组件 `<InlinePipelineStatus videoId={videoId} relevantStages={["audio", "asr", "correction"]} />`：
  - 当检测到 `useJobs((s) => s.byVideo[videoId])` 中存在 `running` 或 `pending` 的前置任务时：
    - 在空状态区域直接渲染动态进度卡：`🔄 正在语音转写 (64%) · 完成后自动展示文稿`；
    - 若某阶段 `failed`，直接在面板内展示失败原因与 `[重试该阶段]` 按钮，无需退回课程库去翻队列。

#### 2.2 预处理模式分档（极速转写 vs 完整 AI 精读）
- **交互设计**：在 `CourseLibraryView.tsx` 课程预处理横幅中，提供清晰的阶段说明与快捷切换，让用户一眼看懂本次预处理包含哪些步骤，避免黑盒等待。

---

### 体验域 3：看课选集、连播与导航架构（Apple TV / Bilibili 模式）

#### 3.1 工作台顶栏「选集 Popover」与上/下一集快捷键
- **代码改动落点**：`Home.tsx` 的 `renderSelectedVideoWorkspace` 顶栏。
- **交互设计**：
  - 将面包屑中的 `第 X / Y 集` 改造为可点击的胶囊按钮 `<EpisodeSwitcherPopover>`：
    - 点击展开当前课程视频列表（带搜索过滤、当前播放高亮、每集已看百分比条、时长）；
    - 在胶囊右侧紧邻放置 `[ ‹ ]`（上一集，快捷键 `[`）与 `[ › ]`（下一集，快捷键 `]`）两个轻量图标按钮。
  - 用户在折叠左侧栏专注看课时，无需展开侧栏即可一键切集或查看全课目录。

#### 3.2 视频片尾「完课闭环浮层（End-of-Lesson Overlay）」
- **代码改动落点**：`features/player/index.tsx` 监听 `<video onEnded>` 事件。
- **交互设计**：
  - 当视频自然播放结束时，在播放器舞台中央浮现 Apple 风格毛玻璃卡片：
    - 标题：`✓ 本集学习完成`
    - **主操作 1（若有练习题或可生成练习题）**：`🧠 测一测本集掌握度（N 道题）` → 点击立即将右侧工作台切至 `练习` 面板并聚焦第 1 题。
    - **主操作 2（若有下一集）**：`▶️ 播放下一集：《{nextVideo.title}》`（附带可点击取消的 5 秒倒计时环，受设置项「自动连播下一集」控制）。
    - **次操作**：`↺ 重播本集`。

#### 3.3 右侧面板自适应标签栏与全量徽标
- **代码改动落点**：`TabsPanel.tsx` 与 `MoreStudyPanel.tsx`。
- **交互设计**：
  - **宽度自适应提升「课件」**：当右侧面板容器宽度 `>= 540px` 时，一级分段控件展示 5 项：`AI看`、`文稿`、`笔记`、`课件`、`更多`（数字快捷键 `1-5` 同步适配）；宽度 `< 540px` 时保持 4 项，`课件` 归入 `更多`。
  - **二级胶囊全量徽标**：在 `MoreStudyPanel` 中，为 `quiz`（题数）、`slides`（页数）、`clips`（片段数）、`comments`（评论数）、`mindmap`（已生成圆点）全部加上轻量数字/圆点提示，消灭「挨个点开看有没有内容」的盲盒感。
  - **子视图记忆**：在 `resumeState.ts` 的 `VideoResumeState` 中新增 `moreActiveView?: MoreView` 字段，切视频或重启应用后精准恢复上次停留在「脑图」还是「练习」。

---

### 体验域 4：主动回忆与随堂测验重塑（YouLearn / RemNote 模式）

#### 4.1 `QuizPanel` 交互式作答与即时反馈
- **痛点根因**：`QuizPanel.tsx` 目前把选择题选项渲染为不可点击的纯文本 `<li>`，用户必须点「显示答案」再手动点「答对/答错」，交互繁琐且缺乏做题沉浸感。
- **交互设计（复用并对齐 `ReviewSession.tsx`）**：
  - **单选题 / 判断题**：选项渲染为可点击的交互卡片按钮（支持键盘 `A/B/C/D` 或鼠标点击）。用户点选后：
    1. 立即锁定本题选项并自动揭晓答案与解析（`revealed[i] = true`）；
    2. 若选对：所选选项变绿 + 打勾，自动记录 `ratings[i] = "correct"`；
    3. 若选错：所选选项变红 + 标叉，正确选项高亮变绿，自动记录 `ratings[i] = "wrong"`，并突出显示 `[📍 跳回 {mm:ss} 重听这段]` 按钮。
  - **多选题**：点选多个选项后，点击 `[确认提交]` 按钮判分。
  - **主观/开放题（无 `options`）**：保留原有的 `[显示答案]` + `[答对 / 答错 / 跳过]` 自评按钮，且允许用户在客观题判分后手动改判。

#### 4.2 错题定向转入 FSRS 间隔复习
- **代码改动落点**：`QuizPanel.tsx`。
- **交互设计**：
  - 当用户完成自评/作答且存在答错题目（`wrongCount > 0`）时，在结语卡与顶部操作栏高亮提供 **「🎯 将答错的 {wrongCount} 题加入复习」**（同时保留「全部加入复习」），让间隔重复牌组真正聚焦于用户的知识薄弱点。

---

### 体验域 5：人机协同笔记与跨面板流转（Granola / Craft 模式）

#### 5.1 笔记工具栏增设「⏱️ 插入当前时间」与「📸 截帧入笔记」
- **代码改动落点**：`NotesToolbar.tsx` 与 `NotesPanel.tsx`。
- **交互设计**：
  - **⏱️ 插入时间戳**：在工具栏右侧增加时钟图标按钮（快捷键 `Mod+Shift+T`），读取 `usePlayer.getState().currentMs`，在当前光标处直接插入可点击跳转的 `TimestampNode`（如 `[14:25]`）。
  - **📸 视频截帧**：调用 `ipc.slides.capture(videoId, currentMs)`，并在笔记中插入对应时间锚点与截图摘要。

#### 5.2 跨面板一键「➕ 记入笔记」与非破坏性 AI 生成
- **交互设计**：
  - 在 `TranscriptPanel.tsx` 单行悬停处（紧邻编辑按钮 `✎`），增加 `➕`（摘录到笔记）小按钮：点击即通过 `notesCoordinator` 将 `[mm:ss] 字幕内容` 追加至当前视频笔记末尾，顶部浮现 `✓ 已追加到笔记` 提示。
  - 在 `NotesPanel.tsx` 中，当笔记已有内容且用户手动改过时，点击「重新生成」弹出非破坏性选择：默认推荐 **「在现有笔记末尾追加 AI 笔记」**，保护用户手写记录。

#### 5.3 脑图节点点击跳视频 & 概览当前章节高亮
- **代码改动落点**：`MindmapPanel.tsx`、`ChaptersPanel.tsx`、`AiViewPanel.tsx`。
- **交互设计**：
  - **脑图点击寻址**：为 `MindmapPanel` 的 SVG 容器挂载事件委托，点击含有 `[mm:ss]` 时间戳的脑图节点文本时，解析毫秒数并调用 `requestSeek(ms)`。
  - **章节跟随高亮**：在 `ChaptersPanel` 中根据播放进度 `currentMs` 自动为当前所处时间段的章节卡片加上左侧强调色竖条（`border-l-2 border-[var(--accent)]`）；当摘要和章节均为空时，在 `AiViewPanel` 中合并展示单一空状态与「✨ 一键生成概览与重点章节」按钮。

---

### 体验域 6：零摩擦模型配置与每日复习触达（Raycast / RemNote 模式）

#### 6.1 大模型服务商预设胶囊 + 一键连通性测试 + 高级任务路由
- **代码改动落点**：`LlmSettingsPanel.tsx`。
- **交互设计**：
  1. **一键预设模板（Provider Presets）**：点击「+ 新增配置」旁提供预设下拉或胶囊：`DeepSeek`（`https://api.deepseek.com/v1` / `deepseek-chat`）、`通义千问`（`https://dashscope.aliyuncs.com/compatible-mode/v1` / `qwen-plus`）、`SiliconFlow`、`OpenAI`、`Ollama 本地`（`http://127.0.0.1:11434/v1`）。
  2. **⚡ 测试连接按钮**：在每张 Profile 卡片底部增加「测试连接」，发起轻量请求验证 Key 与模型名，即时展示 `✓ 可用 (240ms)` 或具体报错提示。
  3. **高级任务模型路由折叠区**：在底部提供可展开的「高级：按任务指定模型」，允许为 `vision_ocr`（课件视觉识别）、`digest`（长视频分块提要）、`assistant`（全局助手）单独绑定不同 Profile，解决纯文本模型（如 DeepSeek）无法处理课件视觉 OCR 的痛点。

#### 6.2 课程库首页顶置「今日待复习」横幅卡
- **代码改动落点**：`LibraryOverview.tsx`。
- **交互设计**：
  - 在 `LibraryOverview` 中订阅 `queries.srs.countDue()`（或 `ipc.srs.countDue`）：
  - 当今日到期卡数量 `dueCount > 0` 时，在「继续学习」上方或首行并列展示 **「🧠 今日待复习 · {dueCount} 张卡片到期」** 卡片，点击直接拉起 `<ReviewSession />`，无需绕道二级仪表盘。

---

## 四、 分阶段实施路线图与验收标准（Implementation Plan）

| 阶段 | 编号 | 任务名称 | 核心修改文件 | 验收标准（Acceptance Criteria） |
| :---: | :---: | :--- | :--- | :--- |
| **Phase 1**<br>核心体验闭环<br>*(最高优)* | **P0-1** | `QuizPanel` 交互式作答与错题入复习 | `QuizPanel.tsx` | 点击单选/判断选项即刻判分并展开解析，支持「仅将错题加入复习」 |
| **Phase 1** | **P0-2** | 工作台面板内联后台转写/处理进度 | `TranscriptPanel.tsx`、`SummaryPanel.tsx` | 视频后台转写中时，文稿/摘要空态实时显示阶段名与百分比，完成后自动刷出内容 |
| **Phase 1** | **P0-3** | 本地单视频导入衔接预处理 + 首页今日待复习卡 | `ImportVideoDialog.tsx`、`LibraryOverview.tsx` | 本地导入视频后可自动或一键触发预处理；首页有到期卡时可直接点击进入复习会话 |
| **Phase 2**<br>工作台效率与零摩擦配置 | **P1-1** | 工作台顶栏选集 Popover + 上下集切换 + 片尾完课卡 | `Home.tsx`、`player/index.tsx` | 点击顶栏 `第 X/Y 集` 弹出选集列表，具备上下集按钮，视频播完弹出测验/下一集引导卡 |
| **Phase 2** | **P1-2** | 自适应一级标签栏 + 二级胶囊全量徽标与状态记忆 | `TabsPanel.tsx`、`MoreStudyPanel.tsx`、`resumeState.ts` | 宽面板下「课件」升入一级栏；「更多」内各胶囊显示课件数/片段数/题数并记忆上次子视图 |
| **Phase 2** | **P1-3** | LLM 预设模板 + 一键测试连接 + 高级任务路由 + 首屏就绪卡 | `LlmSettingsPanel.tsx`、`CourseLibraryView.tsx` | 一键填入主流厂商地址与模型、可测连接延迟、可单独指定视觉/压缩模型、首屏展示 3 步就绪引导 |
| **Phase 3**<br>人机协同与深度联动 | **P2-1** | 笔记工具栏插时间戳/截帧 + 文稿一键入笔记 + 追加生成 | `NotesPanel.tsx`、`NotesToolbar.tsx`、`TranscriptPanel.tsx` | 工具栏可一键插入当前播放时间戳，文稿行可一键追加至笔记，重生成支持「追加在末尾」 |
| **Phase 3** | **P2-2** | 脑图节点点击跳视频 + 概览双空态合并与章节高亮 + 拖拽导入 | `MindmapPanel.tsx`、`AiViewPanel.tsx`、`ChaptersPanel.tsx` | 点击脑图带时间戳节点可跳转播放；播放中自动高亮当前章节；支持拖拽视频/文件夹入库 |
