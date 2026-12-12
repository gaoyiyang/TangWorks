/**
 * TangWorker's own state: settings, credentials and sessions under `TANGWORKER_HOME`.
 *
 * Nothing here reads `~/.pi`, `pi-acp`'s directories or `<config>/cli/pi-runtime`: TangWorker
 * is a separate engine with its own home, so an installed Pi CLI never leaks into it and
 * TangWorker never writes into Pi's directories.
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve, sep } from "node:path";
import type { AuthContext, Credential, CredentialInfo, CredentialStore } from "@earendil-works/pi-ai";
import type { ThinkingLevel } from "@earendil-works/pi-agent-core";

export const HOME_ENV = "TANGWORKER_HOME";
export const SETTINGS_FILE = "settings.json";
export const AUTH_FILE = "auth.json";
export const SESSIONS_DIR = "sessions";

export const THINKING_LEVELS: readonly ThinkingLevel[] = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

export interface ProviderSettings {
  /** Overrides the provider's endpoint (OpenAI-compatible gateways, private deployments). */
  baseUrl?: string;
  /** Stored in `auth.json`; kept here only for a one-way import. */
  apiKey?: string;
  /** Extra model ids the gateway serves, beyond the provider's own catalog. */
  models?: string[];
}

export interface TangWorkerSettings {
  defaultProvider?: string;
  defaultModel?: string;
  defaultThinkingLevel?: ThinkingLevel;
  providers?: Record<string, ProviderSettings>;
  /** Extra environment values for provider auth resolution; never the ambient shell. */
  env?: Record<string, string>;
  [key: string]: unknown;
}

export function isThinkingLevel(value: unknown): value is ThinkingLevel {
  return typeof value === "string" && (THINKING_LEVELS as readonly string[]).includes(value);
}

/** The TangWorker home: `TANGWORKER_HOME`, else `<home>/.tangworker` (the host always injects it). */
export function resolveHome(env: NodeJS.ProcessEnv = process.env): string {
  const configured = env[HOME_ENV]?.trim();
  return resolve(configured && configured.length > 0 ? configured : join(homedir(), ".tangworker"));
}

/** True when `path` lies inside a Pi directory; TangWorker refuses such a home. */
export function isInsidePi(path: string, env: NodeJS.ProcessEnv = process.env): boolean {
  const candidates = [join(homedir(), ".pi"), env.PI_CODING_AGENT_DIR, env.PI_HOME].filter(
    (value): value is string => typeof value === "string" && value.length > 0,
  );
  const target = resolve(path);
  return candidates.some((candidate) => {
    const root = resolve(candidate);
    return target === root || target.startsWith(root + sep);
  });
}

