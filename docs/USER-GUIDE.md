# Agent Archive Viewer 用户操作手册（零门槛快速上手与界面导览）

> 适用版本：`v0.3.7` · 运行环境：Node.js `>=22.16.0`（零外部 npm 依赖，100% 离线前端）
> 完整 CLI 参数、环境变量、JSON 配置键与 HTTP API 字典请查阅 **[配置与技术参考手册（MANUAL.md）](MANUAL.md)**。

---

## 0. 30 秒看懂它解决什么问题

在日常使用多个 AI 编程助手（**T3 Code、Claude Code、Codex CLI、Gemini CLI、Aider、OpenCode、DeepSeek Harness (DSH)** 以及本地 **Markdown 复盘笔记**）时，历史排障对话、命令回执与关联代码往往散落在不同目录和 SQLite/JSONL/Zstandard 格式中，难以跨工具回溯。

**Agent Archive Viewer** 提供一个**只读、本地优先、零运行时依赖**的 Web 工作台：
- **开箱即用全文检索**：T3 和 DSH 只读查询各自的原生索引；Markdown、Claude、Codex、Gemini、Aider 和 OpenCode 使用派生的增量 SQLite FTS5 缓存（`~/.cache/agent-archive-viewer/search-index.sqlite`），缓存不可用时回退到直接文件扫描。无需安装外部数据库或向量服务。
- **左看对话、右读源码**：点击对话中提到的任意 `file://`、绝对路径或相对路径文件（支持 `:行号` 定位），右侧自动分屏展开语法高亮源码、Markdown（含 Mermaid 流程图）、`.diff`/`.patch` 补丁或图片/SVG，并支持一键在 VS Code / Cursor（含 Remote-SSH）中打开。
- **全链路只读与自动脱敏**：所有源数据库以 `readOnly` + `PRAGMA query_only = ON` 打开；会话展示、工作区预览与 Markdown 导出均自动经过 20 类密钥脱敏，敏感配置文件（如 `.env`、`*.local.json`、私钥）前后端同步拦截。
- **可选跨仓库检索插件（Optional Add-on）**：当你需要跨多个 Git / Forgejo 裸镜像做全分支 `git grep`、中文 `jieba` 分词或三路混合检索对比时，可按需一键挂载 [`gitea-search-mcp`](https://github.com/offzen/gitea-search-mcp) 或任意只读检索 MCP。

---

## 1. 环境准备与 3 分钟首次启动

### 1.1 检查运行依赖

| 依赖项 | 是否必备 | 版本要求与用途 |
| :--- | :---: | :--- |
| **Node.js** | **必备** | `>= 22.16.0`（推荐 Node 22 LTS 或 24 LTS；提供无实验标记的内置 `node:sqlite` 与 FTS5） |
| **`zstd` 命令行** | **按需** | 仅在读取 **DSH** 多帧 `.v4.jsonl.zstd` 会话归档时需要；不使用 DSH 源可免装 |

如需安装 `zstd`：
- **Debian / Ubuntu**：`sudo apt-get update && sudo apt-get install -y zstd`
- **macOS (Homebrew)**：`brew install zstd`
- **Windows (winget / Chocolatey)**：`winget install Meta.Zstandard` 或 `choco install zstd -y`

---

### 1.2 三种常见启动方式（任选其一）

#### 方式 A：本机桌面零配置直跑（最简体验）

无需 `npm install`（项目零外部 npm 依赖），克隆源码或解压 Release `.tgz` 后直接运行：

```bash
git clone https://github.com/offzen/agent-archive-viewer.git
cd agent-archive-viewer

# 自动探测本机 ~/.t3、~/.claude、~/.codex、~/.gemini、OpenCode 会话并监听 127.0.0.1:3080
node bin/archive-viewer.mjs
```

在浏览器打开 **`http://127.0.0.1:3080`** 即可开始检索与阅读。

> 💡 **想自定义目录（如添加 Markdown 笔记目录或额外源码工作区）？**
> ```bash
> # 生成初始配置文件（自动设置 0600 私有权限），编辑后通过 --config 启动
> node bin/archive-viewer.mjs init --out ./archive-viewer.local.json
> node bin/archive-viewer.mjs --config ./archive-viewer.local.json --md-dir ~/notes --root ~/projects
> ```

#### 方式 B：远程 Linux 开发机 / 云服务器（推荐 SSH 本地端口转发）

如果你的 AI 会话与代码都在远端 Linux 服务器上，**无需开放公网防火墙端口**——在远端保持默认 `127.0.0.1:3080` 运行，在本地电脑终端执行一条 SSH 转发命令：

```bash
# 远端服务器启动（可配合 --ssh-host 指定你的 SSH 主机别名，方便点击一键跳 VS Code Remote-SSH）
node bin/archive-viewer.mjs --ssh-host my-dev-box

# 本地电脑终端建立端口转发
ssh -N -L 3080:127.0.0.1:3080 my-dev-box
```

随后在本地浏览器访问 `http://127.0.0.1:3080`——全程走 SSH 加密隧道，免公网暴露、免输访问令牌。

#### 方式 C：局域网访问或 Docker 容器部署（强制令牌保护）

为防止历史对话与源码在非回环网络裸奔，监听 `0.0.0.0` 或局域网 IP 时**必须设置访问令牌**（`--auth-token` 或环境变量 `ARCHIVE_VIEWER_TOKEN`）：

```bash
# 原生监听非回环地址
ARCHIVE_VIEWER_TOKEN="请替换为高强度随机口令" node bin/archive-viewer.mjs --host 0.0.0.0 --port 3080

# 或使用 Docker 容器（镜像默认非特权 USER node 运行并内置 /healthz HEALTHCHECK；宿主机常驻参见 examples/archive-viewer.service）
docker build -t agent-archive-viewer .
docker run --rm -p 127.0.0.1:3080:3080 \
  -e ARCHIVE_VIEWER_TOKEN="请替换为高强度随机口令" \
  -v "$HOME/.claude/projects:/data/claude:ro" \
  agent-archive-viewer --no-auto-discover --claude-dir /data/claude
```

首次在浏览器打开页面时会自动弹出令牌登录框；校验通过后服务端下发 `HttpOnly; SameSite=Strict` 会话 Cookie（HTTPS 下自动附加 `Secure`）。

---

## 2. Web 工作台界面全景导览

```mermaid
flowchart TB
    subgraph Top["顶部双栏工具区 (Header)"]
        T1["第一行：◧ 侧栏开关 · 状态徽章(点击查索引诊断)<br/>数据源切换栏 (🌐 全部 / ⭐ 收藏 / T3 / DSH / Claude / … / 🔌 扩展检索)<br/>🔄 热重载 / EN·中 / ⚙️ 编辑器 / ⌨️ 快捷键 / 📖 帮助"]
        T2["第二行：🔍 全文搜索框 + 搜索/重置 · 角色过滤 (用户/助手)<br/>时间范围 (今天/7天/30天/自定义) · Regex 正则 · A-/A+ 字号 / ↔ 页宽 / ☀️ 主题"]
        T1 ~~~ T2
    end

    subgraph Body["下方三栏弹性工作区 (Workbench)"]
        Left["左侧边栏 (Sidebar)<br/>💬 会话列表 (项目/冷热分组)<br/>📁 工作区文件树与快速过滤"]
        Center["中间主阅读区 (Session / Help Reader)<br/>☆ 收藏 · 📑 大纲导航 · 🔍 会话内查找<br/>📁 浏览工作区 · ⚡ 唤醒冷会话 · 导出 MD"]
        Right["右侧分屏抽屉 (ViewerKit Drawer · 按需展开)<br/>多标签页 · 拖拽调宽 · 代码高亮 / Diff 着色<br/>Markdown + Mermaid · 图片/SVG 预览 · 一键打开 IDE"]
    end

    T2 --> Left
    T2 --> Center
    T2 --> Right
    Left -->|"点击会话"| Center
    Left -->|"点击文件"| Right
    Center -->|"点击对话内文件路径 / 代码引用"| Right
```

### 2.1 跨源检索、日期筛选与星标收藏

1. **切换检索范围**：
   - 点击顶栏 **`🌐 全部`**（`All Sources`）可一键并行检索本机所有已启用的 Agent 会话源，每条命中卡片会清晰标出所属来源标签（如 `t3`、`claude`、`codex`）。
   - 点击具体数据源胶囊（如 `T3 Code`、`Claude Code`），左侧边栏上方会出现**项目 / 目录分组胶囊**（DSH 源按 `Hot` 活跃层与 `Cold` 冷归档层分组），方便聚焦单一项目。
2. **组合过滤条件**：
   - **角色过滤**：在支持角色索引的数据源中，可限定只搜 `仅用户提问` 或 `仅助手回复`（快速找回自己提过的 Prompt 或助手给出的最终方案）。
   - **时间范围与浏览器本地时区显示**：Web 界面中的会话卡片、提问大纲、阅读器头部起止时间、消息气泡时间、结案提示与诊断同步时间均自动按**当前浏览器本地时间**（`YYYY-MM-DD HH:mm[:ss]`）展示，鼠标悬停可同时查看带 `UTC±HH:MM` 偏移的完整本地时间与原始 `UTC` 时间；顶栏时间筛选支持 `今天`、`近 7 天`、`近 30 天` 及 `自定义起止日期`（自动按浏览器本地自然日 `00:00:00.000 ~ 23:59:59.999` 转为 ISO 时刻闭区间下推至底层索引过滤，即便服务端运行在 UTC 容器内也能与浏览器自然日严格对齐；T3 会话列表与检索标题回退分支按真实末条对话时间 `lastMessageAt` 排序与日期过滤，正文检索命中则按匹配消息时间过滤并按相关度/消息时间排序，避免批量结案刷新 `updated_at` 导致旧会话置顶或误匹配 `今天`）。
   - **已结案标记与过滤（`SETTLED` / `隐藏已结案`）**：对于声明 `settledFilter` 能力的数据源（如 `T3 Code`）及包含该源的 `🌐 全部` 视图，顶栏会显示 **`隐藏已结案`**（`Hide settled`，状态保存在 `localStorage['aav_hide_settled_v1']`）开关，支持服务端同步过滤已结案会话与纯结案项目胶囊；会话卡片与主阅读区标题旁会渲染 **`SETTLED`** 徽章（`⭐ 收藏` 视图不会静默隐藏已收藏的结案会话）。
   - **安全正则（`Regex`）**：勾选后支持正则表达式匹配（内置静态重叠量词防护、探针预筛、独立 `5s` 执行超时与普通任务 `30s` 分离；每个字段仅匹配前 `32,768` 个 UTF-16 码元，超长字段会在 HTTP 响应返回 `regexFieldCapped: true` 并在界面给出截断提醒，含零命中场景）。
   - **分组标签栏高度调节（`.group-resizer`）**：点击具体数据源出现多行项目/分组胶囊时，可拖动胶囊栏与状态行之间的分隔条调整最大高度（默认 `184px`、最小 `48px`，上限动态取会话栏高度的 `72%` 且为列表预留 `100px`），也支持键盘焦点调节（`ArrowUp`/`ArrowDown` ±`16px`、按住 `Shift` ±`48px`、`Home`/`End` 最小/最大）与双击/`Enter`/`Space` 重置，偏好保存在 `localStorage['aav_group_bar_max_h_v1']`。
   - **增量分页与跨源切入**：单源列表或搜索结果超过单页上限（`hasMore: true`）时，列表底部会提供 **「加载更多（Load more）」** 按钮按页追加历史会话；在 **`🌐 全部`** 跨源视图下，若某个数据源命中数达到单源展示上限，分组标题栏右侧会显示 **`查看该源更多 →`** 一键切入该源完整分页列表。
   - **扫描上限提示**：若超大会话目录在无索引模式下触发单次目录扫描上限，系统会优先按最新修改时间保留最近会话，并在列表顶部显示截断提示条（已知旧会话 ID 的直达链接与导出仍可正常打开）；当 T3 搜索结果超出单次扫描行数上限（精确等于上限时不误报截断）且翻至已扫描末页时，列表底部会渲染 `.aav-scan-cap-note` 尾注（即使已配置 MCP 亦始终提示可能存在未扫描命中），提醒缩小时间、分组或关键词范围。
   - **索引与数据源诊断弹窗（`📊 索引与数据源状态`）**：点击顶栏标题右侧的状态徽章（已配置 MCP 时实时区分 `MCP 在线` / `MCP 待命` / `MCP 断连`）即可打开实时诊断面板，查看本地 SQLite FTS5 索引状态（正常 / 降级直接扫描 / 已禁用）、已索引文档数、最后同步时间、降级原因、各数据源跳过/畸形文件计数、**MCP 增强检索插件**（连接状态、配置档与传输、已发现工具数与最近连接错误）及已脱敏告警（自动去重）；若检索返回 0 命中，列表区还会自动给出上下文排障提示（当前筛选条件、索引降级状态、跳过畸形文件计数与一键打开诊断面板按钮）。
    - **实时任务监控面板（`⚡ 正在执行`）**：当本地存在正在执行、排队或等待审批确认的 T3 会话（含子任务 Subagent）时，左侧边栏顶部会显示置顶折叠面板（首次默认展开，手动折叠后在当前标签页 `sessionStorage` 内记忆折叠态，顶栏与侧栏切换徽章仍保留实时计数），显示实时耗时秒表、状态指示点与最近执行步骤；点击任务卡片即可进入会话并查看实时执行横幅（`#activeRunBanner`）与流式回复草稿预览（任务完结后自动回刷列表与详情）。
3. **本地星标收藏（`⭐ 收藏`）**：
   - 阅读重要排障会话时点击右上角 **`☆ 收藏`**（变为 `★ 已收藏`），即可在顶栏 `⭐ 收藏` 视图中随时秒开（保存在当前浏览器本地存储，零服务端写入）。

### 2.2 深度阅读会话与脱敏导出

打开任意一条会话后，主阅读区顶部提供一组高频辅助工具：
- **`📑 大纲`（Prompt Outline）**：自动抽取出整场长对话中的每一轮用户提问（在帮助文档模式下则提取 `H2/H3` 章节目录），点击任意条目平滑滚动定位。
- **`🔍 查找`（`Ctrl / Cmd + Shift + F`）**：在当前超长会话正文内高亮匹配词，按 `Enter` / `Shift + Enter` 上下跳转命中位置。
- **`导出 Markdown`（及 `▾` 导出选项）**：将当前会话一键下载为结构干净、带有 YAML 元信息头且**已完成密钥脱敏**的 `.md` 文件，可直接归档进团队知识库（导出文件不做浏览器时区换算——仅将消息时间戳中的 `T` 分隔符转为空格、`Z` 转为 ` UTC`，保持数值与显式偏移或纯日期不变以便跨时区 Git 归档对比，放回 `markdown` 数据源目录后仍可完美二次解析为对话气泡并在 Web 阅读器中自动转换为浏览器本地时间）；点击旁侧 `▾` 可按需开关 `YAML 元信息头`（`YAML Frontmatter`）与 `消息时间戳`（`Timestamps`）。
- **`⚡ 唤醒冷会话`（DSH 专属）**：配置了 `--dsh-recall bin/dsh-recall.mjs` 时，浏览冷归档会话可直接点击唤醒回活跃目录（可选勾选联动重启服务）。
- **阅读版式调节**：顶栏右侧提供 **`A-` / `A+`** 字号缩放、**`↔`** 居中舒适阅读宽（`960px`）与全宽切换、**`☀️ / 🌙`** 深浅色主题切换及 **`EN / 中文`** 实时双语切换。

### 2.3 右侧分屏源码工作台（`ViewerKit`）与外部 IDE 联动

1. **对话内链接一键分屏**：
   - 会话消息与文档中的 `file:///abs/path/to/file.ts#L42`、绝对路径 `/path/to/app.py:80` 或工作区相对路径会自动识别为可点击链接；点击后**无需离开当前对话**，右侧即刻滑出分屏抽屉并自动滚动高亮目标行号。
2. **多格式原生预览**：
   - **源码阅读**：内置 60+ 编程语言语法高亮、行号栏、`Go to line` 行号跳转、抽屉内文本查找（`Ctrl / Cmd + F`）及自动换行开关。
   - **Markdown 文档**：支持渲染表格、代码高亮与离线 **Mermaid 架构图**，且可在「渲染视图」与「原始源码」间一键切换。
   - **补丁与图片**：`.diff` / `.patch` 自动渲染增删行与 hunk 配色；`.png` / `.jpg` / `.webp` / `.svg` 支持安全内联预览（SVG 强制运行于独立无脚本沙箱 CSP）。
3. **快速打开文件与外部 IDE 跳转**：
   - 按 **`Ctrl / Cmd + K`**（或切换左侧边栏到 **`📁 工作区文件`**）可按文件名片段模糊搜索白名单工作区内的任意文件。
   - 点击顶栏 **`⚙️`** 配置你常用的外部编辑器（内置 **VS Code、VS Code Insiders、Cursor、Windsurf、Antigravity** 及自定义 URL 模板，支持本地路径与 **Remote-SSH** 模式）。配置后点击抽屉右上角 **`↗ 在 IDE 中打开`**，即可直接跳到对应行开始编码。

---

### 2.4 v0.3.3 变更

- **Running 面板**：选中实际数据源时只看该来源的任务，无匹配则隐藏；全部来源、收藏、扩展检索和 MCP 页仍显示全局面板。轮询和来源徽章计数不变。
- **DSH 工作区分组**：按工作区查看会话，条目仍带 `HOT` / `COLD` 徽章。缺少 `cwd` 时显示不透明的工作区标签；旧的 `group=hot|cold` 查询参数仍兼容。
- **文件源搜索与阅读**：符合条件的非空 HTTP 搜索由两个工作线程处理，最多排队 64 项，每项有超时，客户端断开即取消对应作业。若阅读器显示索引截断徽章（`indexTruncated`），表示脱敏后某个索引字段被限制在 524,288 个 UTF-16 码元；阅读正文不会因此截断。
- **工作区根目录**：优先使用显式的 `workspaceRoots`，按规范路径去重，省略自动发现且严格包含显式根的上级目录；识别到的自动发现工作树标注 `(worktree)`。
- **摘要和消息时间**：Markdown 摘要最多探测 65,536 字节以读取较长的 Frontmatter；T3 消息头优先显示有效的 `updatedAt`，否则使用 `createdAt`。

### 2.5 v0.3.4 变更与升级说明

- **旧缓存不兼容与 `index status` 行为变更**：`v0.3.3` 生成的派生缓存库（v3 标记）及不完整发布会被**保留在磁盘且拒绝原地复用或执行 `rebuild`/`reindex`/`drop`/`vacuum`**，受影响文件源自动回退直接扫描；如需恢复本地 FTS5，请配置一个干净且通过准入的新 `indexDbPath` 绝对路径（或手工移走旧目录）。`index status` 为零写入元数据检查，固定输出 `statistics unavailable`（`indexedDocs: null`、`lastSyncAt: null`），实时可用性与文档计数请改查 `doctor` 或 `/api/health`。
- **目录权限、文件系统白名单与平台限制**：Linux 上 `indexDbPath` 必须为绝对路径且不含 `.`/`..`；`walkIndexPath` 会从 `/` 起逐级校验全部祖先与目标目录，仅支持 7 种本地 Linux 文件系统：`ext2/3/4`（`0xef53`）、`xfs`（`0x58465342`）、`btrfs`（`0x9123683e`）、`tmpfs`（`0x01021994`）、`f2fs`（`0xf2f52010`）、`zfs`（`0x2fc12fc1`）、`bcachefs`（`0xca451a4e`）。在 Docker `overlay2`（`0x794c7630`）下，`/` 无法通过校验，因此默认回退 scan-only（即使在 `/home/node/.cache/agent-archive-viewer` 挂载 `ext4` 卷亦被拒）。祖先目录须无组/其他写位（`0o022`，例如 `umask 0002` 下常见用户所有的 `~/.cache` `0775` 会被 `writable-directory` 拒绝，而 `0755` 可通过），索引直属目录须为当前用户所有的 `0700`（仅当直属目录恰为默认 `~/.cache/agent-archive-viewer` 且非符号链接时，`init`/`rebuild` 才会尝试收紧权限；自定义宽权限目录一律拒绝且不自动修改）。macOS 与 Windows 当前禁用本地派生 FTS，使用直接文件扫描回退。
- **正则队列隔离、超时与截断语义**：普通搜索默认 `30s`，正则默认 `5s`（排队与执行独立计时）；正则队列单独限流为最多 `16` 项（普通搜索保留 `64` 项独立排队槽位，避免慢正则引发普通搜索 `503`），静态守卫与 worker 探针覆盖 `{10}`/`{100}` 等嵌套重复及短交替字面串（最长 `1,024` 字符）；正则每字段仅匹配前 `32,768` 个 UTF-16 码元，HTTP `/api/search` 返回 `regexFieldCapped: true` 并在界面提示（CLI `search --json` 暂未透传该字段）；内联索引取消默认宽限期 `cancelGraceMs` 为 `5s`（到点发起终止，确认终止后释放槽位）。
- **分组标签栏调高**：新增 `.group-resizer` 分隔条（拖拽、键盘调节、双击/`Enter`/`Space` 重置，`localStorage` 持久化，默认最大高度 `184px`）。
- **DSH 中文补扫与导出时间戳**：DSH 在 `MATCH` 前缀检索之外对中文查询补充倒序行号 `10,000` 行有界子串扫描（触达上限时标记 `truncated`）；关闭导出时间戳（`--no-timestamps` / `timestamps=0`）时同步省略 frontmatter 中的 `created_at`、`updated_at` 与 `exported_at`。

## 3. 键盘快捷键速查表

在页面任意非输入焦点处按 **`?`** 可随时呼出快捷键面板：

| 快捷键 | 功能说明 |
| :--- | :--- |
| **`/`** | 聚焦顶部主搜索框 |
| **`Ctrl / Cmd + K`**（或 `Ctrl / Cmd + P`） | 快速按文件名搜索并打开工作区文件 |
| **`Ctrl / Cmd + Shift + F`** | 在当前打开的会话或帮助文档内查找关键词 |
| **`Ctrl / Cmd + F`** | 在右侧文件抽屉内查找（当文件抽屉处于打开状态时） |
| **`[`** 或 **`]`** | 折叠 / 展开左侧边栏（释放更大分屏阅读空间） |
| **`F1`** | 打开内置离线用户手册与目录导航 |
| **`Esc`** | 按优先级依次关闭：弹窗 → 大纲栏 → 会话内查找栏 → 右侧文件抽屉 |
| **`?`** | 打开键盘快捷键速查弹窗 |

---

## 4. 命令行（CLI）日常高频食谱

除启动 Web 界面外，`archive-viewer` 还提供全套终端自检、搜索与导出子命令：

```bash
# 1) 环境与数据源健康体检（默认退出码 0；加 --strict 在索引或配置源异常时返回非零退出码供 CI/脚本断言）
node bin/archive-viewer.mjs doctor --config ./archive-viewer.local.json --strict

# 2) 本地 SQLite FTS5 派生缓存索引元数据检查（status 为零写入、输出 statistics unavailable；实时计数查 doctor）、重建（含 WAL 空间回收）、压缩与清理（策略或维护占用拒绝退出码为 3）
node bin/archive-viewer.mjs index status --config ./archive-viewer.local.json
node bin/archive-viewer.mjs index rebuild --config ./archive-viewer.local.json
node bin/archive-viewer.mjs index vacuum --config ./archive-viewer.local.json

# 3) 不开浏览器，直接在终端跨全部本地源搜索对话（支持 --role user|assistant、时间、正则与 --json 结构化输出）
node bin/archive-viewer.mjs search "sqlite lock" --role assistant --since 2026-11-01 --limit 10
node bin/archive-viewer.mjs search "sqlite lock" --config ./archive-viewer.local.json --json

# 4) 在终端将指定会话脱敏导出为 Markdown 文件（输出文件权限自动设为 0600；支持 --no-frontmatter / --no-timestamps）
node bin/archive-viewer.mjs export claude <session-id> -o ./exported-session.md --no-frontmatter --no-timestamps
```

---

## 5. 进阶选配：接入跨仓库与混合检索插件（MCP Add-on）

> 不需要跨多仓库搜索 Git 裸镜像时，跳过本节即可——本地 8 源检索已 100% 完整可用。

当你希望在同一个工作台里搜索多仓库所有分支代码（`git grep`）、中文 `jieba` 分词文档库或验证三路混合检索排序时，推荐以**宿主机原生 `stdio`** 方式绑定 [`gitea-search-mcp`](https://github.com/offzen/gitea-search-mcp)（与 Claude Desktop、Cursor、Codex 共享同一份本地镜像索引，零 TCP 端口暴露）：

### 5.1 一键扫描复用或快速绑定

```bash
# 0. 确保服务以 --config 启动，以便后续支持 Web 顶栏 🔄 在线热重载
node bin/archive-viewer.mjs init --out ./archive-viewer.local.json
node bin/archive-viewer.mjs --config ./archive-viewer.local.json

# 1. 在另一终端扫描本机 Cursor / Claude Desktop / ~/gitea-search-mcp 是否已有现成服务
node bin/archive-viewer.mjs mcp scan

# 2. 自动完成 JSON-RPC 握手自检并写入同一配置文件（自动识别仓内可信 .venv/bin/gts）
node bin/archive-viewer.mjs mcp link ~/gitea-search-mcp \
  --mirror-root /srv/gitea-mirror \
  --owners my-org \
  --config ./archive-viewer.local.json
```

当服务已通过 `--config ./archive-viewer.local.json` 启动时，配置完成后**无需重启进程**——回到浏览器点击顶栏 **`🔄`**（或 `🔌 扩展检索` 引导页底部的「立即检测并热加载」按钮），顶栏即刻解锁 **`🔎 MCP 检索`**、**`⚖️ 三路对比`** 与 **`🔬 MCP 调试台`**！若连接冷启动时处于 **`MCP 待命`**，前端会执行有界退避状态复查（`1.5s / 3s / 6s`，页面切至后台时自动暂停），并在任意实时 MCP 检索、文档读取、三路对比或调试调用完成后即时对齐状态徽章。

> 💡 你也可以直接把 Claude Desktop / Cursor 的 `{ "mcpServers": { ... } }` 配置块原样粘贴进 `archive-viewer.local.json`（详见 `examples/mcp-claude-compat.json`），或通过 `--mcp-url` 连接只读 Streamable HTTP/SSE 检索服务。

### 5.2 使用「三路对比」与「MCP 调试台」

- **`🔎 MCP 检索`**：支持在 `Hybrid（混合）`、`Semantic（语义）`、`Lexical（FTS5 词法）`、`Code（全分支代码）` 模式及 `Curated / Sessions / All` 范围间切换检索；点击命中结果直接在主阅读区或分屏抽屉打开远端切片文档。
- **`⚖️ 三路对比`**：针对同一查询词并行发起词法、语义向量与 RRF 混合检索，生成并排排名矩阵，自动高亮标注 `lexical_rescue`（精确专有名词被词法救回）与 `semantic_rescue`（同义表述被向量救回）。
- **`🔬 MCP 调试台`**：在浏览器内直接检视已协商的只读工具 Schema、手工构造 JSON 参数发起 `tools/call` 并查看原始 JSON-RPC 请求/响应负载与请求耗时（任何包含写/改/删/同步语义的工具如 `sync_mirror` 均被服务端白名单强制拦截返回 `403`）。

---

## 6. 常见问题与排障（FAQ）

1. **为什么在工作区文件树里点击 `.env`、`*.local.json`、`settings.json`、`id_rsa` 或 `.kube/config` 会提示被拒绝（`403`）？**
   这是刻意设计的双端同构安全黑名单：为防止在投屏、截图或局域网共享时意外点开私钥与生产凭据文件，敏感路径在前端置灰且在后端强制返回 `403`；而安全的配置模板（如 `.env.example`、`config.yaml.sample`）完全正常放行。
2. **为什么我传了 `--root ~` 或 `--root /` 却没有出现在工作区根目录列表中？**
   内置宽目录守卫（`getBroadRoots()` / `isBroadRoot()`）拒绝直接挂载系统根 `/`、整个家目录 `$HOME`、`/etc`、`/var` 等过宽目录以防止越界遍历。请传入具体的项目父目录（例如 `--root ~/projects` 或 `--root ~/work/my-repo`）。
3. **对话正文或导出的 Markdown 里出现了 `[REDACTED:...]`，我的原始会话文件被修改了吗？**
   **绝对没有**。所有数据源均以严格只读方式读取，脱敏仅发生在服务端内存输出与本地派生缓存中，原始 SQLite / JSONL / Markdown 文件保持 100% 原样不动。
4. **修改了 `archive-viewer.local.json` 或新绑定了 MCP 插件后，需要去终端重启进程吗？**
   只要服务启动时显式指定了 `--config ./archive-viewer.local.json`（或环境变量 `ARCHIVE_VIEWER_CONFIG`），修改数据源、工作区白名单、鉴权口令或 MCP 配置后均无需重启——点击浏览器右上角的 **`🔄`（热重载）** 即可在线生效（仅更改监听地址 `host` 或端口 `port` 时需重启进程；若启动时未传 `--config`，请重启并加上 `--config`）。
5. **DSH 会话列表能看到历史冷会话，但搜索时提示仅检索了元数据或打不开正文？**
   请运行 `node bin/archive-viewer.mjs doctor` 检查宿主机是否已安装 `zstd` CLI（读取 `.v4.jsonl.zstd` 所需；未安装时打开会话返回 `HTTP 503` 安装提示，解压超过 `64 MiB` 返回 `HTTP 413`，损坏流返回隐去宿主路径的脱敏 `HTTP 500`）。此外，单机模式默认查询热会话 FTS5 库（`session-query.sqlite`）与冷会话目录摘要，不会在单次请求中暴力解压上千个冷归档包；如需全量历史冷归档中文全文检索，请按第 5 节挂载 `gitea-search-mcp`。
6. **搜索返回 0 命中，或遇到未编译 FTS5 的 Node / 缓存库损坏 / 旧版 v3 缓存 / 只读或 `0775` 缓存目录，或 Codex 会话标题仍显示引导头怎么办？**
   服务启动时会自动探测 `node:sqlite` + FTS5 与本地缓存目录准入策略：在 macOS/Windows 或目录/权限未通过准入时（如 Linux 上用户所有的 `~/.cache` 为 `0775` 而非 `0755`/`0700`），6 个文件类数据源（`markdown`、`claude`、`codex`、`gemini`、`aider`、`opencode`）会自动回退为直接文件扫描（不会静默漏搜）；Codex CLI 源会自动剥离 `# AGENTS.md instructions` / `<INSTRUCTIONS>` / `<environment_context>` 等注入引导头并通过 `extractor_version:codex` 自动刷新旧缓存标题。**注意区分**：已通过 v4 标记验证但发生 SQLite 损坏的派生缓存可按自愈策略清理重建；而来自 `v0.3.3` 的旧 v3 标记缓存或不完整缓存会被**保留且拒绝原地复用或执行 `rebuild`/`drop`/`vacuum`**，请改用干净且通过准入的新 `indexDbPath` 绝对路径（或先停止服务后手工移走旧目录）。实时可用性与文档统计请点击顶栏状态徽章打开 **「📊 索引与数据源状态」** 弹窗，或运行 `node bin/archive-viewer.mjs doctor --strict` 查看（`index status` 仅做零写入元数据检查并输出 `statistics unavailable`）。

---

## 7. 延伸阅读

- **[配置与技术参考手册（docs/MANUAL.md）](MANUAL.md)**：系统模块架构、完整 CLI 参数/环境变量全表、8 大数据源底层适配矩阵、协议中立 MCP `argMap` 自定义配置、HTTP API 速查表与安全边界说明。
- **[项目总览（README.md）](../README.md)**：功能概览与英文快速参考。

## v0.3.7 阅读与文件

在会话中选择 `owner/repo:path` 可并排阅读文件。先将仓库目录加入 workspaceRoots，规范路径末两段需与 owner/repo 唯一匹配。找不到、匹配多个仓库、敏感文件或链接指向仓库外时会提示原因，并保留当前阅读位置。

可在侧栏打开收藏，在搜索区访问 MCP。窄屏用“更多源”切换来源。工作区过滤先于分页。长会话可折叠轮次，T3 连续进度折叠后保留最终回复。复制续接命令不会执行它。

会话内支持 `t3-thread://`（含 `mcp:launch:` / `delegated-task:` ID）、`dsh-session://`、`dsh://session/` 及裸 `session-<uuid>` 跨会话链接跳转。缺失源或打开失败时不会静默丢弃点击，而是提示并复制该会话 ID。
