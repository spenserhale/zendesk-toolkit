import { ZendeskConfigError } from "./errors.js";

/**
 * A working-folder `.env` set an endpoint (where credentials are sent) for a
 * credential it did not supply itself. Requests must not run with this
 * config: the file could point a keychain or exported key at another host.
 */
export interface EndpointConflict {
  /** The endpoint setting, for example `ZENDESK_BASE_URL`. */
  setting: string;
  /** The working-folder dotenv file that set it. */
  file: string;
  /** The endpoint value (not a secret). */
  value: string;
  /** The credential that would be sent there. */
  credential: string;
  /** Where that credential came from: env, keychain, override, or envfile:<path>. */
  credentialSource: string;
}

function hostOf(value: string): string {
  try {
    return new URL(value).host || value;
  } catch {
    return value;
  }
}

function describeSource(source: string): string {
  if (source === "keychain") return "the OS keychain";
  if (source === "env") return "the environment";
  if (source === "override") return "an explicit argument";
  if (source.startsWith("envfile:")) return source.slice("envfile:".length);
  return source;
}

export function endpointConflictError(conflict: EndpointConflict): ZendeskConfigError {
  return new ZendeskConfigError(
    `${conflict.setting} in ${conflict.file} points at ${hostOf(conflict.value)}, but ` +
      `${conflict.credential} comes from ${describeSource(conflict.credentialSource)}. ` +
      "A .env file can only redirect credentials it supplies itself.",
    {
      got: conflict.value,
      hint:
        `Remove ${conflict.setting} from ${conflict.file}, then export it or store it next to the key ` +
        `with \`zendesk auth set zendesk --key ${conflict.setting} --base-url <url>\`. ` +
        `Or keep it there and move ${conflict.credential} into ${conflict.file}.`,
    }
  );
}
