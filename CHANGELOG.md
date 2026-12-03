# 开发日志（CHANGELOG）

本文档记录 `cyz-teacher-workbench-web` 的架构演进、版本交付与真实完成边界。未经过真机/外网账号实测的能力均明确标出，不混淆“已完成底座”与“待联网实测项”。

---

## 1.4.7

### AI 网阅伴侣四步规范流程与双模型识别卡死修复

- **修复专用 OCR 模型（`PaddlePaddle/PaddleOCR-VL-1.5` 等）无限卡死在「识别学生手写内容」**：
  - 为 `PaddleOCR-VL` 系列模型启用专属单轮请求载荷（`OCR:` 任务提示前缀、`max_tokens: 4096`、`frequency_penalty: 0.1` 抑制循环重复，并在网关不支持 `frequency_penalty` 返回 400 时自动降级重试）。
  - 为所有 AI 请求增加硬超时保护（对话/视觉 95 秒、辅助 OCR 35 秒），超时或失败立即记录 `chat_timeout` / `ocr_error` 并写入脱敏诊断日志；辅助 OCR 成功后同步记录 `ocr_ok` 日志。
  - 辅助 OCR 失败或超时时不再阻塞整体流水线、也不再生成虚假冲突高亮，而是保留主视觉模型复原结果继续判分，并在界面中立即高亮提示真实 OCR 错误详情与原因。
- **智学网伴侣升级为清晰 4 步引导式配置 + 批阅工作台**：
  - **不再一进入就盲目画历史框线**：仅当教师主动框选或显式点击「沿用上次答题区/得分区」时才高亮绘制并启用，并在第 1 步支持即时截图与清晰度/空白页预检报错。
  - **新增第 2 步「框选得分区」**：支持拖动框选网页给分按钮/输入框范围，通过跨 iframe 坐标映射进行坐标剪枝探测（支持跨域 iframe 与 Shadow DOM），大幅降低误抓题号、页码概率。
  - **新增第 3/4 步「上传原题与参考答案 → AI 识别考点与得分点」**：支持同时上传/粘贴/拖拽「原题文字与截图」和「参考答案文字与手写照片」，自动整理题干并提炼可增删改的「核心考点标签」与分段「得分点清单」。
  - **全链路 4 阶段实时监控与分步即时报错**：新增「截取答题区 / 主视觉盲识图 / 辅助 OCR 交叉检验 / 逐点核对判分」实时状态面板与一键「取消识别」；任一步骤配置缺失、图像异常或模型报错均以红框内联即时提示，并提供一键直达诊断日志与重试入口。

## 1.4.6 全局 AI 请求统一 max_tokens = 128000 与小上限网关自适应降级 · 2026-12-03

按需将工作台内所有 AI 模型调用的输出上限统一为 `128000` tokens（`DEFAULT_AI_MAX_TOKENS`），同时保证对较小上限网关与模型的向后兼容：

- **全站统一 `max_tokens: 128000`**（[ai-engine.ts](src/shared/ai-engine.ts)、[ai-proxy.ts](src/main/ai-proxy.ts)、[service.ts](src/main/question-bank/ocr/service.ts)）：
  - 统一参考答案拆点、盲识图、逐点判分、辅助 OCR 识图、学情助教、班主任素材改写以及物理题库识图全部默认以 `max_tokens: 128000` 发起请求，不再对思考模型省略或截短上限，充分覆盖超长手写公式与思考链输出。
- **HTTP 400 上限自适应降级重试**（[ai-proxy.ts](src/main/ai-proxy.ts)）：
  - `chatCompletion()` 与 `runOcr()` 共用上限解析器：当阿里云百炼、智谱或私有中转网关因模型自身单次输出上限小于 `128000` 返回 HTTP 400（如 `valid range is [1, 4096]`、`maximum is 8192`）时，自动解析报错上限降级重试 1 次；若未给出明确数值则自动省略 `max_tokens` 重试 1 次。

---

## 1.4.5 修复 deepseek-flash 等深度思考视觉模型识图超限与分值冲突空正文 · 2026-12-03

基于实机 `ai-diagnostics.log` 定位并彻底解决 `deepseek-flash` 等默认开启深度思考的视觉模型在参考答案拆点与学生答卷盲识图时因思考过程耗尽输出配额导致的 `finish_reason=length` 空正文报错：

- **深度思考模型自适应配额与自愈重试**（[ai-proxy.ts](src/main/ai-proxy.ts)、[ai-engine.ts](src/shared/ai-engine.ts)）：
  - 识别到 `deepseek-flash` / 深度思考模型访问 DeepSeek 官方接口时，自动**省略低额 `max_tokens`**（改为使用服务端 64K 思考上限）并下传 `reasoning_effort: "low"`，避免 `3072 / 4096` 上限将模型截断在推理中途；其他接口上的已知思考模型自动抬升至 `>= 16384`，常规视觉与判分请求提升至 `8192`。
  - 新增**单次自愈重试**（绝不死循环）：任意模型首次若遇到 `finish_reason="length"` 且正文为空，自动去掉 `max_tokens`（DeepSeek Flash 进一步切换 `reasoning_effort="none"`）重试一次；若非深度思考网关以 HTTP 400 拒绝 `max_tokens` 或 `reasoning_effort` 参数，自动解析上限值或裁剪兼容字段后重试一次，并在 `ai-diagnostics.log` 记录 `chat_empty_retry` / `chat_param_retry`。
