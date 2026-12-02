import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { endpointConflictError, type EndpointConflict } from "./endpoint.js";
import { ZendeskConfigError } from "./errors.js";
import {
  bunSecretStore,
  CREDENTIAL_KEYS,
  ENDPOINT_KEYS,
  readKeychainValues,
  type KeychainStatus,
  type SecretStore,
} from "./secrets.js";
import type { ZendeskConfig } from "./types.js";

export type Env = Record<string, string | undefined>;

export const DEFAULT_BASE_URL = "https://example.zendesk.com";

/** Working-folder dotenv files, highest priority first. Parent folders are never read. */
export const LOCAL_DOTENV_FILES = [".env.local", ".env"] as const;

/** The only keys read from dotenv files; anything else in them is ignored. */
const DOTENV_KEYS = new Set([
  "ZENDESK_API_KEY",
  "ZENDESK_BASE_URL",
  "ZENDESK_KEYCHAIN",
  "ZENDESK_DOTENV_PATH",
]);

export interface KeychainState {
  status: KeychainStatus;
  error?: string;
}

export interface ResolvedConfig extends ZendeskConfig {
  /** Where each setting came from, keyed by env-var name. */
  sources: Record<string, string>;
  /** Where each credential came from: env, envfile:<path>, keychain, override, or missing. */
  credentialSources: Record<string, string>;
  /** Whether the OS keychain was consulted. */
  keychain: KeychainState;
  /** Dotenv files that were read, highest priority first. */
  envFiles: string[];
  cwd: string;
  /**
   * Set when a working-folder dotenv file chose the endpoint for a credential
   * it did not supply. ZendeskClient refuses to start with such a config, and
   * assertRequestConfig() throws for it.
   */
  endpointConflict?: EndpointConflict;
}

export interface ResolveConfigOptions extends Partial<ZendeskConfig> {
  /** The working folder whose `.env.local` / `.env` are read; defaults to process.cwd(). */
  cwd?: string;
  /** Process environment; defaults to process.env. */
  env?: Env;
  /** Values already read from the OS keychain (credentials and base URL); see loadConfig(). */
  keychainValues?: Record<string, string>;
  /** Keychain lookup status to report; defaults to disabled. */
  keychain?: KeychainState;
}

export interface LoadConfigOptions
  extends Omit<ResolveConfigOptions, "keychainValues" | "keychain"> {
  /** Store to read keys from. Defaults to the OS keychain; pass null to skip it. */
  secretStore?: SecretStore | null;
}

interface EnvFileData {
  /** Files read, highest priority first. */
  files: string[];
  /** Merged values: the first file that sets a key wins. */
  values: Env;
  sources: Record<string, string>;
  /** Each file's own values, for attributing Bun-autoloaded process env. */
  perFile: Map<string, Env>;
  /** Working-folder files: they may only redirect credentials they supply. */
  local: Set<string>;
}

function parseEnvValue(line: string): [string, string] | null {
  const trimmed = line.trim();
  if (trimmed.length === 0 || trimmed.startsWith("#")) return null;

  const separatorIndex = trimmed.indexOf("=");
  if (separatorIndex <= 0) return null;

  const key = trimmed.slice(0, separatorIndex).trim();
  let value = trimmed.slice(separatorIndex + 1).trim();

  if (
    (value.startsWith('"') && value.endsWith('"')) ||
    (value.startsWith("'") && value.endsWith("'"))
  ) {
    value = value.slice(1, -1);
  }

  return [key, value];
}

/** This toolkit's own keys from a dotenv file. Nothing is copied into process.env. */
function parseEnvFile(filePath: string): Env {
  let text: string;
  try {
    text = readFileSync(filePath, "utf8");
  } catch {
    return {};
  }
  const values: Env = {};
  for (const line of text.split(/\r?\n/)) {
    const parsed = parseEnvValue(line);
    if (!parsed || !DOTENV_KEYS.has(parsed[0])) continue;
    if (values[parsed[0]] === undefined) values[parsed[0]] = parsed[1];
  }
  return values;
}

/**
 * Read `ZENDESK_DOTENV_PATH` (only when exported) and the working folder's
 * `.env.local` and `.env`. Parent folders are not searched.
 *
 * Under `bun run`, Bun copies the working folder's dotenv files into
 * process.env before this code runs, so an env value equal to one in a
 * working-folder file is treated as coming from that file, not as exported.
 */
