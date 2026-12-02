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
    /**
     * skipped_exists: the keychain holds a different value (for a base URL the
     * file does not supply, `from` is where the URL in effect comes from);
     * skipped_pair: the other entry of its key/base URL pair holds a different
     * value, so neither is written; unchanged: the keychain already holds this
     * value.
     */
    action: "stored" | "would_store" | "skipped_exists" | "skipped_pair" | "unchanged";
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
 * it supplies. Both entries are checked before either is written, so without
 * --overwrite a stored key never gets a new base URL and a stored base URL
 * never gets a new key; an entry that already holds the same value counts as
 * done, so a run that failed halfway can be repeated. A key whose file has
 * no base URL is stored next to an existing keychain base URL only when that
 * URL is the one the key is used with now. Keys whose active source is the
 * process environment are left alone: they usually come from op run or CI and
 * are not plaintext at rest. Under `bun run`, an exported key equal to a
 * working-folder dotenv value counts as that file's, so it is copied. Files
 * are never edited.
 */
export async function migrateCredentials(input: {
  store: SecretStore;
  config: ResolvedConfig;
  dryRun: boolean;
  overwrite: boolean;
}): Promise<MigrateCredentialsResult> {
  const credentials: MigrateCredentialsResult["credentials"] = [];
  const cleanUp = new Set<string>();
  let blocked = false;
  const strandedHints = new Set<string>();
  for (const key of CREDENTIAL_KEYS) {
    const source = input.config.credentialSources[key];
    if (!source?.startsWith("envfile:")) continue;
    const value = activeValue(input.config, key);
    if (!value) continue;
    const resource = resourceForCredentialKey(key) as CredentialResource;

    const pair = [{ key, value }];
    for (const endpoint of resourceKeychainKeys(resource)) {
      if (!ENDPOINT_KEYS.includes(endpoint) || input.config.sources[endpoint] !== source) continue;
      const endpointValue = activeValue(input.config, endpoint);
      if (endpointValue) pair.push({ key: endpoint, value: endpointValue });
    }
    const entries = await Promise.all(
      pair.map(async (entry) => ({ ...entry, stored: await input.store.get(entry.key) }))
    );
    const differs = (entry: { stored: string | null; value?: string }) =>
      entry.stored !== null && entry.stored !== "" && entry.stored !== entry.value;

    // A stored base URL this file does not supply would pair with the key in
    // the keychain. Allow that only when the key already goes to that URL now,
    // or the keychain already holds this key.
    const stranded = entries[0]!.stored !== value
      ? (
          await Promise.all(
            resourceKeychainKeys(resource)
              .filter((endpoint) => ENDPOINT_KEYS.includes(endpoint) && !pair.some((entry) => entry.key === endpoint))
              .map(async (endpoint) => ({
                key: endpoint,
                value: activeValue(input.config, endpoint),
                stored: await input.store.get(endpoint),
              }))
          )
        ).filter(differs)
      : [];

    if (!input.overwrite && (entries.some(differs) || stranded.length > 0)) {
      if (entries.some(differs)) blocked = true;
      for (const entry of entries) {
        const action = differs(entry) ? "skipped_exists" : "skipped_pair";
        credentials.push({ resource, key: entry.key, from: source, action });
      }
      for (const entry of stranded) {
        credentials.push({
          resource,
          key: entry.key,
          from: activeSource(input.config, entry.key),
          action: "skipped_exists",
        });
        strandedHints.add(`zendesk auth set ${resource} --key ${entry.key} --base-url <url>`);
      }
      continue;
    }
    for (const entry of entries) {
      if (entry.stored === entry.value) {
        credentials.push({ resource, key: entry.key, from: source, action: "unchanged" });
        continue;
      }
      if (!input.dryRun) await input.store.set(entry.key, entry.value);
      credentials.push({
        resource,
        key: entry.key,
        from: source,
        action: input.dryRun ? "would_store" : "stored",
      });
    }
    cleanUp.add(source.slice("envfile:".length));
  }
  const notes = [
    ...(cleanUp.size > 0
      ? ["Remove the migrated keys from each clean_up file: a .env value keeps overriding the keychain until you do."]
      : []),
    ...(blocked
      ? ["The keychain already holds a different key or base URL for a skipped pair; rerun with --overwrite to replace both."]
      : []),
    ...(strandedHints.size > 0
      ? [
          `The keychain holds a base URL that a skipped key is not used with now; store the right one with ${[
            ...strandedHints,
          ]
            .map((hint) => `\`${hint}\``)
            .join(" or ")} first, or rerun with --overwrite to store the key anyway.`,
        ]
      : []),
  ];
  return {
    store: input.store.description,
    dry_run: input.dryRun,
    credentials,
    clean_up: [...cleanUp],
    ...(notes.length > 0 ? { note: notes.join(" ") } : {}),
  };
}