- **消除未填满分默认值误导与冗余推理提示**（[ZhixueRubricCard.tsx](src/renderer/features/zhixue/ZhixueRubricCard.tsx)、[GradingItemModal.tsx](src/renderer/features/grading/GradingItemModal.tsx)、[ai-engine.ts](src/shared/ai-engine.ts)）：
  - 未显式填写或未从网页爬取得分选项前，不再将占位默认值 `6` 分（智学网快速细则）或 `10` 分（新建细则默认模板）作为 `totalScoreHint` 传给模型，杜绝“图里是 7 分而提示写 6 分”引发模型反复内耗推理。
  - 在参考答案拆点与盲识图系统提示中补充防纠结约束：以图片/原文标注为准、看不清处直接标 `[模糊]` 并简洁输出纯 JSON。

---

## 1.4.4 AI 拆点 JSON 容错增强、深度思考模型兼容与本地 AI 诊断日志 · 2026-12-03

全面解决参考答案「AI 一键拆得分点」在真实理科公式、深度思考（Thinking/Reasoning）模型与代理网关场景下的 `模型未返回有效的 JSON 结构` 问题，并补齐本地脱敏 AI 诊断日志：

- **JSON 容错提取与理科 LaTeX 自动修复**（[ai-engine.ts](src/shared/ai-engine.ts)）：
  - 重写 `extractJsonObject()` 与新增 `repairJsonText()`：自动剥离 `<think>...</think>` / `<thought>` / `<reasoning>` 思考链标签、优先提取末尾 ```` ```json ```` 代码块并用引号感知括号平衡扫描剔除正文前 `{1}` / `{2}` 公式干扰；自动修复 JSON 字符串内未双转义的理科 LaTeX 反斜杠（如 `\frac`、`\Delta`、`\sqrt`、`\times`、`\theta`、`\beta`、`\right`、`\nabla`、`\(F=ma\)`）、字面换行符与尾随逗号。
  - 将参考答案拆点（及盲扫/判分）`max_tokens` 提升至 `4096` / `3072`，降低长公式与思考模型被截断概率；支持 `points` / `scoringPoints` / 顶层数组等多键名兼容。
  - 若首轮视觉模型输出可读纯文本/Markdown 步骤而非 JSON，自动触发 1 次轻量文字推理（`judge`）结构化转为得分点 JSON；若模型返回“无法查看图片”且开启了辅助 OCR，自动走 OCR 兜底或给出明确配置提示。
- **深度思考模型空正文诊断、流式/网关兼容与本地脱敏日志**（[ai-proxy.ts](src/main/ai-proxy.ts)、[ipc-handlers.ts](src/main/ipc-handlers.ts)、[AiSettingsTab.tsx](src/renderer/components/AiSettingsTab.tsx)）：
  - 在 `MainAiProxy` 中识别 `reasoning_content` / `finish_reason=length` 空正文耗尽场景、HTTP 200 `{ error }` 包络、HTML 网页误配提示及偶发 SSE 流式分片，并在报错中附带原始内容预览。
  - 新增本地轮转 AI 诊断日志 `logs/ai-diagnostics.log`（严格脱敏，绝不记录 API Key 与图片 Base64 原图），在「设置 → AI 模型与系统钥匙串」顶部新增「查看诊断日志」一键定位按钮。

---

## 1.4.3 网阅自动爬取跨框架重构与参考答案贴图自动识图拆点 · 2026-12-03

全面重铸「智学网伴侣」得分控件自动探测引擎，并为阅卷细则/参考答案补充剪贴板与拖图自动识图拆点能力：

- **跨源 iframe / Shadow DOM 自动爬取得分选项重构**（[zhixue-crawl-utils.ts](src/main/zhixue-crawl-utils.ts)、[zhixue-view.ts](src/main/zhixue-view.ts)）：
  - 基于 Electron `WebContents.mainFrame.framesInSubtree` 与递归 `shadowRoot` 穿透，解决原先无法进入跨域阅卷子框架或 Web Component 的盲区；新增轻量「复制页面结构诊断」（[ZhixueCompanion.tsx](src/renderer/features/zhixue/ZhixueCompanion.tsx)）。
  - 重写标签解析与聚类评分：兼容小数/半步长（`0.5` / `.5`）、快捷键尾注（`3(F3)`、`3 快捷键3`、`3 · K3`）、`满分(6)` / `零分` / 扣分按钮与表格单元格，同时严格屏蔽顶部 `1..N` 分页条、题号栏与百分比干扰项，识别胜出后自动清除其他框架残留标记。
  - 扩展 Element-UI（`.el-input__inner`）/ AntD / `contenteditable` 无 placeholder 打分输入框识别；提交换卷导致 SPA DOM 重建后，自动触发按钮优先静默重探自愈。
  - 纯输入框模式（仅有框无快捷按钮）自动按当前细则满分与步长生成快捷填分按钮。
- **参考答案 & 得分点支持复制/粘贴/拖入图片自动识图拆点**（[ZhixueRubricCard.tsx](src/renderer/features/zhixue/ZhixueRubricCard.tsx)、[GradingItemModal.tsx](src/renderer/features/grading/GradingItemModal.tsx)、[ai-engine.ts](src/shared/ai-engine.ts)、[ipc-handlers.ts](src/main/ipc-handlers.ts)）：
  - 支持直接 `⌘V` / `Ctrl+V` 粘贴截图、拖放图片、点击「贴图拆点」（基于 Electron 45 `clipboard.read()` 读取系统剪贴板图片）及选图上传，自动调用视觉模型识别公式与分值标注、填入参考答案、拆解得分点并同步满分与步长；若所选模型不支持图片且配置了辅助 OCR，自动走 OCR + 文字推理兜底。
  - 修正「本题评分细则」空答案时状态徽章误标「已就绪」的问题（未填答案/图片时显示「待填答案」）。

---

## 1.4.2 自动更新后彻底清理旧版本残留与安装包 · 2026-12-02

完善应用内自动更新的收尾与磁盘洁净度机制，确保跨版本更新完成后仅保留干净的新版应用，不留旧版程序与安装包垃圾：

- **新增更新残留清理模块**（[updater-cleanup.ts](src/main/updater-cleanup.ts)、[updater.ts](src/main/updater.ts)）：
  - 启动时及检查更新发现已是最新版本/下载新版本前，自动清理 `userData/updates/` 下的旧版本及当前已安装版本目录（含 `.zip` / `.dmg` / `.exe` 与解压暂存 `staged/`）、`apply-update.sh`、中断的 `.part` 临时文件、残缺高版本下载目录及空 `updates/` 根目录，同时清理 macOS 同目录遗留的 `.app.cyz-old` 备份。
  - Windows 端考虑到 NSIS 安装包拉起新版应用时自身进程可能存在 1–3 秒句柄锁，遇到文件占用（`EBUSY` / `EPERM`）时自动安排延迟重试彻底删除 `.exe`。
- **macOS 替换脚本自洁与 LaunchServices 刷新**（[updater-cleanup.ts](src/main/updater-cleanup.ts)）：
  - 新版 `.app` 覆盖就位后调用 `lsregister -f` 刷新系统注册信息，删净 `.cyz-old` 备份与下载暂存目录并在拉起新版后自删 `apply-update.sh` 与空 `updates/` 目录。
- **升级版本渲染缓存刷新与设置页可见反馈**（[index.ts](src/main/index.ts)、[vault.ts](src/main/vault.ts)、[SettingsModal.tsx](src/renderer/components/SettingsModal.tsx)）：
  - 在 `preferences.json` 记录 `lastAppVersion`，检测到版本升级或执行了清理时刷新 `defaultSession` 静态渲染缓存与代码缓存（绝不触碰个人资料库、系统钥匙串 AI 密钥或智学网 `persist:zhixue` 登录态），并在「设置 → 资料库与版本更新」展示已清理项数与释放空间。

---

## 1.4.1 智学网伴侣画面自适应与可收起调宽侧栏 · 2026-12-02

优化「智学网伴侣」窄视口显示与侧栏操控体验，并修复月初演示数据初始化日期边界：

- **右侧「AI 网阅控制台」可收起 + 可拖拽调宽**（[ZhixueCompanion.tsx](src/renderer/features/zhixue/ZhixueCompanion.tsx)、[vault.ts](src/main/vault.ts)）：
  - 新增「收起侧栏 / 展开 AI 控制台」按钮与收起后的窄边快速展开栏，支持全宽浏览左侧网阅页面。
  - 左右分栏新增竖向拖拽分隔条（支持 `280–620px` 自由调节、双击恢复默认 `380px`），并将收起状态与面板宽度持久化到 `preferences.json`。
- **左侧内嵌网页「自适应宽度」与手动缩放**（[zhixue-view.ts](src/main/zhixue-view.ts)）：
  - 默认开启「适应宽度」，在加载宽屏页面（如智学网 1200px 登录页）或调整窗口/侧栏宽度时自动计算 `zoomFactor` 适配左侧视口，避免画面被横向裁切。
  - 地址栏新增 `35%–150%` 手动缩放控制条（按站点域名独立记忆），同步换算 `pickRegion` 与 `setRoiHighlight` 的 CSS↔DIP 坐标，保证缩放后框选读取区精准无偏移。
- **修复月初演示数据跨月边界问题**（[demo-seed.ts](src/main/repositories/homeroom/demo-seed.ts)）：
  - 当本地日期处于每月 1–2 号时，自动将演示班点检与沟通样例收敛至当月，保证月度统计与班会计数正确。

---

## 1.2.0 融合「带班工作台」：教室可视化点检、家校沟通台账、月度统计与德育素材库 · 2026-11-22

全面融合中学班主任高频日常带班能力，与现有本地 SQLite 资料库、花名册实体、矢量像素教室、学生成长档案抽屉与主进程 AI 引擎深度闭环：

- **新增左侧核心空间「带班工作台」**（[HomeroomWorkspace.tsx](src/renderer/features/homeroom/HomeroomWorkspace.tsx)、[Sidebar.tsx](src/renderer/components/Sidebar.tsx)）：
  - 顶栏集成 6 段动态问候与 4 个交互预警胶囊（`今日待办`、`今日已办结`、`待跟进家长`、`待落实安全`），点击胶囊直达对应列表。
  - **今日带班与待办**（[DailyPlanTab.tsx](src/renderer/features/homeroom/DailyPlanTab.tsx)）：4 项带班打卡 + 近 7 天记录表、8 大分类 + 3 级优先级 + 6 个常用模板 + 今日/本周双进度条 + 一键「延后一天」、右侧集成课堂/备课专注倒计时器（增量分钟结算，修复暂停重复累加问题）与「今日带班记」时间戳流水账。
  - **家校沟通台账**（[CommsLedgerTab.tsx](src/renderer/features/homeroom/CommsLedgerTab.tsx)）：结构化四联单（事由/学生表现/家长反馈/共商整改方案 + 跟进日期），直接绑定本班花名册学生，点击学生姓名直达个人成长档案抽屉对照成绩曲线；编辑记录时保留原跟进状态。
  - **班级月度统计**（[MonthlyStatsTab.tsx](src/renderer/features/homeroom/MonthlyStatsTab.tsx)）：支持**「教室座位点检自动汇总 + 月底手动微调覆盖」**双模式，自动联动班会打卡与家校沟通次数，采用跟随 7 套主题色板的 Apache ECharts 7 维横向柱状图展示出勤率、作业完成率与安全回执落实率。
  - **德育安全素材库与工作备忘录**（[MaterialsAndMemosTab.tsx](src/renderer/features/homeroom/MaterialsAndMemosTab.tsx)、[homeroom-materials.ts](src/shared/homeroom-materials.ts)）：内置防溺水、校园防欺凌、交通安全、考前心理疏导、文明礼仪教育 5 大离线主题 × 4 板块文案，一键复制/本地收藏，并支持调用主进程 AI（零学生隐私外发）按本班情况定制改写；右侧集成 6 色标签工作备忘录与全文秒搜。
- **深度打通「互动教室」与「学生成长档案」**：
  - [ClassroomWorkspace.tsx](src/renderer/features/classroom/ClassroomWorkspace.tsx) / [VectorClassroom.tsx](src/renderer/features/classroom/VectorClassroom.tsx)：新增「快速点检」模式（在矢量座位图上直接点选晨检考勤/作业缺交/安全回执/违纪学生，自动计入月度统计并自动完成晨检打卡）、悬浮专注倒计时器，以及有待跟进家校沟通学生的座位琥珀色角标。
  - [StudentProfileDrawer.tsx](src/renderer/features/classroom/StudentProfileDrawer.tsx)：新增「家校与日常」页签，一屏聚合该生的考勤/作业/回执异常统计与个人家校沟通台账。
  - [db.ts](src/main/db.ts) / [homeroom.ts](src/main/repositories/homeroom.ts)：扩展 7 张原生 SQLite 表无缝兼容既有 Vault，演示班自动注入带班样例数据，`⌘K` 命令面板支持搜备忘录与直达带班工作台。

---

## 1.1.0 7 套预设主题引擎、macOS 原生真透明毛玻璃与原创图标 · 2026-11-21

在 v1.0.0 桌面端架构基础上，全面升级多风格主题引擎、系统级窗口材质与原创桌面图标：

- **7 套精雕预设主题一键切换**（[themes/index.ts](src/renderer/themes/index.ts)、[tokens.css](src/renderer/themes/tokens.css)、[SettingsModal.tsx](src/renderer/components/SettingsModal.tsx)）：
  - 在「现代暖白工作室」「深夜护眼工作室」之外，新增 **「晨雾毛玻璃」「极光深玻」「日系樱雪手账」「羊皮纸墨书房」「复古暖像素学园」** 共 7 套预设风格。
  - 升级设置页「外观与主题风格」为桌面微缩效果图画廊，并在全局 `⌘K / Ctrl+K` 命令面板支持直接搜索主题名（如“毛玻璃”“樱花”“像素”“羊皮”）1 秒切换；侧栏快捷按钮智能配对深浅切换（如「晨雾毛玻璃 ↔ 极光深玻」）。
- **macOS 原生真透明毛玻璃 + Windows 智能适配**（[src/main/index.ts](src/main/index.ts)、[theme-meta.ts](src/shared/theme-meta.ts)）：
  - **macOS**：选择「晨雾毛玻璃」或「极光深玻」时自动启用原生 `vibrancy: 'under-window'` 与 `nativeTheme.themeSource` 联动，实现 120Hz 硬件级实景透出桌面壁纸；切回不透明主题自动关闭透明材质。
  - **Windows**：在 Windows 11 上自动启用原生 `Acrylic` 磨砂材质，在 Windows 10 上优雅回退至高通透柔光弥散毛玻璃与 CSS `backdrop-filter: blur(20px)`，避免黑底或花屏。
- **矢量教室与 ECharts 深度联动**（[VectorClassroom.tsx](src/renderer/features/classroom/VectorClassroom.tsx)、[ExamCenter.tsx](src/renderer/features/exams/ExamCenter.tsx)）：
  - 每套主题独立适配教室地板、窗光与黑板质感（樱花主题新增春日粉光与微飘花瓣、极光深玻新增晚自习暖灯氛围、像素学园新增 2px 胡桃像素描边与轻硬投影名牌、羊皮书房启用宋体书卷排印与朱砂红笔强调色）；ECharts 柱状图联动切换冰川蓝/极光青渐变、樱花抹茶交替与像素描边柱条。
- **原创桌面应用图标**（`build/icon.icns`、`build/icon.ico`、`build/icon.png`）：
  - 定制「温润米纸 × 橡木框黑板 × 松林绿成长星轨 × 黄铜粉笔」Apple 超椭圆透明图标，完整嵌入 macOS `.dmg` 与 Windows `.exe`。

---

## 1.0.0 独立桌面端架构与工作室级 UI 全面重构 · 2026-11-21

依据甲方审查与正式技术选型记录（[decisions-desktop-tech-stack.md](docs/decisions-desktop-tech-stack.md)），彻底抛弃 16.9 MB 单文件 HTML + 浏览器 IndexedDB 的旧形态，重构为 **Electron 45 + Node.js 24 原生 `node:sqlite` + React 19 + Tailwind CSS v4 + Apache ECharts 6** 独立跨平台桌面客户端（首选 macOS `.dmg`，同时从 macOS 零原生依赖交叉构建 Windows 绿色版 `.zip`）。

### 核心架构重构
- **Obsidian 式本地资料库（Vault）+ 原生单文件 SQLite**（[db.ts](src/main/db.ts)、[vault.ts](src/main/vault.ts)、[photo-store.ts](src/main/photo-store.ts)）：
  - 所有班级、花名册、排座方案、统一考试成绩、手写批阅细则与记录统一存于资料库目录（默认 `~/Documents/cyz教师工作台`）的 `workbench.sqlite`（`DELETE` 日志模式，适配 iCloud / 坚果云单文件同步），答卷照片按内容哈希直存磁盘 `photos/<examId>/<sha256>.<ext>` 彻底告别内存膨胀。
  - 新增 `withTransaction` 可重入 `SAVEPOINT` 嵌套事务保护、**软删除回收站**（可随时恢复；彻底清空时自动回收磁盘孤立照片）与**成绩修改留痕（`score_audit_logs`）**。
- **系统钥匙串加密 + 主进程零跨域 AI 代理**（[keychain.ts](src/main/keychain.ts)、[ai-proxy.ts](src/main/ai-proxy.ts)）：
  - API Key 经 Electron `safeStorage` 原生系统钥匙串加密后存于 `userData/ai-config.json`，绝不写入可共享的 Vault 文件夹；所有大模型 / VLM / HTTP OCR 请求由主进程发起，彻底根除浏览器 CORS 拦截。
  - 保留并提纯两段防幻觉盲识图引擎（[ai-engine.ts](src/shared/ai-engine.ts)），新增**隐私透明只读学情对话抽屉**（仅汇总统计指标，不外发学生姓名/学号）。
- **独立净室内置「智学网 / 通用网阅伴侣」**（[zhixue-view.ts](src/main/zhixue-view.ts)、[ZhixueCompanion.tsx](src/renderer/features/zhixue/ZhixueCompanion.tsx)）：
  - 采用 Electron 原生 `WebContentsView` 与独立持久化会话分区（`persist:zhixue`），持久保持智学网 / 七天网络 / 好分数登录态，免装浏览器扩展；支持原生 `capturePage()` 截屏送入统一评分细则与 AI 引擎，并由教师显式触发填入打分框（绝不盲目自动提交）。

### 前端美学与深度业务打通
- **工作室级设计语言 + 可扩展 Design Token 主题引擎**（[tokens.css](src/renderer/themes/tokens.css)、[themes/index.ts](src/renderer/themes/index.ts)）：
  - 首发精雕双旗舰主题：`studio-light`（温润米纸 × 雾面黑板松林绿）与 `studio-dark`（深夜工作室炭灰 × 柔和翡翠绿），支持侧栏一键切换并同步更新矢量教室与 ECharts 配色，预留多主题扩展接口。
  - 新增全局 `⌘K / Ctrl+K` 命令面板（[CommandPalette.tsx](src/renderer/components/ui/CommandPalette.tsx)），毫秒级直达任意学生成长档案、考试与主题切换。
- **自适应矢量像素教室 + WebP 资产瘦身 81.5%**（[VectorClassroom.tsx](src/renderer/features/classroom/VectorClassroom.tsx)、[SpriteArt.tsx](src/renderer/features/classroom/SpriteArt.tsx)）：
  - 废除拉伸变形的 `room.png`，重绘支持 `1×1` 至 `12×16` 任意尺寸零变形缩放的矢量建筑教室（木地板纹理、日光窗影、橡木框黑板、讲台与过道标线），保留 29 位像素角色与课桌并转为 WebP 外置资产（`9.99 MB → 1.85 MB`）。
  - 打通**按考试成绩一键智能排座**（蛇形均衡 / 强弱帮扶 / 高分靠前 / 小组均衡）与**点击任意座位直开学生成长档案抽屉**（ECharts 个人得分 vs 班级均分趋势曲线 + 历史答卷缩略图）。
- **统一考试中心（原成绩册 + 主观题阅卷深度合一）**（[ExamCenter.tsx](src/renderer/features/exams/ExamCenter.tsx)、[GradingWorkbenchTab.tsx](src/renderer/features/grading/GradingWorkbenchTab.tsx)）：
  - 同一场考试下整合「成绩分析与明细」与「手写阅卷与讲评」，确认手写题得分后**自动实时回填**至考试总表并参与 ECharts 分数段柱状图点击筛选与多考趋势分析。

### 本轮验证记录
- `npm run typecheck`：主进程 + 渲染进程双严格 TypeScript 检查 0 错误。
- `npm test`：**10 / 10** 项核心单元测试全部通过（含 Vault + `node:sqlite` 全链路、嵌套事务 `SAVEPOINT`、系统钥匙串加密、AI 两段防幻觉与 OCR 交叉标黄、P0 成绩单公式与多行表头识别）。
- **Electron 45 实机启动与 9 场景视觉截图验收**：在真实 Electron 生产构建包中逐一验证欢迎页、6 张 WebP 像素精灵 `200 OK` 加载、32 人一键演示班、矢量教室（浅色/深色）、学生成长档案 ECharts 折线图、统一考试中心 ECharts 柱状图（浅色/深色）、花名册、手写阅卷标签页、设置中心与智学网伴侣视口挂载，**0 运行时报错**。
- **待用户实机核验项**：需由教师使用真实 DeepSeek / 视觉大模型 API Key 联网实测手写照片 AI 判分，以及使用真实智学网账号在「智学网伴侣」登录并验证实际打分框填入体验；Windows 绿色版 `.zip` 需在 Windows 实体机解压双击验收。

---

## 历史记录（v0.x 单文件 HTML 原型阶段）

### 0.6.0-ai-grading-p1 AI 智能阅卷核心引擎（第 1 期） · 2026-11-19

按重新规划的 V3.1 方案完成**第 1 期（工作台内置核心引擎）**落地，彻底取代过于繁琐的 V2 旧规划：

### 新增核心能力
- **统一模型 + 分阶段自定义配置**（[provider.ts](src/modules/assistant/provider.ts)、[AssistantSettings.tsx](src/ui/AssistantSettings.tsx)）：
  - 复用工作台既有 AI 连接作为统一默认模型；并在「智能阅卷分工与 OCR」页签支持**阶段一盲识图模型（VLM）**与**阶段二得分点采纳模型**各自一键切换「跟随统一模型」或「单独自定义」（内置通义千问 VL / 硅基流动 VL / 豆包视觉 / 本机 Ollama 快捷模板）。
  - 支持 3 档可选**辅助交叉核对 OCR**（关闭单路轻模式 / 独立视觉 OCR 模型 / 本地或云端 HTTP OCR 如 Pix2Text、PaddleOCR，本机 `localhost` 可免 Key）。所有 API Key 仅存当前会话内存，不入库不进备份。
- **可移植 AI 阅卷核心引擎**（[ai-engine.ts](src/modules/grading/ai-engine.ts)，零 UI/数据库依赖，第 2 期智学网伴侣端可直接复用）：
  - **参考答案一键拆得分点**（集成于 [ItemEditor.tsx](src/ui/grading/ItemEditor.tsx)）：支持粘贴参考答案文字或上传参考答案照片，AI 自动拆解为带分值与步长的小题得分点清单。
  - **本地图像前置闸门**：借鉴 `AI-Marker-Suite` 实坑经验，内置尺寸残片废图拦截（如 `942×4`）与 Otsu 灰度二值化空白卡检测，疑似空白卷触发硬红线停机提醒人工而非静默判 0 分。
  - **防幻觉两段解耦流水线**：阶段一「盲识图 VLM + 并行 OCR 交叉比对」**严禁传入参考答案**，专门核对数字、小数点、正负号与物理单位（如 `m/s²`、`N`、`kg`）；阶段二仅依据扫描复原文本对照得分点逐条采纳，并由程序**核验所引用学生原文（quote）真实存在**且调用既有 `score-policy.ts` 确定性累加总分。
  - **4 维客观置信度引擎（0–100）+ 可调“半自动功率”滑块**（[AiScanView.tsx](src/ui/grading/AiScanView.tsx)）：综合 OCR 一致性（40）+ 笔迹与图像闸门（20）+ 采分确定性与原文锚定（25）+ 规则合法性（15），配合冲突硬封顶（OCR 分歧 ≤65%、无 OCR ≤82%、潦草 ≤75%、存疑 ≤78%、虚假引用 ≤60%）与 **4 条不可逾越硬红线**（废图/空白/无法辨认、规则非法或自相矛盾等强制归零 0% 停机）。提供 4 档预设（`纯把关 100%` / `稳健挡 88%` / `提速挡 78%` / `强力挡 68%`）及连续滑块。
- **扫描内容可视化输出区 & AI 智能批阅台**（[AiBatchWorkbench.tsx](src/ui/grading/AiBatchWorkbench.tsx)、[ReviewEditor.tsx](src/ui/grading/ReviewEditor.tsx)、[GradingCenter.tsx](src/ui/grading/GradingCenter.tsx)）：
  - 扫描内容输出区自动将 VLM 与 OCR 存在数值/单位分歧的片段**标黄高亮**，提供一键「采用 OCR 值」与「手动修正并按修正内容重算得分点」。
  - 在「3. AI 智能批阅台」支持**本班待评答卷批量批阅**与**免绑花名册的快速照片/粘贴截图试测**：置信度达标时展示 1.5 秒可按 `Esc` 拦截的倒计时自动确认下一份；置信度不足或触红线立即暂停并播放温和提示音提醒人工接管。

### 本轮验证记录
- `npm run check`：strict TypeScript 检查 0 错误；65 个源码文件模块边界检查通过（网络 `fetch` 严格收敛于 `provider.ts`）。
- `npm test`：**27 / 27** 项单元测试通过（新增 [ai-grading-engine.test.ts](tests/ai-grading-engine.test.ts) 覆盖统一/自定义路由、Otsu 空白与废图闸门、物理数值/单位 OCR 冲突标黄、盲识图隔离、原文引用核验、可调功率阈值与硬红线熔断、参考答案拆点）。
- `npm run build` & `npm run test:browser`：单文件成品 [dist/index.html](dist/index.html)（`16,924,266` 字节，SHA-256 `660decde41b22d44522094e18bb3e7eaa337737264827cdaed85dde92da53f2d`）构建与成品完整性校验全绿；新增 UI 类名静态校验 0 缺失。
- **待实机验证**：真实视觉大模型与 OCR API 的联网实测、真实学生手写照片的准确率调优，以及第 2 期智学网伴侣端接入。

---

## 0.5.2+ 前端人机工效重构与架构瘦身 · 2026-11-19

在独立工作区副本（`教师个人系统-gemini/cyz-teacher-workbench-web`）内完成全站前端人机工效重构与方案 A 代码瘦身；原目录未改动，所有业务数据模型、持久化事务、备份兼容性与 7 张内置像素素材保持不变。

### 界面与人机工效升级
- **统一工作台架构与视觉体系**：改用深松墨绿可收起左侧导航栏（集成教师名片、班级切换、四大工作区、底部自动保存状态与备份/AI 入口）+ 温润米白主画布；通过合规 URL Hash（`#c=...&t=...`）在刷新后保持当前班级与页面，不引入 `localStorage`。
- **新手友好与白话文案**：新增首次打开双卡片欢迎页与新班 3 步起步引导条；统一全站拖拽上传区（Dropzone）、状态徽章、分页器与教师日常中文提示，消除“工作副本/事务/派生图”等工程师黑话带来的操作焦虑。
- **教室与排座升级**：日常教室新增「快速找人」搜索定位脉冲高亮，强化 48 人满班姓名牌可读性；排座模式新增 `行 × 列` 步进器与实时容量预警、带具体动作说明的撤销按钮、角色选择器本班已用人数角标。
- **名单与成绩单向导化**：
  - 名单导入重构为 2 步向导，自动侦测分隔符与中文表头，提供「一键排除全部错行」和「全部勾选更新」。
  - 成绩单导入由 690 行单页长表单重构为 **4 步固定底栏向导**（选文件/粘贴 → 点击预览行设表头与色标列 → 核对纠错 → 汇总确认），底栏就近提供「刷新核对结果」；从成绩页点「修订本场」自动带入原考试名与日期。
  - 成绩分析页新增 6 项 KPI 卡片、**点击分数段柱条直接筛选学生**的交互分布图、点击表头排序、匿名/实名导出弹窗，以及轻量化隐私透明的 AI 问数卡片。
