import {
  CREDENTIAL_KEYS,
  CREDENTIAL_RESOURCES,
  ENDPOINT_KEYS,
  KEYCHAIN_KEYS,
  ZendeskError,
  ZendeskValidationError,
  resourceForCredentialKey,
  resourceKeychainKeys,
  type CredentialResource,
  type ResolvedConfig,
  type SecretStore,
} from "@zendesk-toolkit/sdk";

export function parseResource(raw: string): CredentialResource {
  const value = raw.trim().toLowerCase();
  if (!(CREDENTIAL_RESOURCES as readonly string[]).includes(value)) {
    throw new ZendeskValidationError("Unknown credential resource", {
      got: raw,
      validValues: CREDENTIAL_RESOURCES,
    });
  }
  return value as CredentialResource;
}

/** The keychain entry names to act on: one --key, or every entry the resource uses. */
export function selectCredentialKeys(
  resource: CredentialResource,
  key: string | undefined
): string[] {
  const keys = resourceKeychainKeys(resource);
  if (key === undefined) return [...keys];
  const normalized = key.trim().toUpperCase();
  if (!keys.includes(normalized)) {
    throw new ZendeskValidationError(`--key is not a credential for ${resource}`, {
      got: key,
      validValues: keys,
    });
  }
  return [normalized];
}

/** Sources that outrank the keychain, so a stored value would be ignored. */
function isShadowingSource(source: string | undefined): boolean {
  return source === "env" || (source?.startsWith("envfile:") ?? false);
}

/** The value currently in effect for a keychain entry name. */
function activeValue(config: ResolvedConfig, key: string): string | undefined {
  if (key === "ZENDESK_API_KEY") return config.apiKey || undefined;
  if (key === "ZENDESK_BASE_URL") return config.baseUrl || undefined;
  return undefined;
}

/** Where the value in effect for a keychain entry name came from. */
function activeSource(config: ResolvedConfig, key: string): string {
  return config.credentialSources[key] ?? config.sources[key] ?? "missing";
}

/** Validate a base URL for the keychain: an absolute http(s) URL, no trailing slash. */
export function parseBaseUrl(raw: string): string {
  const value = raw.trim();
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new ZendeskValidationError("--base-url must be an absolute URL", {
      got: raw,
      hint: "For example: --base-url https://your-subdomain.zendesk.com",
    });
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new ZendeskValidationError("--base-url must use https", {
      got: raw,
      hint: "For example: --base-url https://your-subdomain.zendesk.com",
    });
  }
  return value.replace(/\/+$/, "");
}

export interface SetCredentialsInput {
  resource: CredentialResource;
  /** Secret keys to read with readValue (hidden prompt or stdin). */
  keys: readonly string[];
  readValue: (key: string) => Promise<string>;
  /** Base URL to store next to the credentials, already validated. */
  baseUrl?: string;
  store: SecretStore;
  config: ResolvedConfig;
  dryRun: boolean;
}

export interface SetCredentialsResult {
  resource: CredentialResource;
  store: string;
  dry_run: boolean;
  credentials: Array<{
    key: string;
    action: "stored" | "would_store";
    /** Shown for the base URL only; secrets are never echoed. */
    value?: string;
    shadowed_by?: string;
  }>;
}

export async function setCredentials(input: SetCredentialsInput): Promise<SetCredentialsResult> {
  const values: Array<[string, string, boolean]> = [];
  for (const key of input.keys) {
    const value = (await input.readValue(key)).trim();
    if (!value) {
      throw new ZendeskValidationError(`${key} must not be empty`, {
        hint: "Paste the key at the prompt, or pipe it with --stdin.",
      });
    }
    values.push([key, value, true]);
  }
  if (input.baseUrl !== undefined) values.push(["ZENDESK_BASE_URL", input.baseUrl, false]);
  const credentials: SetCredentialsResult["credentials"] = [];
  for (const [key, value, secret] of values) {
    if (!input.dryRun) await input.store.set(key, value);
    const source = activeSource(input.config, key);
    credentials.push({
      key,
      action: input.dryRun ? "would_store" : "stored",
      ...(secret ? {} : { value }),
      ...(isShadowingSource(source) ? { shadowed_by: source } : {}),
    });
  }
  return {
    resource: input.resource,
    store: input.store.description,
    dry_run: input.dryRun,
    credentials,
  };
}

export interface CredentialListRow {
  resource: CredentialResource;
  key: string;
  keychain: "set" | "missing" | "unknown";
  active_source: string;
  /** The stored base URL (not secret). Empty for secret keys and when nothing is stored. */
  keychain_value: string;
}

