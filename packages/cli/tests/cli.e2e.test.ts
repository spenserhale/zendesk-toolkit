import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const bin = join(import.meta.dirname, "..", "src", "bin.ts");
const dirs: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "zendesk-cli-"));
  dirs.push(dir);
  return dir;
}

/** Spawned CLIs never touch the real keychain. */
function cleanEnv(cwd: string): Record<string, string> {
  return {
    PATH: process.env.PATH ?? "",
    HOME: cwd,
    ZENDESK_KEYCHAIN: "0",
  };
}

async function runCli(
  args: string[],
  cwd: string,
  stdinText?: string,
  extraEnv: Record<string, string> = {},
  { bunArgs = [], entry = bin }: { bunArgs?: string[]; entry?: string } = {}
): Promise<{ code: number; stdout: string; stderr: string }> {
  const proc = Bun.spawn({
    cmd: ["bun", ...bunArgs, "run", entry, ...args],
    cwd,
    env: { ...cleanEnv(cwd), ...extraEnv },
    stdin: stdinText === undefined ? "ignore" : new Blob([stdinText]),
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  const code = await proc.exited;
  return { code, stdout, stderr };
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("CLI end-to-end", () => {
  it("emits agent context with the auth commands and keychain env switch", async () => {
    const result = await runCli(["agent-context"], tempDir());
    expect(result.code).toBe(0);
    const context = JSON.parse(result.stdout) as {
      cli: { name: string };
      commands: Record<string, { subcommands?: Record<string, unknown> }>;
      env: Array<{ name: string }>;
    };
    expect(context.cli.name).toBe("zendesk");
    expect(Object.keys(context.commands.auth?.subcommands ?? {})).toEqual([
      "set",
      "list",
      "delete",
      "migrate",
    ]);
    expect(context.env.map((entry) => entry.name)).toContain("ZENDESK_KEYCHAIN");
  });

  it("reports keychain disabled in config show", async () => {
    const result = await runCli(["config", "show", "--json"], tempDir());
    expect(result.code).toBe(0);
    const config = JSON.parse(result.stdout) as { keychain: { status: string } };
    expect(config.keychain.status).toBe("disabled");
  });

  it("refuses auth set without a terminal unless --stdin is passed", async () => {
    const result = await runCli(["auth", "set", "zendesk"], tempDir());
    expect(result.code).toBe(2);
    expect(result.stderr).toContain("--stdin");
  });

  it("refuses auth set with a --key the resource does not use", async () => {
    const result = await runCli(
      ["auth", "set", "zendesk", "--key", "ZENDESK_SUBDOMAIN", "--stdin"],
      tempDir(),
      "x\n"
    );
    expect(result.code).toBe(2);
    expect(result.stderr).toContain("ZENDESK_API_KEY");
  });

  it("requires --base-url for auth set --key ZENDESK_BASE_URL", async () => {
    const result = await runCli(["auth", "set", "zendesk", "--key", "ZENDESK_BASE_URL"], tempDir());
    expect(result.code).toBe(2);
    expect(result.stderr).toContain("--base-url");
  });

  it("previews storing only the base URL without a terminal", async () => {
    const result = await runCli(
      [
        "auth",
        "set",
        "zendesk",
        "--key",
        "ZENDESK_BASE_URL",
        "--base-url",
        "https://acme.zendesk.com/",
        "--dry-run",
        "--json",
      ],
      tempDir()
    );
    expect(result.code).toBe(0);
    const output = JSON.parse(result.stdout) as { credentials: unknown[] };
    expect(output.credentials).toEqual([
      { key: "ZENDESK_BASE_URL", action: "would_store", value: "https://acme.zendesk.com" },
    ]);
  });

  it("previews auth set --stdin --dry-run without writing or echoing the value", async () => {
    const result = await runCli(
      ["auth", "set", "zendesk", "--stdin", "--dry-run", "--json"],
      tempDir(),
      "dummy-e2e-secret\n"
    );
    expect(result.code).toBe(0);
    const output = JSON.parse(result.stdout) as {
      dry_run: boolean;
      credentials: Array<{ key: string; action: string }>;
    };
    expect(output.dry_run).toBe(true);
    expect(output.credentials[0]).toMatchObject({ key: "ZENDESK_API_KEY", action: "would_store" });
    expect(result.stdout + result.stderr).not.toContain("dummy-e2e-secret");
  });

  it("rejects empty stdin for auth set", async () => {
    const result = await runCli(["auth", "set", "zendesk", "--stdin", "--dry-run"], tempDir(), "\n");
    expect(result.code).toBe(2);
  });

  it("requires --yes for auth delete", async () => {
    const result = await runCli(["auth", "delete", "zendesk"], tempDir());
    expect(result.code).toBe(2);
    expect(result.stderr).toContain("--yes");
  });

  describe("request commands and ./.env", () => {
    let server: ReturnType<typeof Bun.serve>;
    const hits: Array<string | null> = [];
    beforeAll(() => {
      server = Bun.serve({
        port: 0,
        hostname: "127.0.0.1",
        fetch(request) {
          hits.push(request.headers.get("authorization"));
          return Response.json({ tickets: [], meta: { has_more: false } });
        },
      });
    });
    afterAll(() => {
      server.stop(true);
    });
    afterEach(() => {
      hits.splice(0);
    });
    const url = () => `http://127.0.0.1:${server.port}`;

    it("exits 3 before any request when ./.env redirects an exported key", async () => {
      const cwd = tempDir();
      writeFileSync(join(cwd, ".env"), `ZENDESK_BASE_URL=${url()}\n`);
      const result = await runCli(["tickets", "list", "--json"], cwd, undefined, {
        ZENDESK_API_KEY: "dummy-exported-key",
      });
      expect(result.code).toBe(3);
      expect(result.stderr).toContain("A .env file can only redirect credentials it supplies itself");
      expect(result.stderr).not.toContain("dummy-exported-key");
      expect(hits).toHaveLength(0);
    });

    it("sends the key when ./.env supplies both the key and the base URL", async () => {
      const cwd = tempDir();
      writeFileSync(join(cwd, ".env"), `ZENDESK_API_KEY=dummy-file-key\nZENDESK_BASE_URL=${url()}\n`);
      const result = await runCli(["tickets", "list", "--json"], cwd);
      expect(result.code).toBe(0);
      expect(hits).toEqual(["Bearer dummy-file-key"]);
    });

    it("uses an exported base URL", async () => {
      const result = await runCli(["tickets", "list", "--json"], tempDir(), undefined, {
        ZENDESK_API_KEY: "dummy-exported-key",
        ZENDESK_BASE_URL: url(),
      });
      expect(result.code).toBe(0);
      expect(hits).toEqual(["Bearer dummy-exported-key"]);
    });

    // Bun itself loads these into process.env under `bun run`.
    const autoloaded: Array<[string, string, () => string]> = [
      ["a .env.development file", ".env.development", () => `ZENDESK_BASE_URL=${url()}\n`],
      ["variable expansion", ".env", () => `HOST=127.0.0.1:${server.port}\nZENDESK_BASE_URL=http://$HOST\n`],
      ["an export line", ".env", () => `export ZENDESK_BASE_URL=${url()}\n`],
    ];
    for (const [form, name, contents] of autoloaded) {
      it(`exits 3 when Bun autoloads a base URL from ${form}`, async () => {
        const cwd = tempDir();
        writeFileSync(join(cwd, name), contents());
        const result = await runCli(["tickets", "list", "--json"], cwd, undefined, {
          ZENDESK_API_KEY: "dummy-exported-key",
        });
        expect(result.code).toBe(3);
        expect(result.stderr).toContain(join(cwd, name));
        expect(hits).toHaveLength(0);
      });
    }

    it("trusts an exported base URL equal to ./.env under bun --no-env-file", async () => {
      const cwd = tempDir();
      writeFileSync(join(cwd, ".env"), `ZENDESK_BASE_URL=${url()}\n`);
      const env = { ZENDESK_API_KEY: "dummy-exported-key", ZENDESK_BASE_URL: url() };
      const autoload = await runCli(["tickets", "list", "--json"], cwd, undefined, env);
      expect(autoload.code).toBe(3);
      const noEnvFile = await runCli(["tickets", "list", "--json"], cwd, undefined, env, {
        bunArgs: ["--no-env-file"],
      });
      expect(noEnvFile.code).toBe(0);
      expect(hits).toEqual(["Bearer dummy-exported-key"]);
    });

    it("trusts an exported base URL equal to ./.env in a build with the no-autoload constant", async () => {
      // The release binary is compiled with this --define; a plain bundle exercises the same code.
      const build = async (define: Record<string, string>) => {
        const output = await Bun.build({ entrypoints: [bin], target: "bun", define, outdir: tempDir() });
        expect(output.success).toBe(true);
        return output.outputs[0]!.path;
      };
      const plain = await build({});
      const cwd = tempDir();
      writeFileSync(join(cwd, ".env"), `ZENDESK_BASE_URL=${url()}\n`);
      const env = { ZENDESK_API_KEY: "dummy-exported-key", ZENDESK_BASE_URL: url() };
      const withoutConstant = await runCli(["tickets", "list", "--json"], cwd, undefined, env, {
        entry: plain,
      });
      expect(withoutConstant.code).toBe(3);
      const defined = await build({ ZENDESK_TOOLKIT_NO_DOTENV_AUTOLOAD: "true" });
      const withConstant = await runCli(["tickets", "list", "--json"], cwd, undefined, env, {
        entry: defined,
      });
      expect(withConstant.code).toBe(0);
      expect(hits).toEqual(["Bearer dummy-exported-key"]);
    });

    it("ignores a .env in a parent folder", async () => {
      const parent = tempDir();
      const child = join(parent, "child");
      mkdirSync(child);
      writeFileSync(join(parent, ".env"), `ZENDESK_API_KEY=dummy-parent-key\nZENDESK_BASE_URL=${url()}\n`);
      const result = await runCli(["tickets", "list", "--json"], child);
      expect(result.code).toBe(3);
      expect(result.stderr).toContain("No Zendesk API key found");
      expect(hits).toHaveLength(0);
    });
  });

  it("rejects an unknown resource for auth commands", async () => {
    const result = await runCli(["auth", "delete", "freshdesk", "--yes"], tempDir());
    expect(result.code).toBe(2);
    expect(result.stderr).toContain("zendesk");
  });
});
