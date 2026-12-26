# Agent Archive Viewer 测试流程与模拟沙箱规范（Testing & QA Guide）

> 适用版本：`v0.3.7` · Node.js `>=22.16.0` · 零外部 npm 依赖 · 全流程支持离线与隔离容器/测试环境执行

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
| **Gate 1：静态卫生与不变量对齐** | `npm run test:hygiene`<br>`npm run test:vendor`<br>`npm run test:docs` | • 零私钥、API Token、RFC1918 私网地址或内部域名残留（发版态加 `--require-history` 扫全量 Git 历史）<br>• `check-static-invariants.mjs` 校验前后端敏感黑名单同构、`Dockerfile` 非 root 与 `/healthz` `HEALTHCHECK` 及离线文档打包隔离、SQLite `LIKE ... ESCAPE`、前端零裸 `fetch`/内联脚本与全仓语法检查<br>• `public/vendor/*` 6 个离线前端依赖 SHA-256 严格一致<br>• `test/doc-alignment.test.mjs` 对版本号、Node 基线、CLI 参数（含 `index` 子命令）、环境变量、HTTP 路由（含 `/api/active-tasks` 与 `/api/sources/:id/*`）、相对链接及 §3.4 JSON 示例做结构化对齐校验（不覆盖全部自然语言行为声明） | 0 违规、0 漂移 |
| **Gate 2：单元与安全契约测试** | `npm test` | • 8 类数据源解析、多帧 `zstd` 解码（含缺 `zstd` `503`、`>64 MiB` `413` `ENOBUFS`/`MAXBUFFER` 与损坏流 `500` 零宿主路径泄露）、DSH `session-query.sqlite` `MATCH`-first 与中文子串有界补扫检索<br>• 本地增量 FTS5（微批同步、WAL 截断、损坏自愈、`index` 源库与 v4 标记保护、`trigram` + 短词中文 `LIKE` + 角色与夏令时自然日过滤下推）及 T3 活跃任务监控、`settled`/`lastMessageAt`、`scanCap + 1` 精确截断与 `unscannedMatches`、Codex 引导头剥离<br>• `MCP_ARGS_JSON`/`MCP_HEADERS_JSON`、`since`/`until` 与 `/api/mcp/*` 参数严格边界校验、`realpath` 沙箱、宽目录阻断（含 macOS `/private/etc`）、路径感知敏感文件 `403`（含 `.kube/config`、POSIX `\`/`\n` 防护与 `.env.example` 模板放行）、20 类线性时间（`<50ms` 防 ReDoS）脱敏、Host 头防 DNS 重绑定与 CSP/CSRF/Bearer/Cookie 鉴权<br>• 协议中立 `generic-search`、`gitea-search` 三路 RRF 对比与非只读工具 `403` 拦截 | 0 失败；仅允许平台/权限声明的预期跳过（Linux 专属索引测试在非 Linux 跳过，`R3.5.3` `chown` 测试在非 root 跳过；完整 0 跳过验收需 Linux `root` + Python 3） |
| **Gate 3：模拟环境部署与黑盒 E2E** | `npm run test:e2e` | 顺序：① CLI `doctor` 验证八源、单机模式并记录文件源实际引擎（`local-fts5` 或 `scan` 回退）；② 启动独立 HTTP 子进程，验证严格 CSP 与 `generic-search` 初始态；③ 八源 `/api/search`（T3 `fts5`、DSH `dsh-fts5`，以及按 `localIndex.available` 实测的文件源 `local-fts5` 或 `scan`，成功行打印实际 `fileIndexEngine`）；④ 双字中文回退、T3 附件、脱敏 Markdown 导出；⑤ 工作区读取、Diff/PNG/沙箱 SVG、敏感文件与软链接越界拦截；⑥ DSH 多帧冷会话 `recall` 与 CSRF；⑦ CLI `mcp link`、`/api/admin/reload`、三路 RRF 及写工具 `403`；⑧ 离线文档与 `docs/dev` 隔离；⑨ CLI `search`、Bearer 与 HttpOnly Cookie 鉴权；⑩ `npm pack` 树外解包验证。 | 10 阶段全部通过（需验证派生 FTS 索引的环境须核对输出为 `local-fts5`） |
| **Gate 4：Forgejo Linux CI** | `.forgejo/workflows/ci.yml` | 推送至 `main` 或 PR 时在 `ubuntu-latest` 使用运行器自带的 Node.js（检查 `>=22.16.0`），按需安装 `zstd`，执行 `npm run check:all`；无 OS/Node 矩阵。 | 工作流全绿 |
| **Gate 5：GitHub 跨平台矩阵 CI** | `.github/workflows/ci.yml` | 仅在 `github.com` 运行：macOS（Node 22）在工作流触发时运行；Ubuntu（Node `22.16.0` 和 `24`）与 Windows（Node 22）仅在公开仓库或 `workflow_dispatch` / `workflow_call` 输入 `run_all_platforms: true` 时运行。各作业执行 `npm run check:all`。 | 目标平台作业全绿 |

---

### v0.3.3 专项回归

`npm test` 的 `test/*.test.mjs` 匹配以下候选专项；隔离环境可用 `node --test test/v033-*.test.mjs` 单独执行：

| 测试文件 | 覆盖范围 |
| :--- | :--- |
| `test/v033-bug10.test.mjs` | HTTP 冷索引并发与取消、阅读器截断元数据、Worker 错误回传、索引热重载与源库路径保护 |
| `test/v033-bug12-bug13.test.mjs` | T3 消息时间、Markdown 长 Frontmatter、ViewerKit 回退翻译、工作区根去重和工作树标注 |
| `test/v033-bug14.test.mjs` | Running 的单来源过滤、空面板隐藏、全局视图和来源计数 |
| `test/v033-bug15.test.mjs` | DSH 工作区 ID 与标签、分组及分页、冷热标记和旧过滤参数 |

### v0.3.4 专项回归（23 份）

隔离环境可用 `node --test test/v034-*.test.mjs` 单独执行；标注 Linux 的专项在非 Linux 平台自动跳过，标注 `root` / Python 3 的专项需对应环境：

| 分类 | 测试文件 | 覆盖范围与环境条件 |
| :--- | :--- | :--- |
| **正则与并发 Worker** | `v034-a1-regex-isolation.test.mjs`、`v034-a2-redos.test.mjs`、`v034-a3b-cancel-reclaim.test.mjs`、`v034-a3-reload.test.mjs` | 正则隔离与事件循环无阻塞、ReDoS 静态守卫与探针预筛、`cancelGraceMs` 取消回收与批边界一致性（`A3b.2` Linux）、reload 后索引复用与新 inode 校验（Linux） |
| **索引信任、目录策略与维护锁** | `v034-a3-2-index-open.test.mjs`、`v034-b2a-index-maintenance-lock.test.mjs`、`v034-r2-review-fixes.test.mjs`、`v034-r3-review-fixes.test.mjs`、`v034-r3-5-default-dir.test.mjs`、`v034-slice1.test.mjs`、`v034-slice2.test.mjs`、`v034-slice3-cli-maintenance.test.mjs` | 打开锁等待重试与 `workers` 状态（Linux）、维护独占锁与过期清理（Linux）、目录换名/批边界取消/健康无锁（Linux）、`0700` 与非正则 T3 标题全量扫描（Linux）、默认 `~/.cache/agent-archive-viewer` 收紧/符号链接拒绝/异主拒绝（Linux；`R3.5.3` 需 `root`）、路径与发布准入（`slice1`，Linux `root`）、并发锁与恢复（`slice2`，Linux `root` + Python 3）、CLI 维护与旧 v3 缓存拒绝保留（`slice3`，Linux `root`） |
| **Rev6 边界与状态观测** | `v034-rev6-controls.test.mjs`、`v034-rev6-http.test.mjs`、`v034-rev6-static.test.mjs`、`v034-rev6-status.test.mjs` | 观测桩与轨迹匹配、HTTP 首次访问（Linux）、静态与本地索引边界、内存/文件/错误状态观测（Linux） |
| **授权根、导出、脱敏与诊断** | `v034-a4-auth-roots.test.mjs`、`v034-audit.test.mjs`、`v034-b1a-no-timestamps.test.mjs`、`v034-redact-mask-idempotency.test.mjs`、`v034-release-gaps.test.mjs`、`v034-release-repair.test.mjs`、`v034-unified-diagnostics.test.mjs` | 授权根与 `/api/fs/roots` 展示裁剪、截断预览丢弃残尾行与取消保留进度（`A-02` Linux）、`--no-timestamps` 省略 3 个 frontmatter 字段、已脱敏掩码幂等、FTS 能力与路径脱敏（部分 Linux）、`doctor`/HTTP `fts5Supported` 独立探测、统一健康快照无 getter/SQLite 副作用 |

A3b.2 在取消后重新搜索，要求使用本地 FTS5、文档和索引行完整，工作池关闭后索引目录内无 `.creating` 残留。

Linux 的八个 A-L1 用例（`raw-main`、`raw-shm`、`E1`、`E2`、`E3`、`E7`、`E6-abort`、`E6-identify`）依赖 Python 进程通过 `/proc/locks` 匹配 SQLite 对端的主文件和共享内存锁。读取失败时检查 procfs 权限。找不到匹配记录时核对 PID 命名空间、overlayfs 设备号映射和实际锁行为。两种情况都保留失败，在支持的 Linux 宿主上逐项复验，不能因在容器内运行就跳过或判为通过。

辅助桩位于 `test/helpers/`（9 份：`rev6-matrix.mjs`、`rev6-observe.cjs`、`rev6-slice1-entry.mjs`、`s2-lock.py` [Linux + Python 3]、`s2-newcomer.mjs`、`s2-observe.mjs`、`s2-peer.mjs`、`s2-race.mjs`、`s3-observe.cjs`）。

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

## v0.3.7 回归检查

在合成工作区验证唯一仓库匹配、跨根链接拒绝、来源刷新失败隔离和退避。键盘选中末项后缩小窗口，确认焦点移到更多源，放大后回到选中项。计时回归保留十倍输入耗时比小于 25 的断言，单例与批量上限分别为 500 ms 和 1500 ms。
非 Linux 系统不具备索引目录权限校验条件，租约清理测试须确认保留全部文件与待处理项。Linux 测试逐项注入删除失败。重连以子进程退出为准，脱敏复杂度采用独立测试进程五组等输入总量的 CPU 批次比值的中位数，每侧至少累计 64 ms CPU，最多 32 轮，样本不足时报错。墙钟上限另行检查。

### Linux 仅回环验收

若共享运行器把临时端口范围扩到 1024–65535，系统自动选取的端口可能属于 Fetch 禁用端口，导致请求发出前就报 `bad port`。在具备网络命名空间权限的 Linux 验收机预先安装运行时和依赖，然后执行以下命令。命名空间退出后自动释放。保留完整测试集、Fetch 和超时设置，不改宿主网络。

```bash
unshare --net bash -ec 'ip link set lo up
cat /proc/sys/net/ipv4/ip_local_port_range
npm run check:all'
```

确认命名空间显示的临时端口范围为 32768–60999。Rev6 会记录分配到的回环端口，便于区分端口故障与服务端错误。
