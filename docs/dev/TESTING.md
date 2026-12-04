# Agent Archive Viewer 测试流程与模拟沙箱规范（Testing & QA Guide）

> 适用版本：`v0.3.3` · Node.js `>=22.16.0` · 零外部 npm 依赖 · 全流程支持离线与隔离容器/测试环境执行

---

## 1. 测试设计原则与沙箱隔离

1. **宿主机真实数据零触碰**：所有自动化测试与黑盒 E2E 均显式开启 `--no-auto-discover` 并使用独立临时目录，严格隔离开发者本机 `$HOME` 下的真实会话库与配置文件。
2. **模拟环境 100% 真实同构**：通过 `scripts/setup-sim-env.mjs` 自动生成涵盖全部 **8 类数据源**、真实多帧 `.v4.jsonl.zstd` 归档、SQLite FTS5 库、工作区代码/Diff/图片/SVG、恶意软链接逃逸样本、敏感凭据样本以及双模式 Mock MCP Server 的沙箱环境。
3. **五道硬门禁（Fail-Closed Gates）**：卫生脱敏校验、静态安全不变量校验、离线静态资源哈希校验、单元/文档契约测试与全链路黑盒 HTTP/CLI + `npm pack` 树外打包测试全部通过后，方进入跨平台矩阵发布。

---

## 2. 分层测试流水线（5-Gate QA Pipeline）

```mermaid
flowchart LR
    G1["Gate 1: 静态与卫生门禁<br/>check-hygiene + check-static-invariants<br/>+ verify-vendor + doc-alignment"] --> G2["Gate 2: 单元与契约测试<br/>node --test test/*.test.mjs"]
    G2 --> G3["Gate 3: 模拟环境全功能 E2E<br/>setup-sim-env + run-functional-e2e<br/>+ npm pack 树外解包冒烟"]
    G3 --> G4["Gate 4: Linux 容器 CI<br/>.forgejo/workflows/ci.yml<br/>(干净镜像全套门禁)"]
    G4 --> G5["Gate 5: 跨平台 CI 与发布门禁<br/>.github/workflows/ci.yml & release.yml<br/>(Ubuntu / macOS / Windows)"]
```

