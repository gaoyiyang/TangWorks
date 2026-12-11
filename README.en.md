<p align="center">
  <img src="src-tauri/icons/source/tangworks-mark.svg" alt="TangWorks" height="72">
</p>

<h1 align="center">TangWorks · 锐唐阁</h1>

<p align="center">
  A semantic-aware multi-agent collaborative engineering workbench and lightweight desktop IDE built with Rust and Tauri 2
</p>

<p align="center">
  <a href="README.md">简体中文</a> · <b>English</b> · <a href="README.tr.md">Türkçe</a>
</p>

<p align="center">
  <a href="#key-features">Key Features</a>
  &nbsp;·&nbsp;
  <a href="#supported-agents">Supported Agents</a>
  &nbsp;·&nbsp;
  <a href="#getting-started">Getting Started</a>
  &nbsp;·&nbsp;
  <a href="#project-layout">Project Layout</a>
  &nbsp;·&nbsp;
  <a href="#license">License</a>
</p>

---

**TangWorks** fuses deep desktop IDE code intelligence (LSP, AST, debugger, Git worktrees, terminal, database, and HTTP client) with a multi-agent collaborative workbench. Powered by a native Rust core and a lightweight editor architecture, it starts in seconds with a small memory footprint while letting 20+ mainstream AI coding agents share your IDE's semantic insights and engineering tools.

## Key Features

### 1. Multi-Agent Collaborative Workbench

- **20+ Agents Out of the Box**: Built on ACP (Agent Client Protocol) and managed adapters, supporting built-in and custom ACP agents with on-demand auto-installation, version checks, environment configuration, and drag-and-drop ordering.
- **Async Multi-Agent Delegation & Side Ask**: `@`-mention agents or historical sessions, run concurrent background delegations, reuse idle subagents, inspect cascading session drawers, surface inline permission/question prompts, and open side Ask sessions.
- **Cross-Project Session Hub & Full-Text Search**: Powered by SQLite WAL + FTS5 full-text search across live and external sessions (`⌘K` / `Ctrl+K`), Linked Workspaces, a dedicated Pinned section, color tags, soft-delete trash, cross-project migration, queued prompts, and quick templates.
- **Multi-Tab & Long-Session Ergonomics**: Single-row / multi-row tab strip, fixed-width ellipsis / full-name toggle, paginated history loading, scroll position restoration, per-turn changed-file diffs, and Markdown / HTML / PNG session export.

### 2. Lightweight Desktop IDE Core

- **Dual-Mode Switching**: Seamlessly toggle between **Workbench Mode** (multi-agent command center) and **Editor Mode** (full-featured IDE), plus standalone editor windows.
- **60+ Languages & Deep Code Intelligence**: CodeMirror 6 + Lezer editor with multi-language LSP support for completion, go to definition, find usages, diagnostics, refactoring, and global search.
- **Complete Engineering Toolchain**: Integrated DAP debugger, Git & multi-worktree branch switching, built-in xterm terminal, database client, HTTP client, and a WebAssembly (WIT) sandboxed plugin system.
- **Built-in MCP Ecosystem**: Exposes project build, live diagnostics, run configurations, session lookup, and multi-agent collaboration directly to agents via `tangtools` and collaboration MCP servers.

### 3. Rich Content Rendering & Desktop Companion

- **Rich Visual Output**: Native rendering for Markdown, syntax highlighting, Mermaid, PlantUML, Graphviz (DOT), Recharts data visualizations, and `json-render` structured cards.
- **Cross-Platform & Remote Ready**: Native desktop builds for Windows, macOS, and Linux, plus an embedded web server and remote development mode.
- **Session-Aware Desktop Pet**: Optional transparent always-on-top desktop pet window reflecting running, waiting-for-input, or unread failed sessions—click to jump straight to the session.

## Supported Agents

TangWorks ships with 20 mainstream coding agent presets and supports extending via the ACP Registry or custom JSON:

