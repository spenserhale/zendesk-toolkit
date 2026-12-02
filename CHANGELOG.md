# Changelog

## 0.4.0 - 2026-12-02

### Security

- Standalone binaries no longer load `bunfig.toml` from the directory they run in. A `preload` entry there could run code.
- Standalone binaries no longer load `.env` from the directory they run in into the process environment, where runtime settings such as `HTTP_PROXY` would apply. The toolkit still reads its own `ZENDESK_*` keys from `./.env`.
- A `.env` file can no longer send a key it did not supply to another host. When `ZENDESK_BASE_URL` comes from the working folder's `.env.local` or `.env`, `ZENDESK_API_KEY` must come from that same file; otherwise commands exit 3 before any request, the MCP server returns a config error, and `config show` explains it under `endpoint_conflict`. An exported base URL, or one from the keychain or an exported `ZENDESK_DOTENV_PATH` file, is used as given.
- Under `bun run`, where Bun copies the working folder's `.env`, `.env.local`, and `.env.<mode>` files into the process environment, a process-env base URL counts as coming from a working-folder file whenever one of those files names it, and an exported `ZENDESK_DOTENV_PATH` is ignored while one names it. The release binary, which is built with `--define ZENDESK_TOOLKIT_NO_DOTENV_AUTOLOAD=true`, `bun --no-env-file`, and `bun --env-file` are not affected. A binary compiled without that constant is treated like `bun run`.
- The release workflow pins Bun and checks that the Linux binary ignores a hostile `bunfig.toml` and `.env` and carries the no-autoload build constant.

### Breaking changes

- A `.env` in a parent folder is no longer read, and the SDK no longer looks next to its own files. Run from the folder that holds the `.env`, export the variables, or move the credentials to the keychain. MCP servers no longer find the repo's `.env`: keep the base URL in the keychain or the host's `env` block.
- A key from the keychain or the environment with `ZENDESK_BASE_URL` in `./.env` now fails with exit 3. Remove the URL from `./.env`, then store it next to the key with `zendesk auth set zendesk --key ZENDESK_BASE_URL --base-url <url>` or export it; or keep it there and put the key in the same `.env`. The keychain ranks below `./.env`, so storing the URL without removing it does not help.
- `ZENDESK_DOTENV_PATH` is honored only when exported; a value set inside a `.env` is ignored.
- Under `bun run`, an exported `ZENDESK_BASE_URL` is refused while a working-folder dotenv file also sets it.
- The SDK option `searchModuleDir` is removed.

### Base URL in the keychain

- `zendesk auth set zendesk --base-url <url>` stores `ZENDESK_BASE_URL` next to the key. `auth list` shows it, `auth delete` removes it with the key, and `auth migrate` copies it together with a key from the same file. Without `--overwrite`, `auth migrate` skips the pair when the keychain already holds a different key or base URL, skips a key whose file has no base URL while the keychain holds a base URL the key isn't used with now, and reports a value already stored as `unchanged`.
- A missing key now fails with a config error (exit 3) that recommends `zendesk auth set` first.
- The SDK exports `loadRequestConfig()` and `assertRequestConfig()`, and `ZendeskClient` refuses a config with an endpoint conflict.

## 0.3.0 - 2026-11-10

### OS keychain credentials

Store the Zendesk API key once in the OS credential store (macOS Keychain, Linux libsecret, Windows Credential Manager) via `Bun.secrets`. The CLI and the MCP server both find it with no `.env` and no MCP `env` block.

```sh
zendesk auth set zendesk                        # hidden prompt
pbpaste | zendesk auth set zendesk --stdin      # non-interactive
zendesk auth list                               # keychain state + active source, never values
zendesk auth migrate --dry-run                  # move a plaintext .env key into the keychain
zendesk auth delete zendesk --yes
```

- Precedence: process env > `ZENDESK_DOTENV_PATH` / nearest `.env.local`, `.env` > OS keychain > default. `.env` still beats the keychain; `auth set` flags a key that one shadows.
- Keychain entry: service `zendesk-toolkit`, account `ZENDESK_API_KEY`. `ZENDESK_BASE_URL` stays ordinary config.
- `ZENDESK_KEYCHAIN=0` skips the lookup, honored from the environment or any dotenv file (including `ZENDESK_DOTENV_PATH`).
- Secrets are never accepted as arguments; `auth set` without a TTY requires `--stdin` (exit 2 otherwise). `auth delete` requires `--yes`. All `auth` commands support `--dry-run` where they write.
- `auth migrate` copies dotenv keys into the keychain without editing files and lists them under `clean_up`.

### CLI

- `zendesk config show`: resolved config with secrets redacted, per-value sources, and `keychain.status` (`ok` / `disabled` / `unavailable`).
- `zendesk agent-context`: machine-readable schema of commands, flags, exit codes, and env vars.
- New commands use enumerated exit codes (validation 2, config/keychain 3) and `--toon` / `--json` / `--csv` / `--text` output.

### MCP

- Reads credentials through `loadConfig()` on every tool call, so a rotated key applies without a restart.
- New read-only `get_config_status` tool. No tool writes or deletes secrets.
- Recommended host config has no `env` block; see `packages/mcp/README.md`.

### SDK

- `loadConfig()` (async, keychain-aware), `redactedConfig()`, `SecretStore`, `bunSecretStore()`, `readKeychainValues()`, `CREDENTIAL_KEYS`, `KEYCHAIN_SERVICE`.
- `resolveConfig()` stays synchronous, accepts `cwd`, `env`, `keychainValues`, and `keychain` options, and returns sources and keychain state alongside `apiKey`/`baseUrl`.
- `ZendeskConfigError` and `ZendeskValidationError`; `ZendeskError` gains optional `hint`, `got`, and `validValues`.

### Upgrading

```sh
zendesk upgrade
zendesk auth migrate --dry-run
```

## 0.2.0 - 2026-08-18

- `zendesk tickets list` and `zendesk tickets search` across the SDK, CLI, and MCP server (`list_tickets`, `search_tickets`).

## 0.1.0 - 2026-08-18

- Initial release: ticket details and comments in the SDK, CLI, and MCP server; standalone CLI install and `zendesk upgrade`.
