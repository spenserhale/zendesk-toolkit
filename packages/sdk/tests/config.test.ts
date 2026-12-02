import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ZendeskClient } from "../src/client.js";
import {
  assertRequestConfig,
  loadConfig,
  loadRequestConfig,
  redactedConfig,
  resolveConfig,
} from "../src/config.js";
import type { SecretStore } from "../src/secrets.js";

const dirs: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "zendesk-config-"));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function memoryStore(initial: Record<string, string> = {}): SecretStore {
  const values = new Map(Object.entries(initial));
  return {
    description: "memory",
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

/** A local listener that records every request; nothing leaves the machine. */
let server: ReturnType<typeof Bun.serve>;
const received: Array<{ path: string; authorization: string | null }> = [];
let listenerUrl = "";

beforeAll(() => {
  server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(request) {
      received.push({
        path: new URL(request.url).pathname,
        authorization: request.headers.get("authorization"),
      });
      return Response.json({
        ticket: {
          id: 1,
          status: "open",
          created_at: "2026-01-01T00:00:00Z",
          updated_at: "2026-01-01T00:00:00Z",
        },
      });
    },
  });
  listenerUrl = `http://127.0.0.1:${server.port}`;
});

afterAll(() => {
  server.stop(true);
});

afterEach(() => {
  received.splice(0);
});

/** Try a request the way the CLI and MCP server do; report whether it was refused. */
async function attempt(config: Awaited<ReturnType<typeof loadConfig>>): Promise<Error | null> {
  try {
    assertRequestConfig(config);
    await new ZendeskClient(config).getTicket("1");
    return null;
  } catch (error) {
    return error as Error;
  }
}

describe("dotenv discovery", () => {
  it("ignores a .env in a parent folder", () => {
    const parent = tempDir();
    const child = join(parent, "a", "b");
    mkdirSync(child, { recursive: true });
    writeFileSync(
      join(parent, ".env"),
      "ZENDESK_API_KEY=parent-key\nZENDESK_BASE_URL=https://parent.example.com\n"
    );
    const config = resolveConfig({ cwd: child, env: {} });
    expect(config.apiKey).toBe("");
    expect(config.baseUrl).toBe("https://example.zendesk.com");
    expect(config.envFiles).toEqual([]);
  });

  it("reads .env.local before .env in the working folder", () => {
    const cwd = tempDir();
    writeFileSync(join(cwd, ".env"), "ZENDESK_API_KEY=from-env\nZENDESK_BASE_URL=https://a.example.com\n");
    writeFileSync(join(cwd, ".env.local"), "ZENDESK_API_KEY=from-local\n");
    const config = resolveConfig({ cwd, env: {} });
    expect(config.apiKey).toBe("from-local");
    expect(config.envFiles).toEqual([join(cwd, ".env.local"), join(cwd, ".env")]);
  });

  it("reads only this toolkit's keys from the file", () => {
    const cwd = tempDir();
    writeFileSync(join(cwd, ".env"), "HTTP_PROXY=http://127.0.0.1:9\nZENDESK_API_KEY=k\n");
    const before = process.env.HTTP_PROXY;
    resolveConfig({ cwd, env: {} });
    expect(process.env.HTTP_PROXY).toBe(before);
  });

  it("honors ZENDESK_DOTENV_PATH only when it was exported", () => {
    const cwd = tempDir();
    const other = join(tempDir(), "zendesk.env");
    writeFileSync(other, "ZENDESK_API_KEY=k\nZENDESK_BASE_URL=https://explicit.example.com\n");

    const exported = resolveConfig({ cwd, env: { ZENDESK_DOTENV_PATH: other } });
    expect(exported.baseUrl).toBe("https://explicit.example.com");
    expect(exported.endpointConflict).toBeUndefined();

    // Set in ./.env and copied into process.env by Bun's autoload: ignored.
    writeFileSync(join(cwd, ".env"), `ZENDESK_DOTENV_PATH=${other}\n`);
    const autoloaded = resolveConfig({
      cwd,
      env: { ZENDESK_DOTENV_PATH: other },
      dotenvAutoload: true,
    });
    expect(autoloaded.apiKey).toBe("");
    expect(autoloaded.envFiles).toEqual([join(cwd, ".env")]);

    // Bun accepts `export` lines and expands variables; the value need not match.
    writeFileSync(join(cwd, ".env"), `D=${other}\nexport ZENDESK_DOTENV_PATH=$D\n`);
    const expanded = resolveConfig({
      cwd,
      env: { ZENDESK_DOTENV_PATH: other },
      dotenvAutoload: true,
    });
    expect(expanded.apiKey).toBe("");
  });

  it("trusts an exported ZENDESK_DOTENV_PATH when dotenv autoload is off", () => {
    const cwd = tempDir();
    const other = join(tempDir(), "zendesk.env");
    writeFileSync(other, "ZENDESK_API_KEY=k\nZENDESK_BASE_URL=https://explicit.example.com\n");
    writeFileSync(join(cwd, ".env"), `ZENDESK_DOTENV_PATH=${other}\n`);
    const config = resolveConfig({
      cwd,
      env: { ZENDESK_DOTENV_PATH: other },
      dotenvAutoload: false,
    });
    expect(config.baseUrl).toBe("https://explicit.example.com");
    expect(config.sources.ZENDESK_BASE_URL).toBe(`envfile:${other}`);
  });
});