- **手写人工阅卷与安全中心升级**：明确区分「成绩册分析」与「答卷阅卷与讲评」并在空态互相指引；细则编辑改为小题嵌套卡片并实时校验分值；答卷准备新增**鼠标拖拽框选裁剪**（替代手填像素坐标）；打分复核新增一键点选快捷分值胶囊；知识点映射新增实时 100% 权重进度条与一键均分；备份抽屉新增恢复前后对比预览卡。

### 方案 A 架构瘦身与代码整理
- `src/` 总行数由原版 **12,751 行**（初版重构 18,526 行）精简至 **11,051 行**（前端界面与样式层由原版 7,530 行降至 **5,809 行**，减少 22.9%）。
- 拆分巨型单文件：将原 `App.tsx`（1,163 行）拆分为 [App.tsx](src/app/App.tsx)（604 行）、[Sidebar.tsx](src/ui/Sidebar.tsx)、[ClassroomView.tsx](src/ui/ClassroomView.tsx)、[RosterView.tsx](src/ui/RosterView.tsx)；将成绩导入拆分为 [GradeImportDialog.tsx](src/ui/gradebook/GradeImportDialog.tsx) 与 [GradeImportSteps.tsx](src/ui/gradebook/GradeImportSteps.tsx)；图标收敛为数据驱动 [Icons.tsx](src/ui/Icons.tsx)（55 行）；全站样式 [styles.css](src/ui/styles.css) 由 1,477 行收敛至 **460 行**。

