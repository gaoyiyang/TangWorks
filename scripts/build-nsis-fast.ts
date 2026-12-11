/**
 * Windows NSIS 安装包构建与规范命名脚本：
 * - 版本号优先取自当前 Git 分支名（如 `v0.0.6` / `0.0.6` -> `0.0.6`），否则回退至 `src-tauri/tauri.conf.json`。
 * - 默认内测模式（`pnpm build:nsis:fast`）：关闭 ThinLTO、开启 Release 增量编译、`opt-level=2`，
 *   产物命名为 `target/release/bundle/nsis/TangWorks_<version>_<yyyyMMddHHmm>_test_setup.exe`。
 * - 正式发版模式（`pnpm build:nsis:release`，传入 `--release`）：保留 `Cargo.toml` 完整 ThinLTO + `opt-level=3`，
 *   产物命名为 `target/release/bundle/nsis/TangWorks_<version>_release_setup.exe`。
 */
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const rawArgs = process.argv.slice(2);
const isRelease = rawArgs.includes("--release");
const passThroughArgs = rawArgs.filter((a) => a !== "--release");

function resolveVersionFromBranch(): string {
  try {
    const branch = execFileSync("git", ["rev-parse", "--abbrev-ref", "HEAD"], { encoding: "utf8" }).trim();
    const match = branch.match(/^v?(\d+\.\d+\.\d+(?:[-+][\w.-]+)?)$/);
    if (match?.[1]) return match[1];
  } catch {
    // 忽略 git 读取失败，回退至 tauri.conf.json
  }
  const confPath = path.resolve("src-tauri/tauri.conf.json");
  const conf = JSON.parse(fs.readFileSync(confPath, "utf8")) as { version?: string };
  return conf.version || "0.0.0";
}

function formatTimestamp(d: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return String(d.getFullYear()) + pad(d.getMonth() + 1) + pad(d.getDate()) + pad(d.getHours()) + pad(d.getMinutes());
}

const version = resolveVersionFromBranch();
const env: NodeJS.ProcessEnv = isRelease
  ? { ...process.env }
  : {
      ...process.env,
      CARGO_PROFILE_RELEASE_LTO: "false",
      CARGO_PROFILE_RELEASE_CODEGEN_UNITS: "16",
      CARGO_PROFILE_RELEASE_OPT_LEVEL: "2",
      CARGO_PROFILE_RELEASE_INCREMENTAL: "true",
    };

// 通过临时 JSON 配置文件传入版本号（避免 Windows cmd.exe 剥离内联 JSON 引号），让安装包内嵌版本也跟随分支
const tempConfigPath = path.join(os.tmpdir(), `tangworks-nsis-version-${process.pid}.json`);
fs.writeFileSync(tempConfigPath, JSON.stringify({ version }), "utf8");
let result: ReturnType<typeof spawnSync>;
try {
  result = spawnSync(
    process.platform === "win32" ? "pnpm.cmd" : "pnpm",
    ["exec", "tauri", "build", "--bundles", "nsis", "--config", tempConfigPath, ...passThroughArgs],
    {
      stdio: "inherit",
      env,
      shell: process.platform === "win32",
    },
  );
} finally {
  fs.rmSync(tempConfigPath, { force: true });
}

if ((result.status ?? 1) !== 0) {
  process.exit(result.status ?? 1);
}

const nsisDir = path.resolve("target/release/bundle/nsis");
const setups = fs
  .readdirSync(nsisDir)
  .filter((name) => name.endsWith("-setup.exe"))
  .map((name) => {
    const full = path.join(nsisDir, name);
    return { full, mtimeMs: fs.statSync(full).mtimeMs };
  })
  .sort((a, b) => b.mtimeMs - a.mtimeMs);

if (setups.length === 0) {
  console.error(`[build-nsis] No *-setup.exe found in ${nsisDir}`);
  process.exit(1);
}

const sourceExe = setups[0]!.full;
const targetName = isRelease
  ? `TangWorks_${version}_release_setup.exe`
  : `TangWorks_${version}_${formatTimestamp(new Date())}_test_setup.exe`;
const targetExe = path.join(nsisDir, targetName);
// 直接重命名替代复制，避免残留一份多余的 Tauri 原始 `*_x64-setup.exe` 重复文件
fs.renameSync(sourceExe, targetExe);
const sizeMb = (fs.statSync(targetExe).size / (1024 * 1024)).toFixed(2);
console.log(`\n[build-nsis] Output: ${targetExe} (${sizeMb} MiB)`);
