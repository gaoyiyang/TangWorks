<p align="center">
  <img src="src-tauri/icons/source/tangworks-mark.svg" alt="锐唐阁 TangWorks" height="72">
</p>

<h1 align="center">锐唐阁 · TangWorks</h1>

<p align="center">
  基于 Rust 与 Tauri 2 构建的新一代语义感知多 Agent 协同研发工作台与轻量桌面 IDE
</p>

<p align="center">
  <b>简体中文</b> · <a href="README.en.md">English</a> · <a href="README.tr.md">Türkçe</a>
</p>

<p align="center">
  <a href="#核心特性">核心特性</a>
  &nbsp;·&nbsp;
  <a href="#支持的智能体">支持的智能体</a>
  &nbsp;·&nbsp;
  <a href="#快速开始">快速开始</a>
  &nbsp;·&nbsp;
  <a href="#项目结构">项目结构</a>
  &nbsp;·&nbsp;
  <a href="#开源许可">开源许可</a>
</p>

---

**锐唐阁（TangWorks）** 将专业桌面 IDE 的深层代码语义能力（LSP、AST、调试器、Git Worktree、终端、数据库与 HTTP 客户端）与多 Agent 协同工作台深度融合。借助 Rust 原生内核与极轻量的编辑器架构，实现秒级启动、低内存占用，同时让 20+ 主流 AI 编码智能体共享 IDE 的代码洞察与工程工具。

## 核心特性

### 1. 多 Agent 协同工作台

- **统一接入 20+ 智能体**：基于 ACP（Agent Client Protocol）与托管适配机制，支持内置目录与自定义 ACP 智能体，支持按需自动引导安装、版本预检、环境变量配置与拖拽排序。
- **多 Agent 异步委派与侧边追问**：支持 `@` 提及不同智能体或历史会话、后台并发委派（Delegation）、可复用空闲子代理、级联会话抽屉、内联权限/提问冒泡以及独立的侧边 Ask 会话。
- **跨项目会话管理与全文检索**：内置 SQLite WAL + FTS5 全文索引，支持实时会话与外部历史会话统一检索（`⌘K` / `Ctrl+K`）、联合空间（Linked Workspace）、置顶分区、标签管理、软删除与回收站、跨项目迁移、队列消息与快捷消息模板。
- **多标签与长会话优化**：支持单行/多行标签栏、定宽省略/完整名称切换、长历史分页加载、滚动位置恢复、逐轮变更文件审阅（Per-Turn Diff）以及 Markdown / HTML / PNG 会话导出。

### 2. 专业级轻量 IDE 能力

- **双模式无缝切换**：自由切换「工作台模式（多 Agent 指挥中心）」与「编辑器模式（传统全功能 IDE）」，并支持独立编辑器窗口。
- **60+ 语言与深度语义分析**：内置 CodeMirror 6 + Lezer 编辑器与多语言 LSP 集成，提供补全、跳转定义、查找引用、诊断、重构与全局搜索。
- **完整工程工具链**：集成 DAP 调试器、Git 与多 Worktree 分支切换、内置 xterm 终端、数据库客户端、HTTP 客户端以及基于 WebAssembly（WIT）沙盒的插件系统。
- **内置 MCP 工具生态**：通过 `tangtools` 与协作 MCP 服务，直接向智能体提供项目构建、实时诊断、运行配置、会话查询与多 Agent 协作能力。

### 3. 富内容渲染与桌面互动

- **多样化内容呈现**：原生渲染 Markdown、代码高亮、Mermaid、PlantUML、Graphviz（DOT）、Recharts 数据图表与 `json-render` 结构化卡片。
- **跨平台与多端形态**：支持 Windows、macOS、Linux 原生桌面客户端，并支持内置 Web 服务与远程开发模式。
- **会话感知桌面宠物**：可选独立透明置顶桌宠窗口，实时反映运行中、等待输入或异常会话状态，点击即可一键聚焦对应任务。

## 支持的智能体

锐唐阁默认内置 20 个主流编码智能体配置，并支持通过 ACP Registry 或自定义 JSON 扩展更多智能体：