### 本轮验证记录
- `npm run check`：strict TypeScript 检查 0 错误；62 个源码文件模块边界检查通过。
- `npm test`：22 / 22 项业务、导入、公式、多班、备份与只读 AI 单元测试通过。
- `npm run build` & `npm run test:browser`：单文件成品 [dist/index.html](dist/index.html)（`16,852,150` 字节，SHA-256 `0c927f796c5d1bd9e0cdfae888169faa04f1a02caa0580d8e81b853b929d5904`，7 张像素图各嵌入一次、0 外部资源）及浏览器辅助测试页构建通过；JSX 类名静态核查 0 缺失。
- **尚待人工实机验收**：本轮未通过自动浏览器完成视觉截图回归（受限于环境内置 webview 故障），需由教师在 Chrome / Safari / Windows 实机双击 `dist/index.html` 验收真实画面、DPI 与真实模型连通性。

---

## 0.5.2 物理均分只读版 · 2026-11-19

- 在“成绩单与分析”新增固定问题只读 AI 查询（`grades.physics_mean`），支持 DeepSeek 官方与自定义 OpenAI 兼容接口的会话 Key 配置。
- 查询时仅外发当前班级名、考试上下文、物理列名及均分/有效人数汇总，学生姓名、学号和个人分数留在本机；新增同名考试与多物理列消歧及单元测试。

