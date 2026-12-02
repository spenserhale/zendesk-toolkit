---
title: "Configuration and credentials"
description: Read this when setting up the Zendesk API key and base URL for the CLI or an MCP host, storing them in the OS keychain, or when a command refuses a base URL from .env.
---

## Settings

| Variable | Secret | Meaning |
|---|---|---|
| `ZENDESK_API_KEY` | Yes | An OAuth access token, or the API-token form `you@example.com/token:<api_token>`. The client sends the first as `Bearer` and the second as `Basic`. |
| `ZENDESK_BASE_URL` | No | `https://<subdomain>.zendesk.com` or a host-mapped domain (default `https://example.zendesk.com`). It decides where the key is sent. |
| `ZENDESK_DOTENV_PATH` | No | An explicit dotenv file, honored only when exported (a value in `.env` is ignored). It is trusted like the exported environment. |
| `ZENDESK_KEYCHAIN` | No | `0`, `false`, `no`, or `off` skips the OS keychain lookup. Honored from the process environment or any dotenv file, including the one named by `ZENDESK_DOTENV_PATH`. |

Where to put them, in order of preference:

1. **The OS keychain**: `zendesk auth set zendesk --base-url https://<subdomain>.zendesk.com` stores the key and the base URL together.
2. **A `.env` in the folder you run from**, holding both `ZENDESK_API_KEY` and `ZENDESK_BASE_URL`.
3. **Exported variables** (a shell profile, `op run`, an MCP host's `env` block).

The base URL is not secret, but it decides where the key is sent, so it lives next to the key: in the keychain, or in the same `.env` file. The email inside the API-token form is stored as part of the one key value because Zendesk needs both halves.

## The shared resolver

The CLI and the MCP server both call `loadConfig()` from `packages/sdk/src/config.ts`. The precedence is:

```
process environment
  > the file named by an exported ZENDESK_DOTENV_PATH
  > ./.env.local, then ./.env (the working folder only)
  > OS keychain (API key and base URL; service "zendesk-toolkit")
  > built-in default
```

Parent folders are never searched, and neither is the SDK's own folder: run from the folder that holds the `.env`, export the variables, or use the keychain. Only `ZENDESK_*` keys are read from a dotenv file, and nothing from it is copied into the process environment.

The keychain is asked only for values that the environment and dotenv files did not supply, so a fully explicit config never triggers a keychain prompt. If the keychain is unavailable (no Secret Service on Linux, a locked keychain, a non-Bun runtime), the lookup is skipped, `keychain.status` reads `unavailable`, and the rest of the chain works as before. See [decision 0001](../decisions/0001-os-keychain-credential-store.md).

### A `.env` can only redirect its own key

A `.env` in the working folder may set `ZENDESK_BASE_URL` only when `ZENDESK_API_KEY` comes from the same file. If the key comes from the keychain, the environment, or another file (including `.env.local`), every command that sends a request exits 3 before sending anything:

```
error[CONFIG_ERROR]: ZENDESK_BASE_URL in /path/.env points at other.example.com, but ZENDESK_API_KEY comes from the OS keychain. A .env file can only redirect credentials it supplies itself.
  hint: Remove ZENDESK_BASE_URL from /path/.env, then export it or store it next to the key with `zendesk auth set zendesk --key ZENDESK_BASE_URL --base-url <url>`. Or keep it there and move ZENDESK_API_KEY into /path/.env.
```

There is no fallback to another host: a folder that points the toolkit at a sandbox never ends up sending to production instead. `config show` reports the same problem under `endpoint_conflict`, and the MCP server returns it as a tool error. A base URL that is exported, in the keychain, or in the exported `ZENDESK_DOTENV_PATH` file is used as given.

Under `bun run`, Bun copies the working folder's dotenv files into `process.env` before the toolkit starts: `.env`, `.env.local`, and the `.env.<mode>` files for the current `NODE_ENV` (`development` when unset), with `$VAR` expansion and `export` lines. The resolver can't tell those values from exported ones, so it fails closed:

- A process-env value equal to one in a working-folder dotenv file counts as coming from that file, so `auth list`, `auth migrate`, and `shadowed_by` still recognize it as plaintext.
- A process-env `ZENDESK_BASE_URL` counts as coming from a working-folder dotenv file whenever one of those files names it, even with a different value. An exported base URL is therefore refused while a working-folder file also sets it; remove it from the file.
- An exported `ZENDESK_DOTENV_PATH` is ignored while a working-folder dotenv file names it.

This applies only when Bun may have autoloaded those files. The release binary is built with Bun's dotenv and `bunfig.toml` autoloading turned off and with a build-time constant that says so (`--define ZENDESK_TOOLKIT_NO_DOTENV_AUTOLOAD=true`), and `bun --no-env-file` or `--env-file` turns autoloading off for source runs, so there the process environment counts as exported. A binary compiled without that constant gets the stricter rules. SDK callers can pass `dotenvAutoload` to `resolveConfig()` or `loadConfig()` instead. A source run still loads the working folder's `bunfig.toml`, whose `preload` runs code, so run source checkouts only from folders you trust.

`zendesk config show` prints the resolved configuration with the key reduced to `set`/`missing`, each value's source (`env`, `envfile:<path>`, `keychain`, `default`), and `keychain.status` (`ok`, `disabled`, or `unavailable`).

## OS keychain setup

`zendesk auth` stores the key with `Bun.secrets`: macOS Keychain Services, Linux libsecret (GNOME Keyring, KWallet), or Windows Credential Manager. The entries use service `zendesk-toolkit` and accounts `ZENDESK_API_KEY` and `ZENDESK_BASE_URL`. On macOS you can see it in Keychain Access.app or with:

```bash
security find-generic-password -s zendesk-toolkit -a ZENDESK_API_KEY
```

### Interactive: hidden prompt

On a terminal, `auth set` prompts without echoing what you type or paste:

```bash
zendesk auth set zendesk --base-url https://acme.zendesk.com
# ZENDESK_API_KEY:            (nothing is shown)
# stored ZENDESK_API_KEY in os-keychain:zendesk-toolkit
# stored ZENDESK_BASE_URL=https://acme.zendesk.com in os-keychain:zendesk-toolkit
```

To store or change only the base URL (no prompt, works without a terminal):

```bash
zendesk auth set zendesk --key ZENDESK_BASE_URL --base-url https://acme.zendesk.com
```

Ctrl-C cancels without storing anything.

### Non-interactive: `--stdin`

Scripts and agents pipe the value with `--stdin`:

```bash
pbpaste | zendesk auth set zendesk --stdin --base-url https://acme.zendesk.com   # macOS clipboard
op read 'op://Private/Zendesk/credential' | zendesk auth set zendesk --stdin
printf '%s' 'you@example.com/token:<api_token>' | zendesk auth set zendesk --stdin
```

Without a terminal and without `--stdin`, `auth set` exits 2 instead of hanging; it never reads stdin implicitly. The key is never accepted as an argument or flag value, because arguments land in shell history and `ps` output. The base URL is not secret, so `--base-url` takes it as an argument. Add `--dry-run` to validate without writing.

### Commands

| Command | What it does |
|---|---|
| `zendesk auth set <resource> [--base-url URL] [--key NAME] [--stdin] [--dry-run]` | Store the key, and with `--base-url` the base URL next to it (`resource` is `zendesk`). Output reports `stored`/`would_store` and flags a value that an env var or `.env` still overrides (`shadowed_by`). |
| `zendesk auth list` | The API key and base URL entries with keychain `set`/`missing`/`unknown`, the active source, and the stored base URL. Never prints the key. Supports `--csv` and `--text`. |
| `zendesk auth delete <resource> [--key NAME] --yes [--dry-run]` | Remove keychain entries (the key and the base URL, or only `--key`). Refuses without `--yes` (exit 2). Reports `deleted`/`not_found`. |
| `zendesk auth migrate [--dry-run] [--overwrite]` | Copy credentials whose active source is a dotenv file into the keychain, with the base URL from the same file. Never copies a base URL on its own. Checks the key and its base URL before writing either: if the keychain already holds a different value for one of them, both are skipped (`skipped_exists`, `skipped_pair`) unless `--overwrite`. A value that is already stored reads `unchanged`, so a run that stopped halfway can be repeated. A key whose file has no base URL is skipped while the keychain holds a base URL the key isn't used with now. Leaves keys whose active source is the process environment (op run, CI) alone; under `bun run`, an exported key equal to a working-folder dotenv value counts as that file's and is copied. Does not edit files; it lists them under `clean_up`. |
| `zendesk config show` | Resolved config with secrets redacted and keychain status. |
| `zendesk agent-context` | Machine-readable schema of every command, flag, exit code, and env var. |

All `auth` commands take `--toon` (default), `--json`, `--csv` (list only), or `--text`. Exit codes: validation 2, config/keychain 3.

### Migrating off a plaintext `.env`

```bash
zendesk auth migrate --dry-run   # see what would move
zendesk auth migrate             # store the key and the base URL from the same file
# delete ZENDESK_API_KEY and ZENDESK_BASE_URL from each clean_up file:
# a .env value keeps overriding the keychain
zendesk auth list                # active source should now read "keychain" for both
```

If the key is already in the keychain and only `ZENDESK_BASE_URL` is left in a `.env`, commands now exit 3. Store the URL with `zendesk auth set zendesk --key ZENDESK_BASE_URL --base-url <url>` and delete it from the file.

### Caveats

- **Access prompts (macOS).** The binary that created an entry reads it silently. A different binary may trigger a "wants to use your confidential information" dialog the first time, for example after a Bun upgrade, from the standalone `zendesk` binary versus `bun run`, or from a GUI MCP host. Choose **Always Allow**.
- **Linux** needs a running Secret Service daemon. Headless servers and CI often have none; there, `keychain.status` is `unavailable`. Use env vars or `op run`, and set `ZENDESK_KEYCHAIN=0` to skip the lookup.
- **Runtime.** The lookup needs Bun (the CLI and MCP server already run on Bun). SDK consumers on Node skip it; `resolveConfig()` never touches the keychain.
- **Threat model.** The keychain keeps the key out of files that get committed, synced, backed up, or read by other tools. It does not protect against code already running as your user once access is granted.

## MCP setup

Recommended: store the key and base URL in the keychain (`zendesk auth set zendesk --base-url <url>`) and use a host config with no `env` block:

```json
{
  "mcpServers": {
    "zendesk-toolkit": {
      "command": "bun",
      "args": ["run", "/abs/path/zendesk-toolkit/packages/mcp/src/index.ts"]
    }
  }
}
```

The server calls `loadConfig()` on every tool call, so a rotated key applies without a restart. It reads `.env` only from its own working folder, which MCP hosts rarely set to the repo, and no longer walks up from its own directory. Keep the base URL in the keychain, export it in the host's `env` block, or set `ZENDESK_DOTENV_PATH` there. Use the read-only `get_config_status` tool to see where each value resolved from. The server has no tool that writes or deletes credentials.
