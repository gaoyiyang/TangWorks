# Upstream Sync Baseline（Codeg & OpenIDEA）

> 本文件由 `AGENTS.md` 强制约束：每次要求同步 **Codeg** 或 **OpenIDEA** 版本时，必须先读取本文件记录的基线 Commit，**仅读取并处理基线之后的增量更新**（`git log <baseline>..HEAD`），并在同步完成后及时更新对应基线与同步日志。

---

## 当前基线总览

| 上游项目     | 上游 GitHub 仓库                         | 本地路径环境变量                  | 已落地代码基线（Code Baseline）                                  | 最新调研/设计基线（Design Baseline）       | 对应版本 / Tag | 最后更新时间 |
| :----------- | :--------------------------------------- | :-------------------------------- | :--------------------------------------------------------------- | :----------------------------------------- | :------------- | :----------- |
| **OpenIDEA** | `https://github.com/l0ng-ai/openidea`    | `TANGWORKS_UPSTREAM_OPENIDEA_DIR` | `bd80396463d08bbf7af085372408fd17ee6be342`（纯上游 `7ff13704f`） | `5986bf0eca2827c7b3e803e5171677167c472906` | `0.1.59`       | `2026-12-11` |
| **Codeg**    | `https://github.com/spacering-net/codeg` | `TANGWORKS_UPSTREAM_CODEG_DIR`    | `db3c1e84fdd7df9233c7a2646239598d7f0a1805`                       | `db3c1e84fdd7df9233c7a2646239598d7f0a1805` | `v0.53.0+`     | `2026-12-11` |

---

## 增量同步操作规范

1. **定位上游仓库（禁止将本机绝对路径写入仓库文件）**：
   - 优先读取对应本机环境变量 `TANGWORKS_UPSTREAM_CODEG_DIR` / `TANGWORKS_UPSTREAM_OPENIDEA_DIR` 定位本地上游克隆目录；
   - 若对应环境变量未设置，则直接按上表 GitHub 仓库地址拉取或向用户确认本地路径。
2. **同步前**：
   - 先在本文件找到对应上游项目的 **Code Baseline**（若做方案调研则同时核对 **Design Baseline**）。
   - 拉取上游最新代码后，仅执行增量检查：
     ```powershell
     git -C $env:TANGWORKS_UPSTREAM_CODEG_DIR log --oneline <baseline_sha>..HEAD
     ```
3. **同步中**：
   - 仅分析与合入 `<baseline_sha>..HEAD` 区间内的改动；已记录在下方“刻意跳过/延后”列表中的改动除非明确要求，否则不重复评估。
4. **同步后**：
   - **代码已落地**：更新上表 `Code Baseline` 与 `Design Baseline`、对应版本/Tag 及日期，并在下方追加一条同步日志。
   - **仅完成调研落盘设计文档**：仅更新 `Design Baseline`，保持 `Code Baseline` 不变，待代码真正落地后再推进 `Code Baseline`。

---

## 同步历史记录

### OpenIDEA

- **2026-12-11（0.1.57 → 0.1.59 增量调研与精选高价值修复合入）**
  - **Design Baseline**：`5986bf0eca2827c7b3e803e5171677167c472906`（`package.json` 版本 `0.1.59`，自纯上游基线 `7ff13704f` 共 1041 个增量提交）
  - **Code Baseline**：保持 `bd80396463d08bbf7af085372408fd17ee6be342`（对应纯上游 `7ff13704f`），本次采用精选移植策略而非全量三路合并（全量三路合并涉及 557 处冲突，多为 TangWorks 已裁剪的 `.github/`、`mobile/`、`ios/`、`docs/` 及深度定制的 `ide-agent`/工作台）。
  - **本次已合入的高价值修复**：
    - `0f2b10b83`（`#9549`）：Windows 工具目录被占用时自动重试替换（8×250ms，`crates/ide-tools/src/lib.rs`）
    - `e8b4b530f`（`#9542`）：Windows `CF_HDROP` 剪贴板文件列表统一写入反斜杠路径（`crates/ide-clipboard/src/lib.rs`）
    - `0fff9ec0d`：编辑器富文本复制将换行显式编码为 `<br>`（`src/editor/core/cm/prefs.ts`）
    - `0a40d4a2b`（`#9532`）：`Send to Agent` 后在智能体输入框按 `Ctrl+Enter` 不再误拆代码编辑器行（`src/editor/core/actions.ts`、`src/editor/core/view/EditorArea.tsx`）
  - **刻意跳过 / 延后**：移动端（iOS/Android）、Xcode 模板、OpenIDEA 原生工作台多窗口标签切换、其余非核心语言/CI 改动。