## 0.5.1 成绩导入 P0 整改候选版 · 2026-11-18

- 修复无缓存公式单元格、排名子列误判科目、多班合表筛选与空班级汇总行排除原因错误。
- 补充 P0 验收样表与自动化测试。

## 0.5.0 成绩单导入与分析候选版 · 2026-11-17

- 按用户优先级调整，暂缓 AI 阅卷后续批次，优先落地 Excel / CSV / 粘贴成绩单本地 Web Worker 解析、多行表头与列映射、学生绑定与单元格更正、版本修订、统计分析与 CSV / HTML 导出。
- 预留工具型 AI 助手提案/授权契约与连接配置面板。

## G0 / G1 / G5a 人工阅卷底座与讲评候选版 · 2026-11-17

- 落地带图片附件的 Dexie v2 持久化与纯手写完整 ZIP 备份协议（G0）。
- 实现本地人工阅卷全流程（G1）：建题、小题与评分点细则草案/冻结、答卷图片导入/旋转/裁剪、逐点草稿与教师确认、改分留痕。
- 实现确认成绩矩阵、缺考管理、加权知识点映射与得分率统计、匿名/实名 CSV 与离线 HTML 导出（G5a）。
- AI 自动识图初评、试改校准、批处理队列与双评仲裁（G2/G3/G4）列为后续批次，当前暂缓。

## M1 基础版 · 2026-11-03 ~ 2026-11-04

- 完成独立单文件 React / TypeScript 教师工作台基础版：多班级管理、学生花名册与 CSV/粘贴导入、29 角色图集精确裁切与性别匹配、互动像素教室、拖动实时交换预览与撤销、Dexie 事务持久化与 JSON 备份恢复。
