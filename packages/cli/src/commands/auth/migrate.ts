import { buildCommand } from "@stricli/core";
import { bunSecretStore, loadConfig } from "@zendesk-toolkit/sdk";
import { migrateCredentials } from "../../lib/auth.js";
import { runCommand } from "../../lib/errors.js";
import { emit, formatFlags, type FormatFlagValues } from "../../lib/output.js";
import { dryRunFlag } from "./shared.js";

interface AuthMigrateFlags extends FormatFlagValues {
  readonly overwrite: boolean;
  readonly "dry-run": boolean;
}

export const authMigrateCommand = buildCommand({
  docs: {
    brief: "Copy plaintext credentials from .env files into the keychain",
    fullDescription:
      "Stores every credential whose active source is a dotenv file (./.env.local, ./.env, or the " +
      "exported ZENDESK_DOTENV_PATH file) in the OS keychain. A ZENDESK_BASE_URL from the same " +
      "file is stored with the key it belongs to. If the keychain already holds a different key " +
      "or base URL, the pair is skipped unless --overwrite; a value already stored reads unchanged. " +
      "A key whose file has no base URL is skipped while the keychain holds a base URL the key " +
      "is not used with now. Keys whose active source is the process environment (op run, CI) " +
      "are left alone; under bun run, an exported key equal to a working-folder dotenv value " +
      "counts as that file's and is copied. Files are not edited: remove the " +
      "listed clean_up lines yourself, because a .env value keeps overriding the keychain until " +
      "you do.",
  },
  parameters: {
    flags: {
      overwrite: {
        kind: "boolean",
        brief: "Replace keys that already exist in the keychain",
        default: false,
      },
      ...dryRunFlag,
      ...formatFlags,
    },
  },
  async func(this: void, flags: AuthMigrateFlags) {
    await runCommand(async () => {
      const store = bunSecretStore();
      const config = await loadConfig({ secretStore: store });
      const result = await migrateCredentials({
        store,
        config,
        dryRun: flags["dry-run"],
        overwrite: flags.overwrite,
      });
      emit(result, flags, {
        text: () =>
          [
            ...(result.credentials.length === 0
              ? ["nothing to migrate: no credentials come from .env files"]
              : result.credentials.map((row) => `${row.action} ${row.key} (from ${row.from})`)),
            ...(result.clean_up.length > 0
              ? ["", "remove the migrated keys from:", ...result.clean_up.map((file) => `  ${file}`)]
              : []),
          ].join("\n"),
      });
    });
  },
});
