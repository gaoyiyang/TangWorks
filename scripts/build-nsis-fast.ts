/**
 * 本地快速打包 Windows NSIS 内测安装包：
 * 通过环境变量临时关闭 ThinLTO、开启 Release 增量编译并将优化级别调为 2（不改动 Cargo.toml 正式发版配置），
 * 显著缩短增量重打包耗时（首次关闭 LTO 会重编一次依赖，后续改动仅需数分钟）。
 */
import { spawnSync } from "node:child_process";

const env: NodeJS.ProcessEnv = {
  ...process.env,
  CARGO_PROFILE_RELEASE_LTO: "false",
  CARGO_PROFILE_RELEASE_CODEGEN_UNITS: "16",
  CARGO_PROFILE_RELEASE_OPT_LEVEL: "2",
  CARGO_PROFILE_RELEASE_INCREMENTAL: "true",
};

const result = spawnSync(
  process.platform === "win32" ? "pnpm.cmd" : "pnpm",
  ["exec", "tauri", "build", "--bundles", "nsis", ...process.argv.slice(2)],
  {
    stdio: "inherit",
    env,
    shell: process.platform === "win32",
  },
);

process.exit(result.status ?? 1);
