---
title: "0002: A working-folder .env may only redirect credentials it supplies"
description: "Read .env from the working folder only, store the base URL next to the key in the keychain, and refuse a .env base URL for a key that came from elsewhere."
status: accepted
date: 2026-12-01
decision-makers: "Spenser Hale"
---

## Context

[Decision 0001](./0001-os-keychain-credential-store.md) put `ZENDESK_API_KEY` in the OS keychain and kept `ZENDESK_BASE_URL` as ordinary config, resolved from the environment, then `ZENDESK_DOTENV_PATH`, then `.env.local` / `.env` walking up from the working folder and from the SDK's own directory.

The base URL decides where the key is sent. Any `.env` in the working folder or a parent folder could therefore send a keychain or exported key to another host: a cloned repository, a downloaded archive, or a shared folder was enough. The standalone binary also let Bun load that folder's `.env` into the process environment, where runtime variables such as `HTTP_PROXY` apply, and its `bunfig.toml`, whose `preload` runs code.

The base URL differs per account, and accounts can use host-mapped domains, so an allow-list of Zendesk hosts is not an option.

## Decision

1. **Dotenv files come from the working folder only**: `./.env.local`, then `./.env`. No parent folders, no walk from the SDK's directory. Only `ZENDESK_*` keys are read, and nothing is copied into `process.env`.
2. **A working-folder dotenv file may only choose the endpoint for credentials it supplies.** If `ZENDESK_BASE_URL` comes from `./.env.local` or `./.env` and `ZENDESK_API_KEY` comes from anywhere else (keychain, environment, an explicit argument, or the other file), every request fails with a config error (CLI exit 3) before it is sent. There is no fallback to another base URL, so a folder that points at a sandbox never ends up writing to production. `ZendeskClient` itself refuses such a config, so SDK and MCP callers are covered too.
3. **The base URL lives next to the key.** `zendesk auth set zendesk --base-url <url>` stores `ZENDESK_BASE_URL` in the keychain; it is read at the keychain's place in the precedence, shown in `auth list` and `config show`, and copied by `auth migrate` together with a key from the same file (never on its own). This reverses 0001's choice to keep the base URL out of the keychain.
4. **`ZENDESK_DOTENV_PATH` is honored only when exported**, and the file it names is trusted like the exported environment. When Bun may have autoloaded the working folder's dotenv files, an exported value is ignored while one of those files names it.
5. **The standalone binary is built with `--no-compile-autoload-bunfig --no-compile-autoload-dotenv`** and with `--define ZENDESK_TOOLKIT_NO_DOTENV_AUTOLOAD=true`, which tells the resolver that Bun never loaded the working folder's dotenv files. Bun is pinned in the release workflow, and the Linux x64 build is checked against a hostile working folder, including that it trusts an exported base URL that `./.env` repeats.
6. **Precedence is unchanged**: environment > `ZENDESK_DOTENV_PATH` file > `./.env.local`, `./.env` > keychain > default. "Keychain first" is what the docs, `--help`, and the missing-key error recommend, not a change in which source wins.

Under `bun run`, Bun copies working-folder dotenv values into `process.env` before the toolkit starts, including `.env.<mode>` files, with `$VAR` expansion and `export` lines. Comparing values can't reliably tell these apart from exported ones, so the resolver fails closed while autoload is possible: a process-env value equal to one in a working-folder dotenv file counts as that file's, and a process-env `ZENDESK_BASE_URL` counts as a working-folder file's whenever one of those files names it. The cost is that an exported base URL is refused while a working-folder file also sets it. The release binary does not autoload and carries the build constant that says so; `bun --no-env-file` and `--env-file` don't autoload either. There the process environment counts as exported. The constant is set explicitly rather than inferred from the executable's path, so a binary compiled without it, which may autoload, gets the stricter rules. Source runs still load the working folder's `bunfig.toml`, so they are protected only in folders you trust.

## Consequences

- Breaking: a `.env` in a parent folder is no longer read. Run from the folder that holds it, export the variables, or move them to the keychain.
- Breaking: a keychain or exported key with `ZENDESK_BASE_URL` in `./.env` now fails with exit 3. Remove the URL from `./.env`, then store it with `zendesk auth set zendesk --key ZENDESK_BASE_URL --base-url <url>` or export it; or keep it there and put the key in the same file.
- The MCP server no longer finds the repo's `.env` from its own directory; MCP users keep the base URL in the keychain or the host's `env` block.
- A missing key now fails with a typed config error (exit 3) that recommends the keychain.
- `auth migrate` writes a key and its base URL only when neither would replace a different stored value, and writes a key alone next to a stored base URL only when the key is already used with that URL, unless `--overwrite`.
- The SDK option `searchModuleDir` is gone.

## Links

- Guide: [Configuration](../guides/configuration.md)
- Guide: [Security](../guides/security.md)