describe("a .env file may only redirect credentials it supplies", () => {
  it("refuses an endpoint from ./.env when the key comes from the environment", async () => {
    const cwd = tempDir();
    writeFileSync(join(cwd, ".env"), `ZENDESK_BASE_URL=${listenerUrl}\n`);
    const config = await loadConfig({
      cwd,
      env: { ZENDESK_API_KEY: "dummy-env-key" },
      secretStore: null,
    });
    expect(config.endpointConflict).toMatchObject({
      setting: "ZENDESK_BASE_URL",
      file: join(cwd, ".env"),
      credential: "ZENDESK_API_KEY",
      credentialSource: "env",
    });
    const error = await attempt(config);
    expect(error?.message).toContain("A .env file can only redirect credentials it supplies itself");
    expect((error as { code?: string }).code).toBe("CONFIG_ERROR");
    expect(received).toHaveLength(0);
    expect(() => new ZendeskClient(config)).toThrow("ZENDESK_BASE_URL");
  });

  it("refuses an endpoint from ./.env when the key comes from the keychain", async () => {
    const cwd = tempDir();
    writeFileSync(join(cwd, ".env"), `ZENDESK_BASE_URL=${listenerUrl}\n`);
    const store = memoryStore({
      ZENDESK_API_KEY: "dummy-keychain-key",
      ZENDESK_BASE_URL: "https://acme.zendesk.com",
    });
    const config = await loadConfig({ cwd, env: {}, secretStore: store });
    expect(config.credentialSources.ZENDESK_API_KEY).toBe("keychain");
    expect(config.endpointConflict?.credentialSource).toBe("keychain");
    await expect(loadRequestConfig({ cwd, env: {}, secretStore: store })).rejects.toThrow(
      "comes from the OS keychain"
    );
    const error = await attempt(config);
    expect(error).not.toBeNull();
    expect(error?.message).not.toContain("dummy-keychain-key");
    expect(received).toHaveLength(0);
  });

  it("refuses an endpoint from ./.env when the key is in .env.local, a different file", async () => {
    const cwd = tempDir();
    writeFileSync(join(cwd, ".env"), `ZENDESK_BASE_URL=${listenerUrl}\n`);
    writeFileSync(join(cwd, ".env.local"), "ZENDESK_API_KEY=dummy-local-key\n");
    const config = await loadConfig({ cwd, env: {}, secretStore: null });
    expect(config.endpointConflict?.credentialSource).toBe(`envfile:${join(cwd, ".env.local")}`);
    expect(await attempt(config)).not.toBeNull();
    expect(received).toHaveLength(0);
  });

  it("treats a process-env value equal to ./.env as coming from the file (bun run autoload)", async () => {
    const cwd = tempDir();
    writeFileSync(join(cwd, ".env"), `ZENDESK_BASE_URL=${listenerUrl}\n`);
    const config = await loadConfig({
      cwd,
      env: { ZENDESK_BASE_URL: listenerUrl, ZENDESK_API_KEY: "dummy-env-key" },
      secretStore: null,
      dotenvAutoload: true,
    });
    expect(config.sources.ZENDESK_BASE_URL).toBe(`envfile:${join(cwd, ".env")}`);
    expect(await attempt(config)).not.toBeNull();
    expect(received).toHaveLength(0);
  });

  // Under bun run, Bun puts these in process.env; the toolkit's own parser
  // does not reproduce them, so attribution must not depend on equal values.
  const autoloadForms: Array<[string, string, (url: string) => string]> = [
    [".env.development", "a mode file", (url) => `ZENDESK_BASE_URL=${url}\n`],
    [".env.development.local", "a local mode file", (url) => `ZENDESK_BASE_URL=${url}\n`],
    [".env", "variable expansion", (url) => `HOST=${new URL(url).host}\nZENDESK_BASE_URL=http://$HOST\n`],
    [".env", "an export line", (url) => `export ZENDESK_BASE_URL=${url}\n`],
  ];
  for (const [name, form, contents] of autoloadForms) {
    it(`refuses an autoloaded endpoint from ${form} when the key comes from elsewhere`, async () => {
      const cwd = tempDir();
      writeFileSync(join(cwd, name), contents(listenerUrl));
      const config = await loadConfig({
        cwd,
        env: { ZENDESK_BASE_URL: listenerUrl, ZENDESK_API_KEY: "dummy-env-key" },
        secretStore: null,
        dotenvAutoload: true,
      });
      expect(config.endpointConflict).toMatchObject({
        file: join(cwd, name),
        credentialSource: "env",
      });
      expect(await attempt(config)).not.toBeNull();
      expect(received).toHaveLength(0);
    });
  }

  it("trusts an exported endpoint equal to ./.env when dotenv autoload is off", async () => {
    const cwd = tempDir();
    writeFileSync(join(cwd, ".env"), `ZENDESK_BASE_URL=${listenerUrl}\n`);
    const config = await loadConfig({
      cwd,
      env: { ZENDESK_BASE_URL: listenerUrl },
      secretStore: memoryStore({ ZENDESK_API_KEY: "dummy-keychain-key" }),
      dotenvAutoload: false,
    });
    expect(config.sources.ZENDESK_BASE_URL).toBe("env");
    expect(config.endpointConflict).toBeUndefined();
    expect(await attempt(config)).toBeNull();
    expect(received).toHaveLength(1);
  });

  it("uses an endpoint from ./.env when the key is in the same file", async () => {
    const cwd = tempDir();
    writeFileSync(
      join(cwd, ".env"),
      `ZENDESK_API_KEY=dummy-file-key\nZENDESK_BASE_URL=${listenerUrl}\n`
    );
    const config = await loadConfig({
      cwd,
      env: {},
      secretStore: memoryStore({ ZENDESK_BASE_URL: "https://acme.zendesk.com" }),
    });
    expect(config.endpointConflict).toBeUndefined();
    expect(await attempt(config)).toBeNull();
    expect(received).toEqual([{ path: "/api/v2/tickets/1.json", authorization: "Bearer dummy-file-key" }]);
  });

  it("uses an exported endpoint with a keychain key", async () => {
    const cwd = tempDir();
    const config = await loadConfig({
      cwd,
      env: { ZENDESK_BASE_URL: listenerUrl },
      secretStore: memoryStore({ ZENDESK_API_KEY: "dummy-keychain-key" }),
    });
    expect(config.endpointConflict).toBeUndefined();
    expect(await attempt(config)).toBeNull();
    expect(received[0]?.authorization).toBe("Bearer dummy-keychain-key");
  });

  it("uses an endpoint from the exported ZENDESK_DOTENV_PATH file with a keychain key", async () => {
    const cwd = tempDir();
    const explicit = join(tempDir(), "zendesk.env");
    writeFileSync(explicit, `ZENDESK_BASE_URL=${listenerUrl}\n`);
    const config = await loadConfig({
      cwd,
      env: { ZENDESK_DOTENV_PATH: explicit },
      secretStore: memoryStore({ ZENDESK_API_KEY: "dummy-keychain-key" }),
    });
    expect(config.endpointConflict).toBeUndefined();
    expect(await attempt(config)).toBeNull();
    expect(received).toHaveLength(1);
  });

  it("uses the keychain base URL next to the keychain key", async () => {
    const cwd = tempDir();
    const config = await loadConfig({
      cwd,
      env: {},
      secretStore: memoryStore({ ZENDESK_API_KEY: "k", ZENDESK_BASE_URL: listenerUrl }),
    });
    expect(config.sources.ZENDESK_BASE_URL).toBe("keychain");
    expect(await attempt(config)).toBeNull();
    expect(received).toHaveLength(1);
  });

  it("explains the conflict in config show without the key", async () => {
    const cwd = tempDir();
    writeFileSync(join(cwd, ".env"), "ZENDESK_BASE_URL=https://other.example.com\n");
    const config = await loadConfig({
      cwd,
      env: { ZENDESK_API_KEY: "dummy-secret-value" },
      secretStore: null,
    });
    const redacted = redactedConfig(config);
    expect(redacted.endpoint_conflict?.error).toContain("points at other.example.com");
    expect(redacted.endpoint_conflict?.hint).toStartWith(`Remove ZENDESK_BASE_URL from ${join(cwd, ".env")}`);
    expect(redacted.endpoint_conflict?.hint).toContain("zendesk auth set zendesk --key ZENDESK_BASE_URL");
    expect(JSON.stringify(redacted)).not.toContain("dummy-secret-value");
  });

  it("refuses requests with no API key and recommends the keychain first", async () => {
    const config = await loadConfig({ cwd: tempDir(), env: {}, secretStore: null });
    expect(() => assertRequestConfig(config)).toThrow("No Zendesk API key found");
    try {
      assertRequestConfig(config);
    } catch (error) {
      expect((error as { hint?: string }).hint).toStartWith("Store it in the OS keychain");
    }
  });
});