function readEnvFiles(cwd: string, env: Env): EnvFileData {
  const perFile = new Map<string, Env>();
  const localFiles: string[] = [];
  for (const name of LOCAL_DOTENV_FILES) {
    const file = join(cwd, name);
    if (!existsSync(file)) continue;
    localFiles.push(file);
    perFile.set(file, parseEnvFile(file));
  }

  const candidates: string[] = [];
  const exported = env.ZENDESK_DOTENV_PATH?.trim();
  const autoloaded =
    exported !== undefined &&
    localFiles.some((file) => perFile.get(file)?.ZENDESK_DOTENV_PATH?.trim() === exported);
  let explicit: string | undefined;
  if (exported && !autoloaded) {
    explicit = resolve(cwd, exported);
    if (existsSync(explicit)) {
      candidates.push(explicit);
      if (!perFile.has(explicit)) perFile.set(explicit, parseEnvFile(explicit));
    }
  }
  candidates.push(...localFiles.filter((file) => file !== explicit));

  const values: Env = {};
  const sources: Record<string, string> = {};
  for (const file of candidates) {
    for (const [key, value] of Object.entries(perFile.get(file) ?? {})) {
      // A dotenv file never points at another dotenv file.
      if (key === "ZENDESK_DOTENV_PATH") continue;
      if (value === undefined || value === "" || values[key] !== undefined) continue;
      values[key] = value;
      sources[key] = file;
    }
  }
  return {
    files: candidates,
    values,
    sources,
    perFile,
    local: new Set(localFiles.filter((file) => file !== explicit)),
  };
}

function present(value: string | undefined): value is string {
  return value !== undefined && value.trim() !== "";
}

/**
 * A working-folder dotenv file may choose the endpoint only for credentials
 * it supplies itself. Returns the first violation, if any.
 */
function findEndpointConflict(
  envFile: EnvFileData,
  sources: Record<string, string>,
  credentialSources: Record<string, string>,
  values: Record<string, string>
): EndpointConflict | undefined {
  for (const setting of ENDPOINT_KEYS) {
    const source = sources[setting];
    if (!source?.startsWith("envfile:")) continue;
    const file = source.slice("envfile:".length);
    if (!envFile.local.has(file)) continue;
    for (const credential of CREDENTIAL_KEYS) {
      const credentialSource = credentialSources[credential];
      if (!credentialSource || credentialSource === "missing" || credentialSource === source) {
        continue;
      }
      return { setting, file, value: values[setting] ?? "", credential, credentialSource };
    }
  }
  return undefined;
}

/**
 * Resolve configuration synchronously from overrides, the process
 * environment, and dotenv files. Pass `keychainValues` to slot keychain
 * values in below the dotenv files; loadConfig() does that for you.
 *
 * Precedence: override > process env > exported ZENDESK_DOTENV_PATH file >
 * ./.env.local, ./.env > OS keychain (API key and base URL) > default.
 *
 * Never throws for an endpoint conflict; it is reported in
 * `endpointConflict` so `config show` can explain it.
 */
export function resolveConfig(options: ResolveConfigOptions = {}): ResolvedConfig {
  const cwd = resolve(options.cwd ?? process.cwd());
  const env = options.env ?? process.env;
  const envFile = readEnvFiles(cwd, env);
  const keychainValues = options.keychainValues ?? {};

  const sources: Record<string, string> = {};
  const credentialSources: Record<string, string> = {};
  const values: Record<string, string> = {};

  /** Bun's autoload copies working-folder dotenv values into process.env. */
  const autoloadedFrom = (name: string, value: string): string | undefined => {
    for (const file of envFile.local) {
      if (envFile.perFile.get(file)?.[name] === value) return file;
    }
    if (envFile.values[name] === value) return envFile.sources[name];
    return undefined;
  };

  const pick = (
    name: string,
    override: string | undefined,
    keychainValue: string | undefined
  ): string | undefined => {
    const envValue = env[name];
    const envFrom = present(envValue) ? autoloadedFrom(name, envValue) : undefined;
    const candidates: Array<{ value: string | undefined; source: string }> = [
      { value: override, source: "override" },
      { value: envValue, source: envFrom ? `envfile:${envFrom}` : "env" },
      { value: envFile.values[name], source: `envfile:${envFile.sources[name] ?? "unknown"}` },
      { value: keychainValue, source: "keychain" },
    ];
    for (const candidate of candidates) {
      if (present(candidate.value)) {
        sources[name] = candidate.source;
        values[name] = candidate.value.trim();
        return values[name];
      }
    }
    return undefined;
  };

  const apiKey = pick("ZENDESK_API_KEY", options.apiKey, keychainValues.ZENDESK_API_KEY);
  credentialSources.ZENDESK_API_KEY = sources.ZENDESK_API_KEY ?? "missing";
  sources.ZENDESK_API_KEY = credentialSources.ZENDESK_API_KEY;

  let baseUrl = pick("ZENDESK_BASE_URL", options.baseUrl, keychainValues.ZENDESK_BASE_URL);
  if (baseUrl === undefined) {
    sources.ZENDESK_BASE_URL = "default";
    baseUrl = DEFAULT_BASE_URL;
  }

  const endpointConflict = findEndpointConflict(envFile, sources, credentialSources, values);

  return {
    apiKey: apiKey ?? "",
    baseUrl,
    sources,
    credentialSources,
    keychain: options.keychain ?? { status: "disabled" },
    envFiles: envFile.files,
    cwd,
    ...(endpointConflict ? { endpointConflict } : {}),
  };
}

