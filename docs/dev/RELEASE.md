# 维护者发布指南（Release & Provenance Guide）

本仓库采用 **GitHub Actions 同 SHA 三阶段发布流水线（`.github/workflows/release.yml`）+ 官方 Sigstore 构建证明** 完成验证与发版，并通过文件分层确保维护者工程文档（`docs/dev/*.md`）不进入最终用户 `npm pack` 产物与运行容器镜像。

---

## 1. 文档与发布包分层契约

| 分层 | 仓内路径 | `npm pack` 产物 | Docker 运行镜像 | `/api/docs/manual` 在线接口 |
| :--- | :--- | :---: | :---: | :---: |
| **内置离线阅读文档** | `README.md`、`docs/USER-GUIDE.md`、`docs/MANUAL.md` | **是** | **是** | **是**（`readme` / `guide` / `manual`） |
| **随包许可证与变更记录** | `CHANGELOG.md`、`THIRD_PARTY_NOTICES.md`、`LICENSE` | **是** | **是** | 否 |
| **社区治理门面** | `SECURITY.md`、`CONTRIBUTING.md` | 否 | 否 | 否 |
| **维护者工程文档** | `docs/dev/*.md`（含 `TESTING.md`、`RELEASE.md`） | **否**（`package.json#files` 仅匹配 `docs/*.md`） | **否**（`Dockerfile` 仅显式拷贝两份用户手册且 `.dockerignore` 排除 `docs/dev`） | **否**（固定白名单拒绝暴露） |

---

## 2. 发版前预检（Pre-Release Checklist）

在具备 Node.js `>=22.16.0` 与 `zstd` 的隔离测试环境中依次确认：

```bash
# 1) 全套静态卫生、不变量、vendor SHA-256、单元/文档契约测试、8 源黑盒 E2E 与 npm pack 树外冒烟
npm run check:all

# 2) 全量 Git 历史卫生扫描（可通过 ARCHIVE_VIEWER_HYGIENE_FORBIDDEN_REGEX 附加自定义词表）
node scripts/check-hygiene.mjs --require-history

# 3) Docker 非 root 镜像构建与文档隔离冒烟
docker build -t agent-archive-viewer:rc .
docker run --rm agent-archive-viewer:rc --version
docker run --rm --entrypoint node agent-archive-viewer:rc -e 'import fs from "node:fs"; if (!fs.existsSync("/app/docs/USER-GUIDE.md") || !fs.existsSync("/app/docs/MANUAL.md") || fs.existsSync("/app/docs/dev")) process.exit(1);'
```

> **私有候选仓库配额模式说明**：
> - 在私有 GitHub 预演仓库中，`.github/workflows/ci.yml` 默认仅运行 `test-macos`（自动跳过 `test-linux` 与 `test-windows`，必要时可通过 `workflow_dispatch` 传入 `run_all_platforms=true`）；
> - 私有仓推送候选 `v*` 标签时，`release.yml` 仅执行 `preflight` + `test-macos` + `.tgz` 树外打包校验，自动跳过 Sigstore 证明签发与公开 Release 发布。

---

## 3. 公开三步发版流程

1. **定稿版本元数据与变更日志**：
   - 同步更新 `package.json` 版本号、`docs/USER-GUIDE.md`、`docs/MANUAL.md`、`docs/dev/TESTING.md` 适用版本标头及 [`CHANGELOG.md`](../../CHANGELOG.md) 对应章节（由 `test/doc-alignment.test.mjs` 强制校对）。
2. **合入发布主干并确认矩阵全绿**：
   - 按维护者私有工作区惯例，其 `origin` 指向私有 Forgejo，不能作为公开发布入口（公开仓克隆者的 `origin` 可能不同，须以实际授权的发布远端为准）；完成私有审查和独立签核后，须由授权的公开发布器将同一候选 SHA 推送至 `offzen/agent-archive-viewer`，等待 `.github/workflows/ci.yml` 的 Ubuntu（`Node 22.16.0` + `Node 24`）、macOS 与 Windows 全部绿灯。
3. **推送不可变 Annotated Tag 触发同 SHA 发布流水线**：
   ```bash
   git tag -a vX.Y.Z -m "Release vX.Y.Z"
   git push <authorized-public-publisher> vX.Y.Z
   ```
   - `.github/workflows/release.yml` 在同一 Tag Commit 上按序执行：
     1. **`preflight`**：校验附注 Tag 指向当前检出且版本与 `package.json` 一致，运行 `check-hygiene.mjs --require-history`、`check-static-invariants.mjs`、`verify-vendor.mjs` 与 `doc-alignment.test.mjs`；
     2. **`ci`**：复用 `./.github/workflows/ci.yml` 跑满 Ubuntu / macOS / Windows 全套门禁；
     3. **`release`**：生成 `agent-archive-viewer-X.Y.Z.tgz` + `SHA256SUMS` 并校验版本与文件隔离。在检出目录之外安装同一份压缩包，验证 CLI 版本、doctor、serve、健康检查、静态资源和检索，且核对安装前后 SHA-256。随后调用 `actions/attest-build-provenance@v2` 签发官方 Sigstore 证明，随后分两步创建 GitHub Release（从 `CHANGELOG.md` 提取对应章节说明）并上传 `.tgz` 与 `SHA256SUMS` 制品。
   - 已发布的公开 Tag 永久不可覆盖或删除。

## 公开发布前核验

在打标签前读取现有环境，并确认必审人包含指定维护者。环境缺失、读取失败或规则为空时停止。工作流引用不存在的环境可能自动创建一个没有审批规则的环境。

```bash
gh api repos/offzen/agent-archive-viewer/environments/public-release \
  --jq '[.protection_rules[] | select(.type == "required_reviewers") | .reviewers[].reviewer.login] | index("offzen") != null' | grep -Fx true
```

公开标签必须指向 origin/main 的祖先（含当前提交）。获取 main 或祖先校验失败时终止。Actions API 不可用时仍须运行完整 CI。私有预演分支独立验证。