function readJson(path: string): Record<string, unknown> | undefined {
  try {
    const text = readFileSync(path, "utf8");
    const parsed: unknown = JSON.parse(text);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

function writeJson(path: string, value: unknown): void {
  const dir = path.slice(0, path.lastIndexOf(sep));
  if (dir) mkdirSync(dir, { recursive: true });
  const temporary = `${path}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, "utf8");
  renameSync(temporary, path);
}

/** Settings, credentials and session files of one TangWorker home. */
export class ConfigStore {
  readonly home: string;

  constructor(home: string) {
    if (isInsidePi(home)) {
      throw new Error(`${HOME_ENV} must not point inside a Pi directory: ${home}`);
    }
    this.home = resolve(home);
    mkdirSync(this.home, { recursive: true });
  }

  get settingsPath(): string {
    return join(this.home, SETTINGS_FILE);
  }

  get authPath(): string {
    return join(this.home, AUTH_FILE);
  }

  get sessionsDir(): string {
    return join(this.home, SESSIONS_DIR);
  }

  readSettings(): TangWorkerSettings {
    return (readJson(this.settingsPath) ?? {}) as TangWorkerSettings;
  }

  writeSettings(settings: TangWorkerSettings): void {
    writeJson(this.settingsPath, settings);
  }

  readAuth(): Record<string, Credential> {
    return (readJson(this.authPath) ?? {}) as Record<string, Credential>;
  }

  writeAuth(credentials: Record<string, Credential>): void {
    writeJson(this.authPath, credentials);
  }

  hasCredentials(): boolean {
    return Object.keys(this.readAuth()).length > 0;
  }

  /** The effective settings: the file, then the `TANGWORKER_*` environment overrides. */
  effectiveSettings(env: NodeJS.ProcessEnv = process.env): TangWorkerSettings {
    const settings = this.readSettings();
    const provider = env.TANGWORKER_PROVIDER?.trim();
    const model = env.TANGWORKER_MODEL?.trim();
    const baseUrl = env.TANGWORKER_BASE_URL?.trim();
    const apiKey = env.TANGWORKER_API_KEY?.trim();
    const thinking = env.TANGWORKER_THINKING_LEVEL?.trim();
    const next: TangWorkerSettings = { ...settings };
    if (provider) next.defaultProvider = provider;
    if (model) next.defaultModel = model;
    if (isThinkingLevel(thinking)) next.defaultThinkingLevel = thinking;
    if (baseUrl || apiKey) {
      const id = provider || next.defaultProvider || "openai";
      next.providers = { ...(next.providers ?? {}), [id]: { ...(next.providers?.[id] ?? {}), baseUrl, apiKey } };
    }
    return next;
  }

  /** Moves `providers.<id>.apiKey` values written by hand into `auth.json`, once. */
  importInlineKeys(): void {
    const settings = this.readSettings();
    const providers = settings.providers ?? {};
    const inline = Object.entries(providers).filter(([, value]) => typeof value?.apiKey === "string" && value.apiKey);
    if (inline.length === 0) return;
    const credentials = this.readAuth();
    for (const [id, value] of inline) {
      if (!credentials[id]) credentials[id] = { type: "api_key", key: value.apiKey };
    }
    this.writeAuth(credentials);
    const next: Record<string, ProviderSettings> = {};
    for (const [id, value] of Object.entries(providers)) {
      const { apiKey: _dropped, ...rest } = value;
      next[id] = rest;
    }
    this.writeSettings({ ...settings, providers: next });
  }

  credentialStore(): CredentialStore {
    const read = (): Record<string, Credential> => this.readAuth();
    const write = (next: Record<string, Credential>): void => this.writeAuth(next);
    return {
      read: async (providerId: string): Promise<Credential | undefined> => read()[providerId],
      list: async (): Promise<readonly CredentialInfo[]> =>
        Object.entries(read()).map(([providerId, credential]) => ({ providerId, type: credential.type })),
      modify: async (
        providerId: string,
        fn: (current: Credential | undefined) => Promise<Credential | undefined>,
      ): Promise<Credential | undefined> => {
        const all = read();
        const next = await fn(all[providerId]);
        if (next === undefined) return all[providerId];
        all[providerId] = next;
        write(all);
        return next;
      },
      delete: async (providerId: string): Promise<void> => {
        const all = read();
        if (!(providerId in all)) return;
        delete all[providerId];
        write(all);
      },
    };
  }

  /** Auth resolution reads TangWorker's own environment only; other agents' files stay invisible. */
  authContext(env: NodeJS.ProcessEnv = process.env): AuthContext {
    const extra = this.readSettings().env ?? {};
    return {
      env: async (name: string): Promise<string | undefined> => extra[name] ?? env[name],
      fileExists: async (): Promise<boolean> => false,
    };
  }
}

/** `<provider>/<model>` as the host stores it. */
export function modelValue(provider: string, id: string): string {
  return `${provider}/${id}`;
}

export function splitModelValue(value: string | undefined): { provider: string; id: string } | undefined {
  if (!value) return undefined;
  const index = value.indexOf("/");
  if (index <= 0 || index === value.length - 1) return undefined;
  return { provider: value.slice(0, index), id: value.slice(index + 1) };
}

export function settingsExist(home: string): boolean {
  return existsSync(join(home, SETTINGS_FILE));
}
