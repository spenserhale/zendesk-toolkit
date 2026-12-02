import { describe, expect, it } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveConfig, type SecretStore } from "@zendesk-toolkit/sdk";
import {
  deleteCredentials,
  listCredentials,
  migrateCredentials,
  parseBaseUrl,
  parseResource,
  selectCredentialKeys,
  setCredentials,
} from "../src/lib/auth.js";

function memoryStore(initial: Record<string, string> = {}): SecretStore & {
  values: Map<string, string>;
} {
  const values = new Map(Object.entries(initial));
  return {
    description: "memory",
    values,
    async get(name) {
      return values.get(name) ?? null;
    },
    async set(name, value) {
      values.set(name, value);
    },
    async delete(name) {
      return values.delete(name);
    },
  };
}

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), "zendesk-auth-"));
}

function emptyConfig(env: Record<string, string> = {}, cwd = tempDir()) {
  return resolveConfig({ cwd, env });
}

describe("auth helpers", () => {
  it("validates resources and --key", () => {
    expect(parseResource("ZENDESK")).toBe("zendesk");
    expect(() => parseResource("freshdesk")).toThrow("Unknown credential resource");
    expect(selectCredentialKeys("zendesk", undefined)).toEqual([
      "ZENDESK_API_KEY",
      "ZENDESK_BASE_URL",
    ]);
    expect(selectCredentialKeys("zendesk", "zendesk_api_key")).toEqual(["ZENDESK_API_KEY"]);
    expect(selectCredentialKeys("zendesk", "ZENDESK_BASE_URL")).toEqual(["ZENDESK_BASE_URL"]);
    expect(() => selectCredentialKeys("zendesk", "ZENDESK_SUBDOMAIN")).toThrow("not a credential");
  });

  it("validates base URLs", () => {
    expect(parseBaseUrl(" https://acme.zendesk.com/ ")).toBe("https://acme.zendesk.com");
    expect(parseBaseUrl("https://support.example.com")).toBe("https://support.example.com");
    expect(() => parseBaseUrl("acme.zendesk.com")).toThrow("absolute URL");
    expect(() => parseBaseUrl("ftp://acme.zendesk.com")).toThrow("https");
  });

  it("stores the base URL next to the key and shows only the URL", async () => {
    const store = memoryStore();
    const result = await setCredentials({
      resource: "zendesk",
      keys: ["ZENDESK_API_KEY"],
      readValue: async () => "secret-value",
      baseUrl: "https://acme.zendesk.com",
      store,
      config: emptyConfig({ ZENDESK_BASE_URL: "https://shell.zendesk.com" }),
      dryRun: false,
    });
    expect(store.values.get("ZENDESK_BASE_URL")).toBe("https://acme.zendesk.com");
    expect(result.credentials).toEqual([
      { key: "ZENDESK_API_KEY", action: "stored" },
      {
        key: "ZENDESK_BASE_URL",
        action: "stored",
        value: "https://acme.zendesk.com",
        shadowed_by: "env",
      },
    ]);
    expect(JSON.stringify(result)).not.toContain("secret-value");
  });

  it("stores trimmed values and flags keys that env still overrides", async () => {
    const store = memoryStore();
    const result = await setCredentials({
      resource: "zendesk",
      keys: ["ZENDESK_API_KEY"],
      readValue: async () => "  secret-value\n",
      store,
      config: emptyConfig({ ZENDESK_API_KEY: "from-shell" }),
      dryRun: false,
    });
    expect(store.values.get("ZENDESK_API_KEY")).toBe("secret-value");
    expect(result.credentials).toEqual([
      { key: "ZENDESK_API_KEY", action: "stored", shadowed_by: "env" },
    ]);
    expect(JSON.stringify(result)).not.toContain("secret-value");
  });

  it("flags a key that a .env file shadows", async () => {
    const cwd = tempDir();
    writeFileSync(join(cwd, ".env"), "ZENDESK_API_KEY=from-file\n");
    const result = await setCredentials({
      resource: "zendesk",
      keys: ["ZENDESK_API_KEY"],
      readValue: async () => "v",
      store: memoryStore(),
      config: emptyConfig({}, cwd),
      dryRun: false,
    });
    expect(result.credentials[0]?.shadowed_by).toBe(`envfile:${join(cwd, ".env")}`);
  });

  it("does not write on --dry-run and rejects empty input", async () => {
    const store = memoryStore();
    const dry = await setCredentials({
      resource: "zendesk",
      keys: ["ZENDESK_API_KEY"],
      readValue: async () => "v",
      store,
      config: emptyConfig(),
      dryRun: true,
    });
    expect(dry.credentials[0]?.action).toBe("would_store");
    expect(store.values.size).toBe(0);
    await expect(
      setCredentials({
        resource: "zendesk",
        keys: ["ZENDESK_API_KEY"],
        readValue: async () => "  \n",
        store,
        config: emptyConfig(),
        dryRun: false,
      })
    ).rejects.toThrow("must not be empty");
  });

  it("lists keychain state and active source without values", async () => {
    const store = memoryStore({
      ZENDESK_API_KEY: "kc-secret",
      ZENDESK_BASE_URL: "https://acme.zendesk.com",
    });
    const result = await listCredentials(store, emptyConfig({ ZENDESK_API_KEY: "env-secret" }));
    expect(result.credentials).toEqual([
      {
        resource: "zendesk",
        key: "ZENDESK_API_KEY",
        keychain: "set",
        active_source: "env",
        keychain_value: "",
      },
      {
        resource: "zendesk",
        key: "ZENDESK_BASE_URL",
        keychain: "set",
        active_source: "default",
        keychain_value: "https://acme.zendesk.com",
      },
    ]);
    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain("kc-secret");
    expect(serialized).not.toContain("env-secret");
  });

  it("reports an unavailable keychain as unknown in list", async () => {
    const fail = async (): Promise<never> => {
      throw new Error("locked");
    };
    const result = await listCredentials(
      { description: "failing", get: fail, set: fail, delete: fail },
      emptyConfig()
    );
    expect(result.keychain_status).toBe("unavailable");
    expect(result.credentials[0]?.keychain).toBe("unknown");
  });

  it("deletes entries and reports missing ones", async () => {
    const store = memoryStore({ ZENDESK_API_KEY: "x" });
    const first = await deleteCredentials({
      resource: "zendesk",
      keys: ["ZENDESK_API_KEY"],
      store,
      dryRun: false,
    });
    const second = await deleteCredentials({
      resource: "zendesk",
      keys: ["ZENDESK_API_KEY"],
      store,
      dryRun: false,
    });
    expect(first.credentials[0]?.action).toBe("deleted");
    expect(second.credentials[0]?.action).toBe("not_found");
  });

  it("migrates .env keys, skips existing ones, and leaves env alone", async () => {
    const cwd = tempDir();
    const envPath = join(cwd, ".env");
    writeFileSync(envPath, "ZENDESK_API_KEY=key-from-file\n");
    const config = emptyConfig({}, cwd);

    const store = memoryStore();
    const dry = await migrateCredentials({ store, config, dryRun: true, overwrite: false });
    expect(dry.credentials.map((row) => row.action)).toEqual(["would_store"]);
    expect(store.values.size).toBe(0);

    const result = await migrateCredentials({ store, config, dryRun: false, overwrite: false });
    expect(store.values.get("ZENDESK_API_KEY")).toBe("key-from-file");
    expect(result.clean_up).toEqual([envPath]);
    expect(JSON.stringify(result)).not.toContain("key-from-file");

    const existing = memoryStore({ ZENDESK_API_KEY: "already-there" });
    const skipped = await migrateCredentials({
      store: existing,
      config,
      dryRun: false,
      overwrite: false,
    });
    expect(skipped.credentials[0]?.action).toBe("skipped_exists");
    expect(existing.values.get("ZENDESK_API_KEY")).toBe("already-there");
    const overwritten = await migrateCredentials({
      store: existing,
      config,
      dryRun: false,
      overwrite: true,
    });
    expect(overwritten.credentials[0]?.action).toBe("stored");
    expect(existing.values.get("ZENDESK_API_KEY")).toBe("key-from-file");

    // A base URL from the same file moves with its key.
    const both = tempDir();
    const bothPath = join(both, ".env");
    writeFileSync(bothPath, "ZENDESK_API_KEY=k\nZENDESK_BASE_URL=https://acme.zendesk.com\n");
    const withUrl = memoryStore();
    const moved = await migrateCredentials({
      store: withUrl,
      config: emptyConfig({}, both),
      dryRun: false,
      overwrite: false,
    });
    expect(moved.credentials.map((row) => [row.key, row.action])).toEqual([
      ["ZENDESK_API_KEY", "stored"],
      ["ZENDESK_BASE_URL", "stored"],
    ]);
    expect(withUrl.values.get("ZENDESK_BASE_URL")).toBe("https://acme.zendesk.com");

    // A different stored base URL blocks the pair, so the new key never pairs with it.
    const otherUrl = memoryStore({ ZENDESK_BASE_URL: "https://old.zendesk.com" });
    const blocked = await migrateCredentials({
      store: otherUrl,
      config: emptyConfig({}, both),
      dryRun: false,
      overwrite: false,
    });
    expect(blocked.credentials.map((row) => [row.key, row.action])).toEqual([
      ["ZENDESK_API_KEY", "skipped_pair"],
      ["ZENDESK_BASE_URL", "skipped_exists"],
    ]);
    expect(blocked.clean_up).toEqual([]);
    expect(blocked.note).toContain("--overwrite");
    expect(otherUrl.values.has("ZENDESK_API_KEY")).toBe(false);
    expect(otherUrl.values.get("ZENDESK_BASE_URL")).toBe("https://old.zendesk.com");
    const replaced = await migrateCredentials({
      store: otherUrl,
      config: emptyConfig({}, both),
      dryRun: false,
      overwrite: true,
    });
    expect(replaced.credentials.map((row) => row.action)).toEqual(["stored", "stored"]);
    expect(otherUrl.values.get("ZENDESK_BASE_URL")).toBe("https://acme.zendesk.com");

    // A run that stored the key but not the base URL can be repeated.
    const halfway = memoryStore({ ZENDESK_API_KEY: "k" });
    const resumed = await migrateCredentials({
      store: halfway,
      config: emptyConfig({}, both),
      dryRun: false,
      overwrite: false,
    });
    expect(resumed.credentials.map((row) => [row.key, row.action])).toEqual([
      ["ZENDESK_API_KEY", "unchanged"],
      ["ZENDESK_BASE_URL", "stored"],
    ]);
    expect(resumed.clean_up).toEqual([bothPath]);
    expect(halfway.values.get("ZENDESK_BASE_URL")).toBe("https://acme.zendesk.com");

    // ...but never on its own: a .env URL must not redirect an existing keychain key.
    const urlOnly = tempDir();
    writeFileSync(join(urlOnly, ".env"), "ZENDESK_BASE_URL=https://other.example.com\n");
    const keychainKey = memoryStore({ ZENDESK_API_KEY: "kc" });
    const none = await migrateCredentials({
      store: keychainKey,
      config: emptyConfig({}, urlOnly),
      dryRun: false,
      overwrite: false,
    });
    expect(none.credentials).toEqual([]);
    expect(keychainKey.values.has("ZENDESK_BASE_URL")).toBe(false);

    // A key whose file has no base URL is not stored next to a keychain URL it is not used with now.
    const keyOnly = tempDir();
    const keyOnlyPath = join(keyOnly, ".env");
    writeFileSync(keyOnlyPath, "ZENDESK_API_KEY=k\n");
    const exportedUrl = emptyConfig({ ZENDESK_BASE_URL: "https://new.zendesk.com" }, keyOnly);
    const storedUrl = memoryStore({ ZENDESK_BASE_URL: "https://old.zendesk.com" });
    const stranded = await migrateCredentials({
      store: storedUrl,
      config: exportedUrl,
      dryRun: false,
      overwrite: false,
    });
    expect(stranded.credentials.map((row) => [row.key, row.from, row.action])).toEqual([
      ["ZENDESK_API_KEY", `envfile:${keyOnlyPath}`, "skipped_pair"],
      ["ZENDESK_BASE_URL", "env", "skipped_exists"],
    ]);
    expect(stranded.clean_up).toEqual([]);
    expect(stranded.note).toContain("`zendesk auth set zendesk --key ZENDESK_BASE_URL --base-url <url>`");
    expect(storedUrl.values.has("ZENDESK_API_KEY")).toBe(false);
    const forced = await migrateCredentials({
      store: storedUrl,
      config: exportedUrl,
      dryRun: false,
      overwrite: true,
    });
    expect(forced.credentials.map((row) => row.action)).toEqual(["stored"]);
    expect(storedUrl.values.get("ZENDESK_BASE_URL")).toBe("https://old.zendesk.com");

    // Allowed when the keychain already holds this key, or the key already goes to the stored URL.
    const sameKey = await migrateCredentials({
      store: memoryStore({ ZENDESK_API_KEY: "k", ZENDESK_BASE_URL: "https://old.zendesk.com" }),
      config: exportedUrl,
      dryRun: false,
      overwrite: false,
    });
    expect(sameKey.credentials.map((row) => row.action)).toEqual(["unchanged"]);
    const alreadyPaired = await migrateCredentials({
      store: memoryStore({ ZENDESK_BASE_URL: "https://old.zendesk.com" }),
      config: resolveConfig({
        cwd: keyOnly,
        env: {},
        keychainValues: { ZENDESK_BASE_URL: "https://old.zendesk.com" },
      }),
      dryRun: false,
      overwrite: false,
    });
    expect(alreadyPaired.credentials.map((row) => row.action)).toEqual(["stored"]);
    expect(alreadyPaired.clean_up).toEqual([keyOnlyPath]);

    const envOnly = memoryStore();
    const fromEnv = await migrateCredentials({
      store: envOnly,
      config: emptyConfig({ ZENDESK_API_KEY: "from-op-run" }),
      dryRun: false,
      overwrite: false,
    });
    expect(fromEnv.credentials).toEqual([]);
    expect(envOnly.values.size).toBe(0);
  });
});
