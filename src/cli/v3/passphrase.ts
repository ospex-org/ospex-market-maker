import { defaultPromptPassphrase } from '../run.js';

/** The environment's name for the keystore's passphrase, as v2's `run --live` reads it. */
export const PASSPHRASE_ENV = 'OSPEX_KEYSTORE_PASSPHRASE';

/** Why there is no passphrase: the environment gives none and the prompt could not be shown or was cancelled. */
export class PassphraseRefused extends Error {
  constructor(detail: string) {
    super(`the keystore's passphrase: ${detail}. Set ${PASSPHRASE_ENV} in the environment to unlock without a terminal.`);
    this.name = 'PassphraseRefused';
  }
}

/** The passphrase from the environment where it is set and not empty; else from a prompt on the terminal, as v2's `run --live`. */
export async function keystorePassphrase(env: NodeJS.ProcessEnv = process.env, prompt: () => Promise<string> = defaultPromptPassphrase): Promise<string> {
  const fromEnv = env[PASSPHRASE_ENV];
  if (fromEnv !== undefined && fromEnv.length > 0) return fromEnv;
  try {
    return await prompt();
  } catch (err) {
    throw new PassphraseRefused(err instanceof Error ? err.message : 'no answer');
  }
}