- **2026-12-08（初始基线登记）**
  - **Code Baseline**：`bd80396463d08bbf7af085372408fd17ee6be342`（`2026-12-03`，`fix(maven): keep a model with JDK-activated modules current after a reload (#7854)`，`package.json` 版本 `0.1.57`）
  - **说明**：当前 TangWorks `v0.0.5` 分支已包含至该提交及冲突清理提交 `37cd5cc30`。后续同步 OpenIDEA 仅需从 `bd80396463d08bbf7af085372408fd17ee6be342` 之后拉取增量。

### Codeg

- **2026-12-11（v0.52.0 → v0.53.0+ 实用增量全量同步）**
  - **Code Baseline & Design Baseline**：`db3c1e84fdd7df9233c7a2646239598d7f0a1805`（Tag `v0.53.0` 及后续修复，覆盖 `40a0218bf`、`90c2a1e44`、`c73f5afd4`、`02e11b1d6`、`23c7353cf` 等）
  - **已落地同步项**：
    - **10 个内置智能体版本升级**（`crates/ide-agent/src/catalog.rs`）：Claude Code `0.117.0`、OpenCode `2.5.1`、CodeBuddy `2.190.0`、Kimi Code `2.10.0`（`node_required: 24.15.0`）、Grok `1.0.106`、Cursor `2026.12.04-3564be9`、Qoder `1.1.107`、Google Antigravity `1.5.28`、ZCode `0.109.1`、Command Code `1.96.0`。
    - **官方直链托管二进制分发**（`crates/ide-agent/src/binary_cache.rs`、`crates/ide-agent/src/registry.rs`、`crates/ide-agent/src/cli_update.rs`）：Google Antigravity `1.5.28`（6 平台官方直链 + SHA-256 校验）与 OpenCode `2.5.1`（6 平台官方直链）改为直接托管下载解压并流式回报百分比进度，不再依赖易 404 的外部安装脚本。
    - **Pi 运行时探测与一键安装/卸载**（`crates/ide-agent/src/preflight.rs`、`crates/ide-agent/src/cli_update.rs`、`src/features/agents/agentPanels.ts`）：预检新增 `Pi runtime` 项（自动探测 `pi` 可执行文件及 `>= 0.81.0` 版本），点击「安装」自动串联安装 `pi-acp` 与官方 `@earendil-works/pi-coding-agent` 运行时并注入运行期 PATH，卸载时同步清理；移除已废弃的 `PI_ACP_TRUST_WORKSPACE` 开关。
  - **刻意跳过 / 延后**：
    - `feat/extensions`（Codeg 第三方扩展运行时子系统，与 TangWorks 现有 WIT 插件体系定位重叠，暂不引入）；
    - `db8145d8e`（独立 Subscription Usage Limits 页面，待后续按需单独评估）。
- **2026-12-08（Agent SDK 深度调研，更新 Design Baseline）**
  - **Design Baseline**：`cf3001a79c5f8b216626194ecfb35911f4a89e04`（Tag `v0.52.0`，`feat(deepseek): adapt to deepseek-acp 0.14.0`）
  - **Code Baseline**：保持 `f00a427aa`（待按设计文档落地代码后再推进至 `cf3001a79c5f8b216626194ecfb35911f4a89e04`）
  - **产物**：[AGENT_SDK_PARITY_DESIGN.md](AGENT_SDK_PARITY_DESIGN.md)（完整覆盖 20 个内置智能体配置、四渠道分发与零报错自动安装架构、预检/诊断与 HostToolsPolicy）
- **2026-12-08（初始基线登记）**
  - **Code Baseline**：`f00a427aa`
  - **产物**：[CODEG_PARITY_PLAN.md](CODEG_PARITY_PLAN.md)（Sprint 1、Sprint 2 已完成，Sprint 3 进行中）