| 门禁阶段 | 对应脚本 / 命令 | 核心核验内容 | 通过判据 |
| :--- | :--- | :--- | :--- |
| **Gate 1：静态卫生与不变量对齐** | `npm run test:hygiene`<br>`npm run test:vendor`<br>`npm run test:docs` | • 零私钥、API Token、RFC1918 私网地址或内部域名残留（发版态加 `--require-history` 扫全量 Git 历史）<br>• `check-static-invariants.mjs` 校验前后端敏感黑名单同构、`Dockerfile` 非 root 与 `/healthz` `HEALTHCHECK` 及离线文档打包隔离、SQLite `LIKE ... ESCAPE`、前端零裸 `fetch`/内联脚本与全仓语法检查<br>• `public/vendor/*` 6 个离线前端依赖 SHA-256 严格一致<br>• `package.json`、`CHANGELOG.md`、`README.md`、`docs/USER-GUIDE.md`、`docs/MANUAL.md`、`docs/dev/*` 与 CLI 参数（含 `index` 子命令）、环境变量、全量 HTTP 路由（含 `/api/active-tasks` 与 `/api/sources/:id/*`）双向 100% 对齐且无断链 | 0 违规、0 漂移 |
| **Gate 2：单元与安全契约测试** | `npm test` | • 8 类数据源解析、多帧 `zstd` 解码（含缺 `zstd` `503`、`>64 MiB` `413` `ENOBUFS`/`MAXBUFFER` 与损坏流 `500` 零宿主路径泄露）、DSH `session-query.sqlite` `MATCH`-first 检索<br>• 本地增量 FTS5（微批同步、WAL 截断、损坏自愈、`index` 源库保护、`trigram` + 短词中文 `LIKE` + 角色与夏令时自然日过滤下推）及 T3 活跃任务监控、`settled`/`lastMessageAt`、`scanCap + 1` 精确截断与 `unscannedMatches`、Codex 引导头剥离<br>• `MCP_ARGS_JSON`/`MCP_HEADERS_JSON`、`since`/`until` 与 `/api/mcp/*` 参数严格边界校验、`realpath` 沙箱、宽目录阻断（含 macOS `/private/etc`）、路径感知敏感文件 `403`（含 `.kube/config`、POSIX `\`/`\n` 防护与 `.env.example` 模板放行）、20 类线性时间（`<50ms` 防 ReDoS）脱敏、Host 头防 DNS 重绑定与 CSP/CSRF/Bearer/Cookie 鉴权<br>• 协议中立 `generic-search`、`gitea-search` 三路 RRF 对比与非只读工具 `403` 拦截 | 全部用例 PASS、0 失败、0 跳过 |
| **Gate 3：模拟环境部署与黑盒 E2E** | `npm run test:e2e` | 顺序：① CLI `doctor` 验证八源、FTS5 与单机模式；② 启动独立 HTTP 子进程，验证严格 CSP 与 `generic-search` 初始态；③ 八源 `/api/search`（`fts5`、`dsh-fts5`、`local-fts5`）；④ 双字中文回退、T3 附件、脱敏 Markdown 导出；⑤ 工作区读取、Diff/PNG/沙箱 SVG、敏感文件与软链接越界拦截；⑥ DSH 多帧冷会话 `recall` 与 CSRF；⑦ CLI `mcp link`、`/api/admin/reload`、三路 RRF 及写工具 `403`；⑧ 离线文档与 `docs/dev` 隔离；⑨ CLI `search`、Bearer 与 HttpOnly Cookie 鉴权；⑩ `npm pack` 树外解包验证。 | 10 阶段全部通过 |
| **Gate 4：Forgejo Linux CI** | `.forgejo/workflows/ci.yml` | 推送至 `main` 或 PR 时在 `ubuntu-latest` 使用运行器自带的 Node.js（检查 `>=22.16.0`），按需安装 `zstd`，执行 `npm run check:all`；无 OS/Node 矩阵。另有 `.forgejo/workflows/contract-lock.yml` 用可信基线校验指向 `main` 的 PR。 | 工作流全绿 |
| **Gate 5：GitHub 跨平台矩阵 CI** | `.github/workflows/ci.yml` | 仅在 `github.com` 运行：macOS（Node 22）在工作流触发时运行；Ubuntu（Node `22.16.0` 和 `24`）与 Windows（Node 22）仅在公开仓库或 `workflow_dispatch` / `workflow_call` 输入 `run_all_platforms: true` 时运行。各作业执行 `npm run check:all`。 | 目标平台作业全绿 |

---

### 私有 v0.3.3 审查候选回归（Unreleased）

`npm test` 的 `test/*.test.mjs` 匹配以下候选专项；隔离环境可用 `node --test test/v033-*.test.mjs` 单独执行：

| 测试文件 | 覆盖范围 |
| :--- | :--- |
| `test/v033-bug10.test.mjs` | HTTP 冷索引搜索的并发响应、冷/热搜及 CLI 匹配、阅读器索引截断标志和元数据校验 |
| `test/v033-bug12-bug13.test.mjs` | T3 消息时间、Markdown 长 Frontmatter、ViewerKit 回退翻译、工作区根去重和工作树标注 |
| `test/v033-bug14.test.mjs` | Running 的单来源过滤、空面板隐藏、全局视图和来源计数 |
| `test/v033-bug15.test.mjs` | DSH 工作区 ID 与标签、分组及分页、冷热标记和旧过滤参数 |

## 3. 模拟测试沙箱（Simulation Environment）使用指南

运行以下命令可在任意临时目录一键生成完整的 8 源模拟沙箱（不读取 `$HOME` 真实数据）：

```bash
# 在指定目录生成完整 8 源模拟环境与配置文件
npm run sim:setup -- --dir /tmp/aav-sim-env --port 3095

# 使用生成的模拟配置直接启动服务（仅监听 127.0.0.1:3095）
node bin/archive-viewer.mjs --config /tmp/aav-sim-env/archive-viewer.sim.json
```

### 模拟沙箱自动构建的资产清单

| 目录 / 文件 | 模拟内容与覆盖特性 |
| :--- | :--- |
| `sources/t3/statev2.sqlite` + `attachments/` | T3 Code 主会话 + 应被自动隐藏的 `subagent` 子会话、`FTS5 trigram` 索引、`t3-context://` 附件链接、`t3-thread://` 跨会话链接 |
| `sources/dsh/` | • `state/.dsh/sessions/` 热会话 + `cold-vault/sessions/` 冷会话（均为双帧拼接 `.v4.jsonl.zstd`）<br>• `state/.dsh/session-query.sqlite`（`persisted_docs` FTS5 全文表）<br>• `cold-vault/cold-catalog.sqlite` 与 `workspace.json`（供测试冷会话一键 `recall`） |
| `sources/markdown/` | 含 YAML Frontmatter 的技术复盘文档与多轮 `## user` / `## assistant` 对话归档 |
| `sources/claude/` & `sources/codex/` | Claude Code JSONL（含 `isSidechain` 过滤样本）与 Codex CLI JSONL（含 `developer` 角色过滤样本） |
| `sources/gemini/`、`aider/`、`opencode/` | Gemini CLI JSON、Aider `.aider.chat.history.md` 与 OpenCode JSON 会话样本 |
| `workspaces/demo-app/` | 真实可浏览的源码（`src/index.ts`）、补丁（`fix.diff`）、矢量图（`arch.svg`）、位图（`logo.png`）、敏感黑名单文件（`.env`、`settings.json`）及越界软链接（`escape-passwd.txt`） |
| `mock-mcp/` + `fake-home/.cursor/mcp.json` | 模拟 `gitea-search-mcp` 三路混合检索服务、模拟第三方 `structuredContent` 通用检索服务，以及供手工 `mcp scan` 探测的客户端配置样本（自动 E2E 不运行 `mcp scan` 或交互式 JSON-RPC 调试台） |
| `archive-viewer.sim.json` | 默认处于**纯单机 Standalone 模式**（`mcp.command: ""`）的 `0600` 配置文件，便于直观体验 `🔌 扩展检索` 引导页与热重载切换 |

---

## 4. 一键验收命令参考

```bash
# 一键运行全部本地验证门禁（Gate 1 ~ Gate 3）
npm run check:all

# 发版前额外校验完整 Git 提交历史卫生（零私网端点、零私钥/Token、零非公开作者邮箱）
node scripts/check-hygiene.mjs --require-history
```
