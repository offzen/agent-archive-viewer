# Agent Archive Viewer 配置与技术参考手册（Configuration & Reference Manual）

> 适用版本：`v0.3.7`（Node.js `>=22.16.0`，零外部 npm 运行时依赖）
> 新手 3 分钟安装启动、SSH 端口转发、Web 界面全功能导览、快捷键与排障 FAQ 请先阅读 **[用户操作手册（USER-GUIDE.md）](USER-GUIDE.md)**。

---

## 1. 产品定位与核心设计原则

`agent-archive-viewer` 是一个**本地优先（Local-First）、零运行时依赖**的只读 Web 工作台，用于将分散在不同 AI Coding Agent 中的本地会话归档与关联工作区文件统一到一个轻量界面中检索与阅读；同时提供**可选的协议中立 MCP 检索引擎插件层（Optional Add-on）**，支持按需挂载 [`gitea-search-mcp`](https://github.com/offzen/gitea-search-mcp) 或任意只读检索 MCP。

核心设计遵循五项原则：

1. **单运行时、本地检索自闭环**：完全基于 Node.js `>=22.16` 原生内置能力（无实验标记且内置 FTS5 的 `node:sqlite`、`node:http`、`node:crypto`、`node:test`），T3 和 DSH 使用各自的原生索引；六个文件源（Markdown、Claude、Codex、Gemini、Aider、OpenCode）使用派生 FTS5 缓存，缓存不可用时回退到直接文件扫描。本地检索无需外部 MCP 服务。
2. **100% 离线前端**：前端不引入构建工具链，所有第三方渲染库（`marked`、`DOMPurify`、`highlight.js`、`mermaid`）均离线打包在 `public/vendor/` 并提供 SHA-256 校验（`npm run test:vendor`），零外网 CDN 请求。
3. **默认只读、显式扩展动作**：所有会话读取与文件浏览均为严格只读（源 SQLite 强制 `readOnly: true` + `PRAGMA query_only = ON`；本地派生缓存库仅存储脱敏文本且权限强制 `0600`）。唯一会触发外部状态的动作是可选的 DSH 冷会话唤醒钩子（`sources.dsh.recallCmd`）。
4. **公私彻底解耦与插件中立**：仓库代码不硬编码任何个人路径、内网 IP 或特定私有仓库名；外部 MCP 作为可选高阶插件按需挂载，支持宿主机原生 `stdio`（与 Claude / Cursor / Codex 共用同一份索引）及 Streamable HTTP/SSE。
5. **纵深安全基线**：默认仅绑定回环地址（`127.0.0.1`），非回环绑定强制开启令牌鉴权；后端响应严格 CSP（`script-src 'self'`），前端零内联脚本；文件阅读器采用 `realpath` 根边界沙箱、宽根目录守卫、路径感知敏感文件黑名单与 20 类线性时间（`O(n)`）统一脱敏规则。

---

## 2. 系统架构与模块分层

```mermaid
flowchart TB
    Browser["Web SPA (public/)<br/>index.html + app.js + i18n.js + ViewerKit (file-viewer.js)<br/>Offline Vendor: marked / DOMPurify / highlight.js / lazy mermaid"]
    Server["HTTP Server (lib/server.mjs)<br/>Loopback-first / Optional Token Auth / Strict CSP & CSRF"]

    subgraph Core["核心基础与本地索引层 (lib/core/ & lib/config.mjs)"]
        Cfg["config.mjs<br/>CLI > ENV > JSON (兼容 mcpServers) > Auto-Discovery"]
        Idx["local-index.mjs<br/>Incremental SQLite FTS5 Trigram Cache (0600)"]
        Sec["security.mjs<br/>Bind Policy / Bearer & Cookie Auth / CSRF / CSP"]
        Fs["fs-browser.mjs<br/>realpath Sandbox / Broad-Root Guard / Sensitive Blocklist"]
        Red["redact.mjs<br/>20-Rule O(n) Secret Redactor"]
        Exp["export.mjs<br/>Deterministic Markdown Exporter"]
    end

    subgraph Sources["多数据源适配层 (lib/sources/)"]
        Reg["index.mjs (Registry)"]
        T3["t3-adapter.mjs<br/>node:sqlite + FTS5 + t3-context://"]
        DSH["dsh-adapter.mjs<br/>zstd -dc + session-query.sqlite FTS5 + Recall Hook"]
        MD["markdown-adapter.mjs<br/>YAML Frontmatter + Local FTS5"]
        CC["claude-codex-adapter.mjs & extra-agents-adapter.mjs<br/>Claude / Codex / Gemini / Aider / OpenCode + Local FTS5"]
    end

    subgraph MCP["可选 MCP 检索插件层 (lib/mcp/ — Optional Add-on)"]
        Bridge["bridge.mjs & http-bridge.mjs<br/>Stdio + Streamable HTTP/SSE + Read-Only Allowlist"]
        Onb["onboarding.mjs<br/>Host Client Auto-Scan + mcp link Handshake Probe"]
        Prof["profiles.mjs<br/>generic-search + gitea-search v2/v2.1 + argMap"]
        Cmp["compare.mjs<br/>JSON / Resource / Bullet / Grep Parser + 3-Way RRF Matrix"]
    end

    Browser <-->|"REST API + Static Assets"| Server
    Server --> Cfg
    Server --> Sec
    Server --> Fs
    Server --> Exp
    Server --> Reg
    Reg --> T3 & DSH & MD & CC
    MD & CC --> Idx
    Server -.->|"按需启用"| Bridge & Onb & Cmp
    Bridge --> Prof
    T3 & DSH & MD & CC & Idx & Fs & Exp --> Red
```

### 关键目录与职责

| 路径 | 职责说明 |
| :--- | :--- |
| `bin/archive-viewer.mjs` | 统一 CLI 入口（内置 `node:sqlite` 运行期前置守卫），提供 `serve`、`init`、`search`、`export`、`doctor`、`index (status\|rebuild\|vacuum\|drop)`、`mcp (scan\|link\|probe)` 七类子命令 |
| `bin/dsh-recall.mjs` | 独立内置的 DSH 冷会话唤醒脚本（零私有硬编码，支持 `--dsh-root` / `--service` / `--restart` / `--json`） |
| `lib/config.mjs` | 配置加载器，处理 `~` 展开、多级优先级合并、安全自动探测以及 Claude/Cursor `mcpServers` JSON 直接兼容 |
| `lib/core/local-index.mjs` | 基于内置 `node:sqlite` 的增量本地 FTS5（`trigram`）检索缓存库，按微批事务（默认每批 `100` 条）流式同步脱敏全文、自动回收 WAL 并对确认损坏的派生缓存库安全自愈重建 |
| `lib/server.mjs` | 无依赖 HTTP 服务，承载静态资源、跨源检索、日期过滤、安全图片流、MCP 插件引导与配置热重载 |
| `lib/core/security.mjs` | 绑定策略校验、时序安全（`timingSafeEqual`）令牌校验、CSRF/Origin 校验与 CSP 响应头 |
| `lib/core/fs-browser.mjs` | 只读目录浏览、安全文本/Diff 读取器与安全图片/SVG 流式读取器（支持 60+ 扩展名语言高亮映射） |
| `lib/core/redact.mjs` | 20 类统一凭证/私钥线性时间脱敏引擎（兼容 JSON 转义引号，保留 40 位 Git SHA 与数值计数不误伤） |
| `lib/sources/*.mjs` | 8 类数据源适配器（T3 / DSH / Markdown / Claude / Codex / Gemini / Aider / OpenCode） |
| `lib/mcp/*.mjs` | 协议中立的 stdio / HTTP MCP 桥接、工具/参数自适应 Profile、多格式结果解析器与本机客户端配置扫描器 |

---

## 3. 配置体系与 CLI 使用指南

### 3.1 配置优先级

从高到低依次覆盖：

1. **编程调用参数**（`createArchiveViewerServer(options)`）
2. **CLI 命令行参数**（如 `--port 3085`、`--t3-db ...`、`--index-db ...`）
3. **环境变量**（如 `PORT`、`ARCHIVE_VIEWER_CONFIG`、`ARCHIVE_VIEWER_TOKEN`）
4. **JSON 配置文件**（通过 `--config <path>` 或 `ARCHIVE_VIEWER_CONFIG` 指定；直接兼容粘贴 `{ "mcpServers": { ... } }`）
5. **安全自动探测**（未设置 `--no-auto-discover` 时，自动探测 `~/.t3/userdata/statev2.sqlite`、`~/.claude/projects`、`~/.codex/sessions`、`~/.gemini/tmp` 与 OpenCode 会话目录，并默认启用 `~/.cache/agent-archive-viewer/search-index.sqlite` 增量全文缓存）

### 3.2 CLI 子命令

```bash
# 1. 启动 Web 工作台（默认子命令 serve，无需配置 MCP 即可完整使用）
node bin/archive-viewer.mjs [serve] --config ./archive-viewer.local.json

# 2. 扫描本机默认源，生成初始配置文件（权限自动设为 0600；加 --with-mcp 可顺带导入检测到的本机 MCP）
node bin/archive-viewer.mjs init --out ./archive-viewer.local.json

# 3. 诊断运行时环境（默认退出码 0；加 --strict 在 FTS5/索引/源检查异常时返回退出码 1；加 --probe-mcp 实测握手且失败返回退出码 1）
node bin/archive-viewer.mjs doctor --config ./archive-viewer.local.json --probe-mcp --strict

# 4. 维护本地派生 SQLite FTS5 索引库（status 为零写入元数据检查且输出 statistics unavailable；rebuild/reindex 重建并截断 WAL，vacuum 压缩，drop 幂等清理；策略或维护占用拒绝退出码为 3，且 --index-db 必须为不含 . / .. 的绝对路径）
node bin/archive-viewer.mjs index status --config ./archive-viewer.local.json [--index-db /abs/path/to/search-index.sqlite] [--json]
node bin/archive-viewer.mjs index rebuild --config ./archive-viewer.local.json [--json]
node bin/archive-viewer.mjs index vacuum --config ./archive-viewer.local.json [--json]
node bin/archive-viewer.mjs index drop --config ./archive-viewer.local.json [--json]

# 5. 终端跨源快速全文搜索（可选追加 --json 输出结构化 JSON，含 0 命中 totalHits: 0）与脱敏导出
node bin/archive-viewer.mjs search "关键词" --config ./archive-viewer.local.json --role assistant --regex --since 2026-01-01 --until 2026-12-31 --limit 20 --json
node bin/archive-viewer.mjs export t3 <thread-id> -o ./session.md [--no-frontmatter] [--no-timestamps]

# 6. 可选 MCP 检索插件向导（扫描宿主机已有配置 / 一键握手绑定 / 在线探针）
node bin/archive-viewer.mjs mcp scan [--json]
node bin/archive-viewer.mjs mcp link ~/gitea-search-mcp --mirror-root /srv/gitea-mirror --owners my-org [--no-probe] --config ./archive-viewer.local.json
node bin/archive-viewer.mjs mcp probe --config ./archive-viewer.local.json

# 7. 独立 DSH 冷归档会话唤醒脚本
node bin/dsh-recall.mjs <session-id> --dsh-root /srv/dsh [--service dsh.service] [--restart] [--json]
```

### 3.3 常用 CLI 参数与环境变量对照

| CLI 参数 | 对应环境变量 | JSON 配置键 | 默认值 / 说明 |
| :--- | :--- | :--- | :--- |
| `--config <path>` | `ARCHIVE_VIEWER_CONFIG` | — | JSON 配置文件路径（支持原生格式或 `mcpServers` 格式） |
| `--host <addr>` | `HOST` | `host` | `127.0.0.1` |
| `--port <num>` | `PORT` | `port` | `3080` |
| `--ssh-host <alias>` | `VIEWER_SSH_HOST` | `sshHost` | 外部编辑器 Remote-SSH 默认主机别名 |
| `--auth-token <tok>` | `ARCHIVE_VIEWER_TOKEN` | `authToken` | 空（非回环绑定或容器 `HOST=0.0.0.0` 时必填） |
| `--allow-insecure-lan` | `ARCHIVE_VIEWER_ALLOW_INSECURE_LAN=1` | `allowInsecureLan` | `false`（显式豁免非回环无令牌限制） |
| — | `VIEWER_MAX_FILE_BYTES` | `maxFileBytes` | `2097152`（单次只读文本/代码预览上限，默认 `2 MiB`） |
| — | `VIEWER_MAX_IMAGE_BYTES` | `maxImageBytes` | `10485760`（单次图片/SVG 预览上限，默认 `10 MiB`） |
| `--only <list>` / `--source <id>` | `ARCHIVE_VIEWER_ONLY` | `onlySources` | 逗号分隔启用子集（大小写不敏感，如 `t3,dsh,markdown`；未知源 ID 报错但绝不回显原始环境变量值） |
| `--role <role>` | — | — | CLI `search` 按消息角色过滤（仅支持 `user` 或 `assistant`） |
| `--regex` | — | — | CLI `search` 启用安全正则表达式匹配（内置长度与嵌套量词 ReDoS 校验） |
| `--since <YYYY-MM-DD>` | — | — | CLI `search` 起始日期/ISO 时间过滤（闭区间；非法日期以退出码 `2` 报错拒绝） |
| `--until <YYYY-MM-DD>` | — | — | CLI `search` 结束日期/ISO 时间过滤（闭区间；非法日期以退出码 `2` 报错拒绝） |
| `--limit <num>` | — | — | CLI `search` 每个数据源返回上限（默认 `20`） |
| `-o <path>` / `--out <path>` | — | — | `init` / `export` / `mcp link` 输出文件路径（权限强制 `0600`） |
| `--no-frontmatter` | — | — | `export` 子命令剥离 YAML Frontmatter 元信息头（保留 `# <标题>` 与 `> Source: \`...\` · Session ID: \`...\`` 标准横幅；重新导入至 Markdown Archives 再索引时，单轮与多轮对话均自动剥离该合成横幅并还原 `user`/`assistant` 轮次，不会混入额外 `document` 前言；缺失 Frontmatter 时 `project`/`group` 回退至所在目录名，若同时叠加 `--no-timestamps` 则时间回退至文件 `birthtime`/`mtime`） |
| `--no-timestamps` | — | — | `export` 子命令剥离会话头部时间、消息时间戳及 frontmatter 中的 `created_at` / `updated_at` / `exported_at` |
| `--t3-db <path>` | `T3_STATE_DB` | `sources.t3.dbPath` | 自动探测 `~/.t3/userdata/statev2.sqlite` |
| `--dsh-root <path>` | `DSH_ROOT` | `sources.dsh.root` | DSH 实例根目录（自动挂载 `state/.dsh/session-query.sqlite` 只读 FTS5） |
| `--dsh-recall <path>` | `RECALL_BIN` | `sources.dsh.recallCmd` | 可选 DSH 冷会话唤醒脚本路径 |
| —（`dsh-recall --service`） | `DSH_SERVICE_NAME` | `sources.dsh.serviceName` | DSH 冷会话 `recall --restart` 时关联重启的 systemd 服务名 |
| `--md-dir <path>` | `ARCHIVE_MD_DIRS` | `sources.markdown.dirs` | Markdown 归档目录（CLI 可重复传参，ENV 逗号分隔） |
| `--claude-dir <path>` | `CLAUDE_PROJECTS_DIR` | `sources.claude.dir` | 自动探测 `~/.claude/projects` |
| `--codex-dir <path>` | `CODEX_SESSIONS_DIR` | `sources.codex.dir` | 自动探测 `~/.codex/sessions` |
| `--gemini-dir <path>` | `GEMINI_SESSIONS_DIR` | `sources.gemini.dir` | 自动探测 `~/.gemini/tmp` |
| `--aider-dir <path>` | `AIDER_DIRS` | `sources.aider.dirs` | 扫描 `.aider.chat.history.md` 的仓库根目录（可重复） |
| `--opencode-dir <path>` | `OPENCODE_SESSIONS_DIR` | `sources.opencode.dir` | 自动探测 `~/.local/share/opencode/storage/session` |
| `--root <path>` | `VIEWER_FILE_ROOTS` | `workspaceRoots` | 额外允许的只读工作区根目录 |
| `--index-db <path>` | `ARCHIVE_VIEWER_INDEX_DB` | `indexDbPath` | 默认 `~/.cache/agent-archive-viewer/search-index.sqlite`（供 `serve` / `search` / `doctor` / `index` 共用） |
| `--no-local-index` | `ARCHIVE_VIEWER_NO_LOCAL_INDEX=1` | `localIndex: false` | 关闭本地派生 SQLite FTS5 索引（6 个文件源自动回退直接文件扫描） |
| `--mcp-cmd <cmd>` | `MCP_CMD` / `MCP_BIN` | `mcp.command` | 可选只读 stdio MCP Server 启动命令 |
| `--mcp-arg <arg>` | `MCP_ARGS_JSON` | `mcp.args` | 可重复传参追加 stdio MCP 启动参数（`MCP_ARGS_JSON` 强制校验为合法 JSON 数组，空串忽略，语法错误或非数组以退出码 `2` 报错） |
| `--mcp-url <url>` | `MCP_URL` | `mcp.url` | 可选只读 Streamable HTTP / SSE MCP 地址 |
| `--mcp-header <K:V>` | `MCP_HEADERS_JSON` | `mcp.headers` | 可重复传参为 `--mcp-url` 注入请求头（`MCP_HEADERS_JSON` 强制校验为纯 JSON 对象并过滤原型链污染键，空串忽略，语法错误或非纯对象以退出码 `2` 报错） |
| `--mcp-profile <name>` | `MCP_PROFILE` | `mcp.profile` | `auto` / `generic-search` / `gitea-search-v2` / `gitea-search-v2.1` / 自定义 ID |
| `--mirror-root <dir>` | — | `mcp.env.GITEA_MIRROR_ROOT` | `mcp link` 时写入本地 Git/Forgejo 裸镜像根目录 |
| `--owners <org1,org2>` | — | `mcp.env.GITEA_OWNERS` | `mcp link` 时写入允许检索的组织/用户列表（逗号分隔） |
| `--probe-mcp` | — | — | `doctor` 子命令执行实时 MCP 握手探测（握手失败时退出码返回 `1`） |
| `--strict` | — | — | `doctor` 严格模式：SQLite FTS5 不可用、本地索引降级或任一数据源检查失败时返回退出码 `1` |
| `--no-probe` | — | — | `mcp link` 写入配置时跳过实时 MCP 握手校验 |
| `--with-mcp` | — | — | `init` 生成配置时自动导入首个检测到的宿主机 MCP 候选 |
| `--json` | — | — | `search` / `index` / `mcp scan`（及 `dsh-recall`）输出结构化 JSON（含错误、截断状态与 0 命中） |
| `--no-auto-discover` | `ARCHIVE_VIEWER_NO_AUTODISCOVER=1` | `disableAutoDiscovery` | `false`（隔离沙箱/测试环境下关闭默认 `$HOME` 探测） |
| `-v` / `--version` | — | — | 输出当前版本号 |
| `-h` / `--help` | — | — | 输出命令行帮助说明 |

### 3.4 CLI `search --json` 输出结构与退出码约定

- **检索执行响应 JSON**（`stdout`）：
  ```json
  {
    "ok": true,
    "query": "sqlite.*lock",
    "totalHits": 1,
    "truncated": false,
    "hasErrors": false,
    "excludedSources": ["dsh"],
    "errors": [],
    "results": [
      {
        "source": "markdown",
        "label": "Markdown Archives",
        "engine": "regex",
        "truncated": false,
        "metadataOnly": false,
        "count": 1,
        "items": [
          {
            "id": "8f4a2c19e0b3d7a1",
            "source": "markdown",
            "title": "SQLite Lock Notes",
            "group": "notes",
            "workspace": "/workspace/notes",
            "snippet": "# SQLite Lock Notes Resolved sqlite lock contention via WAL mode.",
            "relPath": "sqlite-lock.md",
            "sizeKB": 1,
            "createdAt": "2026-11-29T10:00:00.000Z",
            "updatedAt": "2026-11-29T10:00:00.000Z"
          }
        ]
      },
      {
        "source": "dsh",
        "label": "DSH Sessions",
        "engine": "unsupported",
        "truncated": false,
        "metadataOnly": false,
        "count": 0,
        "items": []
      }
    ]
  }
  ```
  - 当本地索引在运行时发生回退时，对应源的 `results[]` 条目会额外附带 `indexFallback: true` 与脱敏后的 `degradedReason`；不支持 `--regex` 的已激活源返回 `engine: "unsupported"` 并记录在 `excludedSources` 数组中。注意：正则每字段最多匹配 `32,768` 个 UTF-16 码元，但现行 CLI `search --json` 投影**不**透传 `regexFieldCapped`（该字段由 HTTP `/api/search` 及单源 `/api/sources/:id/sessions` 返回）。
  - **参数校验失败响应 JSON**（携带 `--json` 时传入非法参数或非法正则）：输出 `{ "ok": false, "error": "<已脱敏错误说明>" }`（未知 `--source` / `ARCHIVE_VIEWER_ONLY` 仅报告未识别数量与合法源列表，绝不原样回显环境变量值）。
- **退出码（Exit Code）语义**：
  - **`0`**：检索正常完成（包括至少 1 个支持该查询模式的源成功完成检索且命中数为 `0` 的普通零命中场景）。
  - **`1`**：运行期/数据源不可用错误（`--only` / `--source` 指定的源全部不可用、所有参与检索的源运行失败，或启用 `--regex` 时所有已激活数据源均因不支持正则被排除，`ok: false`）。
  - **`2`**：命令行用法或参数校验错误（缺少 `<query>`、未知选项、非法的 `--role` / `--limit` / `--since` / `--until` / `--port` / `--source` / `ARCHIVE_VIEWER_ONLY` / `MCP_ARGS_JSON` / `MCP_HEADERS_JSON`，或语法错误/存在 ReDoS 风险的 `--regex` 表达式）。
  - **`3`**：索引维护命令（`index rebuild|reindex|drop|vacuum`）的目录策略或维护占用拒绝（`EINDEXDIRPOLICY` / `EINDEXMAINT`，例如相对路径、权限不合规、跨平台 ACL 未验证、旧 v3 缓存拒绝或活跃进程占用索引锁）。`index status` 通常仍返回退出码 `0`，仅在元数据错误时返回 `1`。

### 3.5 本地索引维护 CLI（`index`）、`doctor` 退出码与运行期守卫

- **Node.js `node:sqlite` 运行期前置守卫**：在旧版 Node.js（缺失内置 `node:sqlite`）下调用 `archive-viewer` 时，入口在加载业务模块前即捕获并输出升级至 `Node.js >=22.16.0` 的友好提示（携带 `--json` 时输出 `{ "ok": false, "error": "..." }`），以退出码 **`1`** 干净退出。
- **`serve` 启动状态标识**：启动日志保留 `[agent-archive-viewer] listening on http://<host>:<port> (sources: ...)` 前缀并追加 `(fts5: on|degraded|disabled)`。
- **`doctor` 退出码约定**：默认不带 `--strict` / `--probe-mcp` 时始终输出诊断 JSON 并以退出码 **`0`** 退出；传入 `--strict`（当 FTS5 不可用、已启用的本地索引降级、无可用源或任一配置源不可用时）或传入 `--probe-mcp` 且 MCP 握手失败时，返回退出码 **`1`**。
- **`archive-viewer index <status|rebuild|vacuum|drop>`**（`reindex` 为 `rebuild` 兼容别名）：
  - **源数据库保护与 v4 归属硬红线**：代码层强制校验目标路径仅限派生索引缓存库 `indexDbPath`（必须为不含 `.`/`..` 的绝对路径）——拒绝符号链接、硬链接、目录、`sources.t3.dbPath`（及 `statev2.sqlite`）、`sources.dsh` 目录下任何文件（含 `session-query.sqlite` / `cold-catalog.sqlite`）以及任何未通过派生缓存归属校验的外源 SQLite / 非 SQLite 文件。现行 v4 `.aav-cache-meta` 标记必须同时满足 `magic: "agent-archive-viewer-derived-index-v4"`、`targetBase` 一致、`completed: true`、与主文件一致的 `dev`/`ino` 且恰含 5 个标量键；**来自 `v0.3.3` 的旧 v3 标记缓存（`legacy-unverified`）及不完整缓存（`incomplete-publication`）均会被保留在磁盘并拒绝原地复用或执行 `drop`/`rebuild`/`reindex`/`vacuum`**（需改用干净的新路径以恢复本地 FTS5）。
  - `status`：零写入元数据检查（不打开 SQLite 数据页），固定返回 `available: false`、`mode: "disabled"`、`indexedDocs: null`、`lastSyncAt: null`、`statisticsAvailable: false`、`statisticsReason: "statistics-unavailable-zero-write"`（文本输出打印 `statistics unavailable`），以及 `exists`/`dbBytes`/`walBytes`/`shmBytes`/`fts5Supported`/`trust`/`component`/`fix`/`degradedReason`。需要查看实时索引可用性与文档数请使用 `doctor`（含 `component`/`fix`/`mode`/`trust`/`statisticsAvailable`）或 `/api/health`。
  - `rebuild` / `reindex`：清理旧派生缓存库并按微批事务重新同步全部已启用文件源（任一源同步或 checkpoint 报错即以非零退出码终止），完成后执行 `PRAGMA wal_checkpoint(TRUNCATE)`；在无并发读取事务持有旧快照时将 `-wal` 截断归零（`walTruncated: true`），若存在活跃读取器则如实报告 `checkpointBusy: true`。
  - `vacuum`：同样先取得维护独占锁，执行 `PRAGMA wal_checkpoint(TRUNCATE)` + `VACUUM` 回收空闲页，并在无并发读锁时截断 `-wal`（若繁忙则报告 `checkpointBusy: true`）。
  - `drop`：校验派生缓存归属后幂等移除派生 `.sqlite` 及其 `-wal` / `-shm` / `.aav-cache-meta` 附属文件。
  - **运行中拒绝与退出码**：`rebuild` / `reindex` / `drop` / `vacuum` 均先在 `<indexDbPath>.aav-leases/` 中独占取得维护锁；若有其他进程（运行中的服务、搜索 worker 或 CLI 搜索）正持有索引，命令以退出码 **`3`**（`EINDEXMAINT` / `EINDEXDIRPOLICY`）拒绝执行（普通运行期错误退出码为 **`1`**），请先停止服务。维护期间其他进程不打开索引并回退扫描，维护结束后自动重新打开。已退出进程遗留的租约与锁视为过期并被清理（同主机 pid 探测；跨主机共享目录不支持）。
  - **私有索引目录与祖先目录准入**：

    | 实际场景 | 当前行为 |
    | :--- | :--- |
    | 相对路径或包含 `.`、`..` 的原始路径 | 拒绝（`path-not-absolute` / `path-has-dotdot`，退出码 `3`） |
    | `~/.cache` 等祖先目录为当前用户所有的 `0775`（常见于 `umask 0002`） | 拒绝（`writable-directory`，退出码 `3`） |
    | `~/.cache` 等祖先目录为合规的 `0755` | 祖先目录权限检查可通过 |
    | 索引直属目录 | 解析后的真实目录必须归当前用户所有且权限恰为 `0700`（经合规目录符号链接别名到达时亦按解析后的目标目录与祖先核验） |
    | 目录路径中的合规符号链接（含直属目录别名） | 允许（符号链接须归 `root` 或当前用户所有、跳转层数 `<= 16`、目标不含 `.`/`..`，且解析后的祖先与直属目录均满足权限与归属要求；索引文件本身及其附属文件不得为符号链接） |
    | 默认直属目录 `~/.cache/agent-archive-viewer` 已有 `0755`（无符号链接跳转、当前用户所有） | 仅 `init` 或 `rebuild` 会收紧至 `0700` 并复核 |
    | 自定义宽权限目录 / 经符号链接到达的宽权限目录 / 索引文件（及附属文件）为符号链接 / 他人所有目录或符号链接 | 拒绝，不自动修改（宽权限目录经符号链接到达时严禁自动收紧） |
    | macOS / Windows | 本地派生 FTS 禁用（`acl-not-verified`），回退文件扫描 |
    | Linux 文件系统白名单（`walkIndexPath` 从 `/` 起逐级校验） | 仅放行 7 种本地文件系统：`ext2/3/4`（`0xef53`）、`xfs`（`0x58465342`）、`btrfs`（`0x9123683e`）、`tmpfs`（`0x01021994`）、`f2fs`（`0xf2f52010`）、`zfs`（`0x2fc12fc1`）、`bcachefs`（`0xca451a4e`）；Docker `overlay2`（`0x794c7630`）下 `/` 即被拒绝并默认回退 scan-only（即使在 `/home/node/.cache/agent-archive-viewer` 挂载 `ext4` 卷亦被拒） |

    拒绝诊断对 `private-directory-required (0700)` / `cannot-restrict-directory (0700)` 给出通用的 `0700` 修复提示，其余拒绝返回对应脱敏修复建议，均不回显规范化后的主机路径。


### 3.6 容器（Docker）与 Systemd 常驻部署

- **Docker 容器运行**（`Dockerfile` 默认以非特权 `USER node` 运行、内置 `/healthz` `HEALTHCHECK`，并设置 `ENV HOST=0.0.0.0`；按非回环强制鉴权策略，必须提供 `ARCHIVE_VIEWER_TOKEN`；注意在默认 Docker `overlay2`（`0x794c7630`）根文件系统下，`walkIndexPath` 从 `/` 起检会被拒绝，因此即使向 `/home/node/.cache/agent-archive-viewer`（`0700`）挂载 `ext4` 卷也默认回退 scan-only，仅在根文件系统与全部祖先均属于上述 7 种受支持 Linux 文件系统且通过权限准入时启用本地 FTS）：
  ```bash
  docker build -t agent-archive-viewer .
  docker run --rm -p 127.0.0.1:3080:3080 \
    -e ARCHIVE_VIEWER_TOKEN="replace-with-strong-token" \
    -v "$HOME/.claude/projects:/data/claude:ro" \
    agent-archive-viewer --no-auto-discover --claude-dir /data/claude
  ```
- **Systemd 守护进程**：参考 `examples/archive-viewer.service`（默认监听 `127.0.0.1:3080`、配置 `MemoryHigh=384M` / `MemoryMax=512M`、`NoNewPrivileges=yes`、`ProtectSystem=strict`、`ProtectHome=read-only`、`PrivateTmp=yes` 以及专属可写缓存目录 `CacheDirectory=agent-archive-viewer` `CacheDirectoryMode=0700` 与 `Environment=ARCHIVE_VIEWER_INDEX_DB=/var/cache/agent-archive-viewer/search-index.sqlite`；若启用 `dsh-recall` 冷会话唤醒，按需配置 `ReadWritePaths=<dsh-root>/state/.dsh` 放行热层状态目录及其锁文件与原子临时文件），配合 SSH 本地端口转发即可免公网暴露安全访问。

---

## 4. 数据源适配能力矩阵

| 数据源 | ID | 底层读取方式 | 本地检索引擎 | 角色过滤 | 正则搜索 | 分组维度 | 特色能力 |
| :--- | :--- | :--- | :--- | :---: | :---: | :--- | :--- |
| **T3 Code** | `t3` | `node:sqlite` 只读打开 `statev2.sqlite` | 原生 FTS5 `trigram` + 短词 `LIKE` / Regex 回退 | 支持 | 支持 | T3 项目（自动过滤 0 会话空项目） | 自动过滤 subagent；解析 `t3-context://` 本地附件；支持 `t3-thread://`（含 UUID 与 `mcp:launch:` / `delegated-task:` ID）、`dsh-session://`、`dsh://session/`、`/?src=<t3\|dsh>&sid=<id>` 及裸 `t3-thread://` / `session-<uuid>` 跨会话跳转（缺失源或打开失败时提示并复制 ID）；声明 `activeTasks` 实时只读监控（`listActiveTasks` + `activeRun` + `streamingDraft`）；声明 `settledFilter` 能力，解析 `settledOverride`/`settledAt` 并在列表与标题回退检索中按真实末条对话时间 `lastMessageAt` 排序与日期过滤；检索按 `scanCap + 1` 精确探测截断（恰达上限不误报 `truncated`，超出时标记 `totalIsLowerBound` 与末页 `unscannedMatches`） |
| **DSH Sessions** | `dsh` | 扫描 `hot` + `cold-vault`；`zstd -dc` 解码多帧 `.v4.jsonl.zstd` | 只读挂载 `session-query.sqlite` (`persisted_docs` FTS5) + `cold-catalog.sqlite` + 元数据兜底 | 支持（有 `session-query.sqlite` 时） | 不支持 | Hot Tier / Cold Vault | `MATCH` 前缀检索并在包含中文（CJK）词元时补充倒序行号有界子串扫描（`ORDER BY rowid DESC LIMIT 10001`，默认上限 `10,000` 行，超限置 `truncated: true`）；支持 `HOT`/`COLD` 标记与冷会话一键唤醒；支持 `dsh-session://`、`dsh://session/` 和裸 `session-<uuid>` 跳转，其他跨会话链接格式见上方 T3 Code 行；v4 解码对缺失 `zstd` 返回 `503`（`DSH_ZSTD_UNAVAILABLE`）、超 `64 MiB`（`ENOBUFS` / `MAXBUFFER`）返回 `413`（`DSH_ARCHIVE_TOO_LARGE`）、损坏帧返回掩码宿主路径且脱敏的 `500` |
| **Markdown Archives** | `markdown` | 递归扫描本地 `.md/.markdown/.mdx` 目录 | 增量本地 FTS5 `trigram`（BM25 排序）+ 短词 `LIKE` / Regex 回退 | 支持（启用本地索引时） | 支持 | YAML `project` 字段或目录名 | 自动解析 YAML Frontmatter；多轮 `## user` / `## assistant` 自动按气泡渲染；索引模式下上限提升至 `8,000` 文件 |
| **Claude Code** | `claude` | 递归扫描 `~/.claude/projects/**/*.jsonl` | 增量本地 FTS5 `trigram` + Regex 回退 | 支持 | 支持 | 工作区目录名 | 自动跳过 `isSidechain` 旁路记录，自动提取 `cwd` 注册为工作区根；索引模式下上限 `4,000` 文件 |
| **Codex CLI** | `codex` | 递归扫描 `~/.codex/sessions/**/*.jsonl` | 增量本地 FTS5 `trigram` + Regex 回退 | 支持 | 支持 | 工作区目录名 | 解析 `session_meta` 与 `response_item(message)`，过滤 `developer` 系统提示；自动剥离 `# AGENTS.md instructions` / `<INSTRUCTIONS>` / `<environment_context>` / `<permissions instructions>` / `<collaboration_mode>` 引导头提取真实标题（空余回退 `Codex <id8>`），并通过 `index_state.extractor_version:codex` 在不破坏 `OWNERSHIP_MAGIC` 下自动刷新旧派生缓存 |
| **Gemini CLI** | `gemini` | 递归扫描 `~/.gemini/tmp/**/chats/session-*.json` | 增量本地 FTS5 `trigram` + Regex 回退 | 支持 | 支持 | 工作区/目录名 | 兼容 `user` / `gemini` / `model` 角色与 `parts` 数组 |
| **Aider** | `aider` | 扫描配置目录下的 `.aider.chat.history.md` | 增量本地 FTS5 `trigram` + Regex 回退 | 支持 | 支持 | 仓库目录名 | 自动将 `# aider chat started` 与 `#### ` 提问切分为结构化对话轮次 |
| **OpenCode** | `opencode` | 递归扫描 `~/.local/share/opencode/storage/session/**/*.json` | 增量本地 FTS5 `trigram` + Regex 回退 | 支持 | 支持 | 工作区目录名 | 读取标准 JSON 会话记录与工作区目录 |

---

### 4.1 v0.3.3 变更

- **Running 面板**：Web 端只为选中的实际数据源显示匹配任务，零匹配则隐藏。All Sources、Starred、Add-on 与 MCP 页仍显示全局面板；轮询和来源徽章计数不变。
- **DSH 分组与过滤**：`/api/sources/:id/groups` 返回工作区分组；列表和搜索按规范工作区 ID（`groupId`）过滤，不按显示标签过滤。标签脱敏，缺少 `cwd` 时使用不透明的兜底标签。条目保留 `HOT` / `COLD` 徽章，旧的 `group=hot|cold` 继续按存储层过滤。
- **文件源 HTTP 搜索**：默认 HTTP 服务将 `/api/search` 和 `/api/sources/:id/sessions` 中符合条件的非空文件源查询交给两个可复用工作线程，涵盖目录扫描、索引同步及回退扫描；最多等待 64 项，排队与执行分别计时（详见下方 §4.2），客户端断开会取消对应作业。CLI 和进程内 `searchSessions` 仍同步。
- **`indexTruncated`**：文件源详情按当前文件元数据校验索引标志，匹配后阅读器显示索引截断徽章。索引字段上限是脱敏后的 524,288 个 UTF-16 码元/字段；该标志不截短详情正文，也不等同于搜索集合的 `truncated`。
- **`workspaceRoots`**：按规范路径去重，显式配置优先；跳过缺失目录，省略严格包含任一显式根的自动发现上级目录，识别到的自动发现工作树标注 `(worktree)`。
- **解析与展示**：Markdown 摘要采用分块有界 Frontmatter 探测（步进 `65,536` 字节，硬上限 `524,288` 字节 / `512 KiB`），当 Frontmatter 超出探测上限或缺失闭合 `---` 时回退至正文标题/文件名并在源 `recentErrors` 记录脱敏诊断；T3 阅读器消息头优先显示有效的 `updatedAt`，否则使用 `createdAt`。

### 4.2 v0.3.4 变更

- **双阶段超时与取消回收**：HTTP 文件源普通 worker 搜索任务默认执行超时为 **`30s`**，正则任务独立默认 **`5s`**，排队等待与 worker 执行分别计时（CLI `search` 直接调用适配器，不经该 worker 池）。正则排队单独限流为最多 **`16`** 项（普通搜索保留独立 **`64`** 项队列上限），防止慢正则灌满队列触发普通搜索 `503 FILE_SEARCH_OVERLOADED`。双 worker 模式下启动预热仅覆盖普通 `search` 角色，`regex` worker 按需创建。程序化池选项 `cancelGraceMs` 默认 **`5s`**；内联索引任务取消后在当前批边界尝试停止，宽限期到点时发起强制终止，槽位须待确认终止后才释放。配置热重载（`invalidate()`）会使排队及在途文件搜索失效，被失效的单源请求返回 `FILE_SEARCH_INVALIDATED` / HTTP `409`（跨源 `/api/search` 通过 HTTP `200` + `errors[]` 表达）。
- **正则字段截断（`regexFieldCapped`）**：每个正则匹配字段最多扫描前 **`32,768` 个 UTF-16 码元**（字段尾部可能存在未检查命中，边界处词界按前缀判定）；HTTP `/api/search` 与单源 `/api/sources/:id/sessions` 均会透传 `regexFieldCapped: true`（前端在零命中时也会提示），CLI `search --json` 暂未透传该字段。
- **超时与队列过载响应差异**：单源搜索超时可返回 HTTP `504`（`FILE_SEARCH_TIMEOUT` / `REGEX_TIMEOUT`）；跨源 `/api/search` 对多数单源 worker 错误保留 HTTP `200`，通过 `errors[]`、`hasErrors: true` 与单源 `statusCode` 表达（但 `FILE_SEARCH_OVERLOADED` 会重新抛出，返回 HTTP `503`）。
- **JSON 请求体上限**：`readJsonBody()` 默认限制 JSON 请求体为 **`32,768` 字节**，超限返回 HTTP `413`（与 DSH `.v4.jsonl.zstd` 归档解压 `64 MiB` 上限分属不同入口）。
- **T3 健康快照刷新**：请求线程不执行 SQLite 查询，`refreshHealth()` 通过 `setImmediate()` 延后调度；普通非正则搜索完成后按 `2s` 新鲜度触发后台刷新，健康检查遇到超过 `10s` 的旧快照触发刷新（正则 worker 搜索不经过普通搜索刷新分支）。

## 5. 可选高阶插件（MCP Search Add-on）接入与协议中立适配

### 5.1 为什么推荐宿主机原生 `stdio` 接入（而非 Docker Compose）？

`agent-archive-viewer` 的分屏代码阅读与外部 IDE 深链依赖宿主机真实路径坐标系，且 Claude Desktop、Cursor、Codex 等客户端均在宿主机以原生 `stdio` 运行 MCP。通过原生 `stdio` 绑定 `gitea-search-mcp`：
- **一次安装、四端共享**：Claude、Cursor、Codex 与 Archive Viewer 共享同一份本地裸镜像与 FTS5 索引库，零重复部署；
- **零网络暴露面**：`stdio` 子进程不监听任何 TCP 端口；
- **零手动重启与断线自愈**：以 `--config ./archive-viewer.local.json` 启动服务后，运行 `archive-viewer mcp link ... --config ./archive-viewer.local.json`，在浏览器点击顶栏 `🔄`（或引导页的「立即检测并热加载」按钮）即可在线激活（`host`/`port` 监听变更除外）；`stdio` 桥接（`McpStdioBridge`，支持可选 `handshakeTimeoutMs`，默认 `12000ms`）在冷启动瞬时异常退出、握手超时或非 RPC 传输断连时按有界退避自动重连，对显式 JSON-RPC `initialize` 拒绝及 `ENOENT`/`EACCES` 快速失败不循环拉起，并在显式手动调用 `ensureConnected()` 时重武装已耗尽的重试计数；Web SPA 在 `MCP 待命` 时执行有界退避复查（`1500ms / 3000ms / 6000ms`）、实时 MCP 调用后同步 `/api/health` 并在状态弹窗内渲染独立的 `#aavStatusMcpSec` 诊断栏；`Streamable HTTP` 桥接支持会话 ID 过期（`400`/`401`/`403`/`404`/`410`）透明单次重握手自愈。

### 5.2 三种接入方式

1. **自动扫描并复用宿主机已有客户端配置**：
   ```bash
   node bin/archive-viewer.mjs mcp scan
   node bin/archive-viewer.mjs mcp link --config ./archive-viewer.local.json
   ```
   自动只读检测 `~/.cursor/mcp.json`、`~/.claude.json`、Claude Desktop 配置及 `~/gitea-search-mcp` 目录，完成 `initialize` + `tools/list` 握手校验后写入 `0600` 配置文件。
2. **直接粘贴 `mcpServers` 标准片段**：
   在 `archive-viewer.local.json` 中可直接粘贴主流客户端格式（见 `examples/mcp-claude-compat.json`；Viewer 配置加载器对 `mcp.command`、`mcp.args` 及 `mcpServers` 中的 `~/` 路径均支持自动展开，若需同时粘贴至 Claude Desktop / Cursor 建议使用绝对路径）：
   ```json
   {
     "mcpServers": {
       "gitea-search": {
         "command": "node",
         "args": ["/path/to/gitea-search-mcp/bin/mcp-server"],
         "env": { "GITEA_MIRROR_ROOT": "/srv/gitea-mirror" }
       }
     }
   }
   ```
3. **对接任意第三方只读检索 MCP（协议中立 `generic-search` 与 `argMap`）**：
   - 当 `profile: "auto"` 连接非 `gitea-search-mcp` 服务时，桥接层会自动根据 `tools/list` 的 `inputSchema` 推断查询参数名（如 `query` / `q` / `pattern`）、条数上限参数名（如 `max_results` / `limit` / `top_k`）以及文档读取参数（`{ repo, path }` 或 `{ uri }`），并自动拦截任何包含 `delete/write/create/update/sync/exec` 的非只读工具。
   - 结果解析器（`lib/mcp/compare.mjs`）按序兼容：**MCP `structuredContent` / JSON 数组** → **`resource` / `resource_link` 块** → **`gitea-search-mcp` 列表与 `git-grep` 行** → **Markdown 链接列表与单篇 Markdown 兜底渲染**。
   - 如需精细指定参数名映射，可在 `customProfile.argMap` 中声明：
     ```json
     {
       "mcp": {
         "url": "http://127.0.0.1:8787/mcp",
         "customProfile": {
           "id": "my-rag",
           "map": { "docs": "query_knowledge", "read": "fetch_doc" },
           "argMap": { "queryParam": "q", "limitParam": "top_k", "docUriParam": "uri", "preferUriRead": true }
         }
       }
     }
     ```

---

## 6. HTTP API 速查表

| 方法 | 路径 | 说明 |
| :--- | :--- | :--- |
| `GET` / `HEAD` | `/healthz` | 极简存活探针（免鉴权，返回 `{ ok, version }`；`HEAD` 返回相同状态码与安全头且响应体为空；`/`、`/index.html`、`/assets/*` 同样支持 `HEAD`） |
| `POST` | `/api/auth/login` | 校验令牌并写入 `aav_token` Cookie（需 `X-Archive-Viewer-CSRF: 1`） |
| `GET` / `HEAD` | `/api/health` | 返回版本、`sqliteFts5`（`{ ok, sqlite, fts5, error }`）、`localIndex`（`{ enabled, available, mode, trust, statisticsAvailable, fts5Supported, indexedDocs, lastSyncAt, degradedReason, sources, workers }`；`fts5Supported` 仅代表 SQLite FTS5 能力而非文件索引可用性；`workers` 为 `{ reporting, degraded }`，任一搜索 worker 无法打开索引时 `available` 为 `false`；请求线程不执行 SQLite 查询：T3 源 `count` 取自通过 `setImmediate()` 在请求外刷新的快照（启动时、普通非正则搜索后超过 `2s` 时及健康读取遇到超过 `10s` 旧快照时触发，正则 worker 搜索不经过普通搜索刷新分支，遇锁不等待），首个快照前为 `null` 并附 `healthPending: true`；注入的本地索引若无 `peekStats()` 则以 `healthUnknown: true` 报告；自愈后额外附带脱敏 `lastRecovery`，不暴露宿主机 `dbPath`；CLI `doctor` 另输出 `component` 与 `fix`）、`sources[]`（文件来源首次后台扫描期间返回 `count: null` 与 `healthPending: true`，完成后含单源 `count`、`skippedCount` 与已脱敏 `recentErrors`，`0` 会话目录同样命中 TTL 负缓存）及 `mcp` 状态（`HEAD` 保留相同鉴权与安全头且响应体为空） |
| `GET` / `HEAD` | `/api/active-tasks` | 只读聚合声明 `capabilities.activeTasks` 的源中正在执行/排队/等待确认的任务（可选 `?source=<id>` 过滤，未知源返回 `404`；返回 `{ ok, count, activeCount, waitingCount, staleCount, polledAt, hasErrors, errors, items }`） |
| `GET` | `/api/mcp/onboarding` | 返回脱敏后的本机可复用 MCP 候选列表与一键绑定命令模板 |
| `GET` | `/api/docs/manual` | 读取内置离线帮助文档（支持 `?doc=guide`、`?doc=manual` 或 `?doc=readme`） |
| `POST` | `/api/admin/reload` | 重新读取启动时指定的配置文件，热刷新数据源、本地索引与 MCP 桥接（保留当前监听 `host`/`port`，需 CSRF 头，不读取 JSON 请求体）；使旧队列和活动文件搜索失效，被失效的单源请求返回 `FILE_SEARCH_INVALIDATED` / `409`（跨源 `/api/search` 以 `200` + `errors[]` 表达） |
| `GET` | `/api/sources` | 返回已激活数据源列表与能力声明 |
| `GET` | `/api/search` | 跨全部已激活数据源并行搜索（支持 `q`（响应 `query` 字段经 `redactText(q)` 脱敏）、`role`（仅 `user`/`assistant`）、`since` / `until`（`YYYY-MM-DD` 或 ISO 时间）、`exclude_settled` / `excludeSettled`（`1\|0\|true\|false\|yes\|no`，仅转发给声明 `capabilities.settledFilter` 的源，无该能力的源安全忽略）、`limit`（正整数）、`offset`（非负整数，默认 `0`）——非法 `role`/`since`/`until`/`limit`/`offset`/`exclude_settled` 或不安全 `regex` 一律返回 HTTP `400` `{ ok: false, error }`；若正则触发每字段 `32,768` UTF-16 码元截断则返回 `regexFieldCapped: true`；跨源请求对多数单源 worker 错误或超时保留 HTTP `200` 并通过 `errors[]`/`hasErrors`/单源 `statusCode`（如 `504`）报告，队列满触发的 `FILE_SEARCH_OVERLOADED` 会重新抛出并返回 HTTP `503`；单源条目附带 `truncated`、`unscannedMatches`（截断源已翻至末页时为 `true`）及可选 `totalIsLowerBound: true`；不支持正则的源返回 `engine: "unsupported"`；本地索引运行时回退附带 `indexFallback: true` 与脱敏 `degradedReason`） |
| `GET` | `/api/sources/:id/groups` | 获取指定数据源的分组统计（支持 `?exclude_settled=1\|0\|true\|false\|yes\|no` / `excludeSettled`，非法布尔值返回 HTTP `400`；声明 `settledFilter` 的源在过滤后自动隐藏全为已结案会话的项目胶囊以保证 `sum(groups) === All`） |
| `GET` | `/api/sources/:id/sessions` | 列出或检索单源会话（支持 `q`、`group`、`role`、`regex`、`since`、`until`、`exclude_settled` / `excludeSettled`（`1\|0\|true\|false\|yes\|no`）、`limit`（默认 `100`，上限 `500`）与 `offset`（默认 `0`）；非法 `role`/`since`/`until`/`limit`/`offset`/`exclude_settled` 返回 HTTP `400`；单源超时可返回 `504`，被热重载失效返回 `409`（`FILE_SEARCH_INVALIDATED`），队列满返回 `503`（`FILE_SEARCH_OVERLOADED`）；正则触发每字段 `32,768` UTF-16 码元截断时透传 `regexFieldCapped: true`；T3 会话输出 `settled`/`settledAt`/`lastMessageAt`，列表与标题回退按 `lastMessageAt DESC` 排序与日期过滤，消息正文命中按匹配消息时间过滤并按相关度/消息时间排序；响应含 `{ offset, limit, total, hasMore, items, truncated, unscannedMatches }`，截断时额外附带 `totalIsLowerBound: true`，底层按确定性唯一二级键排序杜绝同时间戳跨页重漏行） |
| `GET` | `/api/sources/:id/sessions/:sid` | 读取单条会话完整消息（已脱敏；DSH v4 归档缺失 `zstd` 返回 `503`，解压超 `64 MiB` 返回 `413`，损坏流返回无宿主路径泄露的 `500`） |
| `GET` | `/api/sources/:id/sessions/:sid/export.md` | 下载脱敏 Markdown 导出文件（不进行浏览器时区换算：仅将消息时间戳首个 `T` 分隔符替换为空格、首个 `Z` 替换为 ` UTC` 而不改变数值与显式偏移以利跨环境复现，Web SPA 则统一按浏览器本地时区渲染并在悬停时附带原始 `UTC` 对照；支持 `?frontmatter=1\|0\|true\|false\|yes\|no` / `includeFrontmatter` 与 `?timestamps=1\|0\|true\|false\|yes\|no` / `includeTimestamps`；非法布尔值返回 HTTP `400`） |
| `POST` | `/api/sources/:id/recall` | 触发 DSH 冷会话唤醒钩子（需 CSRF 头，JSON 请求体上限 `32,768` 字节超限返回 `413`） |
| `GET` | `/api/fs/roots` | 获取经展示裁剪后的工作区根目录列表（当配置嵌套工作区根时，仅隐藏其**非显式配置**的严格上级根，显式配置根始终保留；此列表仅用于 UI 展示，不能用于判定完整授权范围——其他 `/api/fs/*` 接口仍使用完整授权根集合） |
| `GET` | `/api/fs/tree?path=...&filter=...` | 浏览目录或递归按文件名片段过滤 |
| `GET` | `/api/fs/file?path=...` | 安全读取单个文本/代码/Markdown/Diff 文件元信息与内容 |
| `GET` | `/api/fs/raw?path=...` | 安全读取白名单目录内图片/SVG 原始字节（SVG 强制 `sandbox` CSP） |
| `GET` | `/api/mcp/search` | 执行单路 MCP 检索（必填 `q`；严格校验 `mode` 为 `hybrid\|semantic\|docs\|code\|workspace`、`scope` 为 `curated\|sessions\|all`、`max_results` 为 `[1, 50]` 整数并透传至底层工具，默认值 `20`；非法参数返回 HTTP `400`） |
| `GET` | `/api/mcp/compare` | 并行执行三路对比并返回 RRF 诊断矩阵（必填 `q`；严格校验 `scope` 为 `curated\|sessions\|all`、`max_results` 为 `[1, 50]` 整数并透传至底层工具，默认值 `15`；非法参数返回 HTTP `400`） |
| `GET` | `/api/mcp/doc` | 通过 MCP 读取远端文档（支持 `repo+path` 或 `uri`，支持回退本地 DSH 会话） |
| `POST` | `/api/mcp/call` | 白名单只读 MCP `tools/call` 调试接口（需 CSRF 头） |

---

## 7. 安全模型与实现边界

1. **网络与浏览器防护**：默认回环 `127.0.0.1`；非回环强制 `--auth-token`（`timingSafeEqual` 校验，HTTPS/反向代理下自动附加 `Secure` Cookie 属性）；全局严格 CSP（`script-src 'self'`）、`POST` CSRF 头校验，以及外部 IDE 深链 URI 协议白名单与 POSIX Shell 单引号转义。
2. **文件沙箱与全链路脱敏**：每次访问先执行 `fs.realpathSync` 校验根边界；宽目录守卫（`getBroadRoots()` / `isBroadRoot()`）默认拒绝 `/`、`/root`、`/home`、`/Users`、`$HOME` 等宽目录；前后端同步实施路径感知敏感文件拦截（覆盖 `.env*` 但放行 `.env.example` / `*.sample` 安全模板，拦截 `*.key`、`*.pem`、`*.tfvars`、`*.local.json`、`.mcp.json`、`claude_desktop_config.json`、`.kube/config`、`.aws/credentials`、`.docker/config.json`、`.ssh/config`、`service-account*.json`、`auth.json`、`credentials.json`、`settings.json`、`statev2.sqlite`、`.npmrc`、`.git-credentials` 及含 POSIX `\` / `\n` 的变体文件名）强制返回 `403`；所有会话正文、会话标题、Markdown 导出 Frontmatter、工作区文本读取、本地派生索引以及 MCP 检索/文档/调试返回文本均经过线性时间统一脱敏（支持带引号及内部 `\"` 转义的 JSON/YAML 键值脱敏，同时保留 40 位 Git SHA 与数值型 Token 计数不误伤）。
3. **DSH 冷归档边界说明**：本地 DSH 检索优先查询 `state/.dsh/session-query.sqlite`（覆盖活跃热会话全文）与 `cold-catalog.sqlite` 摘要，仍不会在单次请求中实时解压上千个冷归档 `.v4.jsonl.zstd`；如需跨全量历史冷归档与多 Git 仓库做中文分词或语义召回，请通过 `🔌 扩展检索` 挂载 `gitea-search-mcp`。

## v0.3.7 阅读与文件

在会话中选择 `owner/repo:path` 可并排阅读文件。先将仓库目录加入 workspaceRoots，规范路径末两段需与 owner/repo 唯一匹配。找不到、匹配多个仓库、敏感文件或链接指向仓库外时会提示原因，并保留当前阅读位置。

可在侧栏打开收藏，在搜索区访问 MCP。窄屏用“更多源”切换来源。工作区过滤先于分页。长会话可折叠轮次，T3 连续进度折叠后保留最终回复。复制续接命令不会执行它。

正则检索会在执行前拒绝连续三个或更多相同分组、各自重复次数可变且有限、次数组合超过 32,768 的表达式。可合并相同分组或缩小重复范围。该检查不增加后台探针长度。