| 智能体                 | 类型                   | 智能体               | 类型                   |
| :--------------------- | :--------------------- | :------------------- | :--------------------- |
| **Claude Code**        | ACP 适配器（托管 npm） | **Grok**             | 原生 ACP（托管 npm）   |
| **Codex CLI**          | ACP 适配器（托管 npm） | **Cursor**           | 原生 ACP（二进制）     |
| **Google Antigravity** | 原生 ACP（二进制）     | **DeepSeek Harness** | 原生 ACP（托管 npm）   |
| **Gemini CLI**         | 原生 ACP（托管 npm）   | **Qoder**            | 原生 ACP（托管 npm）   |
| **OpenCode**           | 原生 ACP（二进制）     | **Kiro CLI**         | 原生 ACP（系统 CLI）   |
| **OpenClaw**           | 原生 ACP（托管 npm）   | **ZCode**            | ACP 适配器（托管 npm） |
| **Cline**              | 原生 ACP（托管 npm）   | **TRAE CLI**         | 原生 ACP（系统 CLI）   |
| **Hermes Agent**       | 原生 ACP（托管 npm）   | **Command Code**     | 原生 ACP（托管 npm）   |
| **CodeBuddy**          | 原生 ACP（托管 npm）   | **MiniMax Code**     | 原生 ACP（系统 CLI）   |
| **Kimi Code**          | 原生 ACP（托管 npm）   | **Pi**               | 原生 ACP（托管 npm）   |

## 快速开始

### 环境要求

- **Node.js**：`22.22.2` 或更高版本（22.x）
- **pnpm**：与 `package.json` 匹配的版本
- **Rust**：最新稳定版工具链（Cargo + rustfmt + clippy）
- 平台对应的 Tauri 2 原生构建依赖（Windows 需 MSVC Build Tools 与 WebView2，macOS 需 Xcode Command Line Tools）

### 本地开发与构建

```bash
# 1. 安装前端依赖
pnpm install

# 2. 启动桌面开发模式（支持多 worktree 端口隔离与热更新）
pnpm tauri dev

# 3. 前端类型检查与构建
pnpm typecheck
pnpm build

# 4. 运行测试
pnpm test
cargo test --workspace
```

> 变更 Rust 侧 IPC 类型后，需执行 `pnpm gen:bindings` 重新生成 `src/bindings.ts`。

## 项目结构

```text
TangWorks/
├── crates/               # Rust 后端核心工作区（ide-core, ide-agent, ide-host, ide-mcp, ide-lsp, ide-dap, ide-vcs 等）
├── src-tauri/            # Tauri 2 桌面应用壳、命令胶水与安装包配置
├── src/                  # React 19 + TypeScript + Vite 前端工作台与编辑器界面
│   ├── features/tangworks/ # 锐唐阁工作台、侧边栏、会话详情、全文检索与导入面板
│   ├── features/agents/    # 智能体编排、富内容渲染、消息流、SDK 管理与导出
│   ├── features/desktop-pet/ # 独立透明桌面宠物与跨窗口状态同步
│   ├── editor/             # CodeMirror 6 编辑器内核与多语言支持
│   ├── platform/           # IPC、快捷键、国际化与全局状态
│   └── ui/                 # 设计系统基础组件与图标
├── languages/            # 多语言探测、注释与 LSP/DAP 定义（TOML）
├── plugins/              # WASM 插件示例与官方扩展
├── wit/                  # WebAssembly 插件接口定义（WIT）
└── docs/                 # 架构设计与规划文档
```

## 相关文档

- [锐唐阁系统架构与产品设计方案](docs/TANGWORKS_DESIGN.md)
- [Agent SDK 配置与自动安装设计文档](docs/AGENT_SDK_PARITY_DESIGN.md)
- [贡献者与开发规范](AGENTS.md)

## 上游致谢与开源合规

**锐唐阁（TangWorks）** 是一个独立维护的开源衍生项目，基于以下采用 **Apache-2.0** 协议的优秀开源项目进行深度修改、整合与二次开发：

- **[OpenIDEA](https://github.com/l0ng-ai/openidea)**（Apache-2.0）：提供了 Rust + Tauri 2 + CodeMirror 6 桌面 IDE 内核、多语言 LSP/DAP/构建/数据库/HTTP 引擎与插件底座；本项目在其基础上进行了大量独立修改与功能重构。
- **[Codeg](https://github.com/spacering-net/codeg)**（Apache-2.0）：为本项目的「多 Agent 协同工作台」、20+ 智能体 ACP 接入矩阵、异步委派、跨项目会话管理与富内容渲染提供了核心设计参考与能力对齐。

> **免责与商标声明**：本项目遵循 Apache License 2.0 第 4 条（再分发与显著修改声明）及第 6 条（商标声明）。锐唐阁（TangWorks）为独立开源项目，与 OpenIDEA、Codeg、JetBrains s.r.o. 及各第三方 AI 模型/智能体厂商均无隶属、合作或官方背书关系；文中提及的商标与产品名称均归各自权利人所有。

## 开源许可

本项目采用 [Apache-2.0](LICENSE) 开源协议。上游版权与归属声明详见 [`NOTICE`](NOTICE)，内置第三方组件许可详见 [`THIRD_PARTY_LICENSES.md`](THIRD_PARTY_LICENSES.md)。