/** True when ZENDESK_KEYCHAIN (process env or a dotenv file) turns the lookup off. */
function keychainDisabledBySwitch(env: Env, envFile: EnvFileData): boolean {
  const raw = env.ZENDESK_KEYCHAIN ?? envFile.values.ZENDESK_KEYCHAIN ?? "";
  return ["0", "false", "no", "off"].includes(raw.trim().toLowerCase());
}

/**
 * resolveConfig() plus the OS keychain. Only values (API key, base URL) that
 * overrides, the process environment, and dotenv files did not supply are
 * looked up, so a fully explicit config never triggers a keychain prompt.
 * Set ZENDESK_KEYCHAIN=0 (in the environment or a dotenv file) to skip the
 * lookup entirely.
 */
export async function loadConfig(options: LoadConfigOptions = {}): Promise<ResolvedConfig> {
  const { secretStore, ...resolveOptions } = options;
  const cwd = resolve(resolveOptions.cwd ?? process.cwd());
  const env = resolveOptions.env ?? process.env;
  const envFile = readEnvFiles(cwd, env);

  if (secretStore === null || keychainDisabledBySwitch(env, envFile)) {
    return resolveConfig({ ...resolveOptions, keychain: { status: "disabled" } });
  }

  const overrides: Record<string, string | undefined> = {
    ZENDESK_API_KEY: resolveOptions.apiKey,
    ZENDESK_BASE_URL: resolveOptions.baseUrl,
  };
  const missing = [...CREDENTIAL_KEYS, ...ENDPOINT_KEYS].filter(
    (name) => !present(overrides[name]) && !present(env[name]) && !present(envFile.values[name])
  );
  if (missing.length === 0) {
    return resolveConfig({ ...resolveOptions, keychain: { status: "ok" } });
  }

  const result = await readKeychainValues(secretStore ?? bunSecretStore(), missing);
  return resolveConfig({
    ...resolveOptions,
    keychainValues: result.values,
    keychain: result.error
      ? { status: result.status, error: result.error }
      : { status: result.status },
  });
}

/**
 * Throw a ZendeskConfigError (CLI exit 3) unless the config is safe to send
 * requests with: no endpoint conflict, and an API key is present.
 */
export function assertRequestConfig(config: ResolvedConfig): void {
  if (config.endpointConflict) throw endpointConflictError(config.endpointConflict);
  if (!present(config.apiKey)) {
    throw new ZendeskConfigError("No Zendesk API key found", {
      hint:
        "Store it in the OS keychain: zendesk auth set zendesk --base-url https://<subdomain>.zendesk.com. " +
        "Or put ZENDESK_API_KEY and ZENDESK_BASE_URL in ./.env in the folder you run from, or export them.",
    });
  }
}

/** loadConfig() followed by assertRequestConfig(). */
export async function loadRequestConfig(options: LoadConfigOptions = {}): Promise<ResolvedConfig> {
  const config = await loadConfig(options);
  assertRequestConfig(config);
  return config;
}

export interface RedactedConfig {
  schema_version: "1";
  cwd: string;
  env_files: string[];
  values: { baseUrl: string };
  sources: Record<string, string>;
  credentials: Record<string, "set" | "missing">;
  credential_sources: Record<string, string>;
  keychain: KeychainState;
  endpoint_conflict?: EndpointConflict & { error: string; hint?: string };
}

/** The resolved config with secrets reduced to set/missing, for `config show`. */
export function redactedConfig(config: ResolvedConfig): RedactedConfig {
  return {
    schema_version: "1",
    cwd: config.cwd,
    env_files: config.envFiles,
    values: { baseUrl: config.baseUrl },
    sources: config.sources,
    credentials: Object.fromEntries(
      CREDENTIAL_KEYS.map((key) => [key, config.credentialSources[key] === "missing" ? "missing" : "set"])
    ),
    credential_sources: config.credentialSources,
    keychain: config.keychain,
    ...(config.endpointConflict
      ? {
          endpoint_conflict: {
            ...config.endpointConflict,
            error: endpointConflictError(config.endpointConflict).message,
            hint: endpointConflictError(config.endpointConflict).hint,
          },
        }
      : {}),
  };
}