export interface ListCredentialsResult {
  store: string;
  keychain_status: "ok" | "unavailable";
  keychain_error?: string;
  credentials: CredentialListRow[];
}

export async function listCredentials(
  store: SecretStore,
  config: ResolvedConfig
): Promise<ListCredentialsResult> {
  let stored: Record<string, string | null> | null = null;
  let error: string | undefined;
  try {
    const entries = await Promise.all(
      KEYCHAIN_KEYS.map(async (key) => [key, await store.get(key)] as const)
    );
    stored = Object.fromEntries(entries);
  } catch (caught) {
    error = caught instanceof ZendeskError ? (caught.got ?? caught.message) : String(caught);
  }
  return {
    store: store.description,
    keychain_status: stored ? "ok" : "unavailable",
    ...(error ? { keychain_error: error } : {}),
    credentials: KEYCHAIN_KEYS.map((key) => ({
      resource: resourceForCredentialKey(key) as CredentialResource,
      key,
      keychain: stored ? (stored[key] ? "set" : "missing") : "unknown",
      active_source: activeSource(config, key),
      keychain_value: ENDPOINT_KEYS.includes(key) ? (stored?.[key] ?? "") : "",
    })),
  };
}

export interface DeleteCredentialsResult {
  resource: CredentialResource;
  store: string;
  dry_run: boolean;
  credentials: Array<{ key: string; action: "deleted" | "not_found" | "would_delete" }>;
}

export async function deleteCredentials(input: {
  resource: CredentialResource;
  keys: readonly string[];
  store: SecretStore;
  dryRun: boolean;
}): Promise<DeleteCredentialsResult> {
  const credentials: DeleteCredentialsResult["credentials"] = [];
  for (const key of input.keys) {
    if (input.dryRun) {
      credentials.push({ key, action: "would_delete" });
      continue;
    }
    const deleted = await input.store.delete(key);
    credentials.push({ key, action: deleted ? "deleted" : "not_found" });
  }
  return {
    resource: input.resource,
    store: input.store.description,
    dry_run: input.dryRun,
    credentials,
  };
}

export interface MigrateCredentialsResult {
  store: string;
  dry_run: boolean;
  credentials: Array<{
    resource: CredentialResource;
    key: string;
    from: string;
    action: "stored" | "would_store" | "skipped_exists";
  }>;
  /** Plaintext files that still hold migrated keys; remove the lines yourself. */
  clean_up: string[];
  note?: string;
}

/**
 * Copy keys whose winning source is a dotenv file (the working folder's
 * .env.local / .env, or the exported ZENDESK_DOTENV_PATH file) into the
 * store. A base URL from the same file is copied with the key it belongs to,
 * never on its own: a .env file may only choose the endpoint for credentials
 * it supplies. Process-environment keys are left alone: they usually come
 * from op run or CI and are not plaintext at rest. Files are never edited.
 */
export async function migrateCredentials(input: {
  store: SecretStore;
  config: ResolvedConfig;
  dryRun: boolean;
  overwrite: boolean;
}): Promise<MigrateCredentialsResult> {
  const credentials: MigrateCredentialsResult["credentials"] = [];
  const cleanUp = new Set<string>();
  const action = input.dryRun ? "would_store" : "stored";
  for (const key of CREDENTIAL_KEYS) {
    const source = input.config.credentialSources[key];
    if (!source?.startsWith("envfile:")) continue;
    const value = activeValue(input.config, key);
    if (!value) continue;
    const resource = resourceForCredentialKey(key) as CredentialResource;

    if (!input.overwrite && (await input.store.get(key))) {
      credentials.push({ resource, key, from: source, action: "skipped_exists" });
      continue;
    }
    if (!input.dryRun) await input.store.set(key, value);
    credentials.push({ resource, key, from: source, action });
    cleanUp.add(source.slice("envfile:".length));

    for (const endpoint of resourceKeychainKeys(resource)) {
      if (!ENDPOINT_KEYS.includes(endpoint) || input.config.sources[endpoint] !== source) continue;
      const endpointValue = activeValue(input.config, endpoint);
      if (!endpointValue) continue;
      if (!input.dryRun) await input.store.set(endpoint, endpointValue);
      credentials.push({ resource, key: endpoint, from: source, action });
    }
  }
  return {
    store: input.store.description,
    dry_run: input.dryRun,
    credentials,
    clean_up: [...cleanUp],
    ...(cleanUp.size > 0
      ? {
          note: "Remove the migrated keys from each clean_up file: a .env value keeps overriding the keychain until you do.",
        }
      : {}),
  };
}
