import { buildCommand } from "@stricli/core";
import {
  bunSecretStore,
  CREDENTIAL_KEYS,
  ENDPOINT_KEYS,
  loadConfig,
  ZendeskValidationError,
} from "@zendesk-toolkit/sdk";
import {
  parseBaseUrl,
  parseResource,
  selectCredentialKeys,
  setCredentials,
} from "../../lib/auth.js";
import { runCommand } from "../../lib/errors.js";
import { emit, formatFlags, type FormatFlagValues } from "../../lib/output.js";
import { promptHidden, readAllStdin, stdinIsInteractive } from "../../lib/prompt.js";
import { dryRunFlag, keyFlag, resourcePositional } from "./shared.js";

interface AuthSetFlags extends FormatFlagValues {
  readonly key?: string;
  readonly "base-url"?: string;
  readonly stdin: boolean;
  readonly "dry-run": boolean;
}

export const authSetCommand = buildCommand({
  docs: {
    brief: "Store a credential and its base URL in the OS keychain (hidden prompt, or --stdin)",
    fullDescription:
      "The recommended way to configure the toolkit. Saves the credential under keychain service " +
      "`zendesk-toolkit`, named by its env var (ZENDESK_API_KEY: an OAuth access token, or " +
      "you@example.com/token:<api_token>), and with --base-url also stores ZENDESK_BASE_URL next " +
      "to it, so the key is only ever sent to that account. On a terminal it prompts with hidden " +
      "input. For scripts and agents, pipe the value with --stdin (one key per call). The secret is " +
      "never accepted as an argument, so it stays out of shell history and process listings; the " +
      "base URL is not secret and is passed as --base-url. To store or change only the base URL, " +
      "use --key ZENDESK_BASE_URL --base-url <url>. Env vars and ./.env still take precedence over " +
      "the keychain; the output flags a stored value that one of them shadows.",
  },
  parameters: {
    positional: resourcePositional,
    flags: {
      ...keyFlag,
      "base-url": {
        kind: "parsed",
        parse: String,
        brief: "Store this base URL (https://<subdomain>.zendesk.com) next to the credential",
        optional: true,
      },
      stdin: {
        kind: "boolean",
        brief: "Read the value from stdin instead of prompting (non-interactive)",
        default: false,
      },
      ...dryRunFlag,
      ...formatFlags,
    },
  },
  async func(this: void, flags: AuthSetFlags, resourceArg: string) {
    await runCommand(async () => {
      const resource = parseResource(resourceArg);
      const selected = selectCredentialKeys(resource, flags.key);
      const keys = selected.filter((key) => CREDENTIAL_KEYS.includes(key));
      const endpointRequested =
        flags.key !== undefined && selected.some((key) => ENDPOINT_KEYS.includes(key));
      if (endpointRequested && flags["base-url"] === undefined) {
        throw new ZendeskValidationError(`--key ${selected[0]} needs --base-url`, {
          hint: `Run: zendesk auth set ${resource} --key ${selected[0]} --base-url https://<subdomain>.zendesk.com`,
        });
      }
      const baseUrl =
        flags["base-url"] === undefined ? undefined : parseBaseUrl(flags["base-url"]);

      let readValue: (key: string) => Promise<string>;
      if (keys.length === 0) {
        readValue = async () => "";
      } else if (flags.stdin) {
        if (keys.length > 1) {
          throw new ZendeskValidationError(
            `${resource} uses ${keys.length} keys; --stdin stores one per call`,
            {
              validValues: keys,
              hint: `Run once per key: ... | zendesk auth set ${resource} --key ${keys[0]} --stdin`,
            }
          );
        }
        const piped = await readAllStdin();
        readValue = async () => piped;
      } else {
        if (!stdinIsInteractive()) {
          throw new ZendeskValidationError("No terminal to prompt on", {
            hint: `Pipe the value instead: ... | zendesk auth set ${resource} --stdin`,
          });
        }
        readValue = (key) => promptHidden(`${key}: `);
      }

      const config = await loadConfig({ secretStore: null });
      const result = await setCredentials({
        resource,
        keys,
        readValue,
        ...(baseUrl === undefined ? {} : { baseUrl }),
        store: bunSecretStore(),
        config,
        dryRun: flags["dry-run"],
      });
      emit(result, flags, {
        text: () =>
          result.credentials
            .map(
              (credential) =>
                `${credential.action} ${credential.key}` +
                (credential.value ? `=${credential.value}` : "") +
                ` in ${result.store}` +
                (credential.shadowed_by
                  ? ` (warning: ${credential.shadowed_by} still overrides it)`
                  : "")
            )
            .join("\n"),
      });
    });
  },
});