| Agent                  | Integration               | Agent                | Integration               |
| :--------------------- | :------------------------ | :------------------- | :------------------------ |
| **Claude Code**        | ACP Adapter (managed npm) | **Grok**             | Native ACP (managed npm)  |
| **Codex CLI**          | ACP Adapter (managed npm) | **Cursor**           | Native ACP (binary)       |
| **Google Antigravity** | Native ACP (binary)       | **DeepSeek Harness** | Native ACP (managed npm)  |
| **Gemini CLI**         | Native ACP (managed npm)  | **Qoder**            | Native ACP (managed npm)  |
| **OpenCode**           | Native ACP (binary)       | **Kiro CLI**         | Native ACP (system CLI)   |
| **OpenClaw**           | Native ACP (managed npm)  | **ZCode**            | ACP Adapter (managed npm) |
| **Cline**              | Native ACP (managed npm)  | **TRAE CLI**         | Native ACP (system CLI)   |
| **Hermes Agent**       | Native ACP (managed npm)  | **Command Code**     | Native ACP (managed npm)  |
| **CodeBuddy**          | Native ACP (managed npm)  | **MiniMax Code**     | Native ACP (system CLI)   |
| **Kimi Code**          | Native ACP (managed npm)  | **Pi**               | Native ACP (managed npm)  |

## Getting Started

### Prerequisites

- **Node.js**: `22.22.2` or later on the 22.x line
- **pnpm**: matching `package.json`
- **Rust**: latest stable toolchain (`cargo`, `rustfmt`, `clippy`)
- Platform-native Tauri 2 build tools (MSVC Build Tools & WebView2 on Windows; Xcode Command Line Tools on macOS)

### Local Development & Build

```bash
# 1. Install frontend dependencies
pnpm install

# 2. Launch desktop dev mode (with worktree port isolation and HMR)
pnpm tauri dev

# 3. Typecheck and bundle frontend
pnpm typecheck
pnpm build

# 4. Run tests
pnpm test
cargo test --workspace
```

> After modifying Rust IPC types, run `pnpm gen:bindings` to regenerate `src/bindings.ts`.

## Project Layout

```text
TangWorks/
├── crates/               # Rust backend workspace (ide-core, ide-agent, ide-host, ide-mcp, ide-lsp, ide-dap, ide-vcs, ...)
├── src-tauri/            # Tauri 2 desktop shell, command glue, and installer config
├── src/                  # React 19 + TypeScript + Vite workbench and editor UI
│   ├── features/tangworks/ # Workbench view, sidebar, session details, FTS search, and import panel
│   ├── features/agents/    # Agent orchestration, rich content, transcript stream, SDK manager, and export
│   ├── features/desktop-pet/ # Standalone transparent desktop pet and cross-window state sync
│   ├── editor/             # CodeMirror 6 editor core and multi-language support
│   ├── platform/           # IPC, keymaps, i18n, and global stores
│   └── ui/                 # Design-system primitives and icons
├── languages/            # Language detection, comments, and LSP/DAP definitions (TOML)
├── plugins/              # Sample and bundled WASM plugins
├── wit/                  # WebAssembly plugin interface definitions (WIT)
└── docs/                 # Architecture and design documents
```

## Documentation

- [TangWorks Architecture & Product Design](docs/TANGWORKS_DESIGN.md)
- [Agent SDK Configuration & Auto-Install Design](docs/AGENT_SDK_PARITY_DESIGN.md)
- [Contributor Guide](AGENTS.md)

## Upstream Attribution & Open-Source Compliance

**TangWorks** is an independently maintained open-source derivative project built upon and extensively modified from the following **Apache-2.0** open-source projects:

- **[OpenIDEA](https://github.com/l0ng-ai/openidea)** (Apache-2.0): Provided the Rust + Tauri 2 + CodeMirror 6 desktop IDE core, multi-language LSP/DAP/build/database/HTTP engines, and plugin foundation, upon which TangWorks has made extensive independent modifications and architectural refactoring.
- **[Codeg](https://github.com/spacering-net/codeg)** (Apache-2.0): Provided key design references and capability parity for the multi-agent collaborative workbench, 20+ agent ACP matrix, async delegation, cross-project session management, and rich content rendering.

> **Disclaimer & Trademarks**: This project complies with Sections 4 and 6 of the Apache License 2.0. TangWorks is an independent open-source project and is not affiliated with, sponsored by, or endorsed by OpenIDEA, Codeg, JetBrains s.r.o., or any third-party AI model/agent vendor. All trademarks and product names belong to their respective owners.

## License

Licensed under the [Apache-2.0](LICENSE) License. See [`NOTICE`](NOTICE) for upstream copyright notices and [`THIRD_PARTY_LICENSES.md`](THIRD_PARTY_LICENSES.md) for bundled third-party licenses.
