/**
 * The v3 signer: the SDK's keystore signer, unlocked once and narrowed to typed
 * data. What the rest of the maker holds is an object with exactly two keys,
 * `address` and `signTypedData`; nothing reachable from it signs a
 * transaction. The address is read once at unlock, and the keystore signer's
 * method is called through a closure bound to that signer, never handed out.
 */

import { readFileSync } from 'node:fs';
import type { TypedDataArgs, TypedDataSigner } from '@ospex/rules';
import type { SignTypedDataArgs } from '@ospex/sdk';
import { KeystoreSigner } from '@ospex/sdk/signers/keystore';
import { getAddress, type Address, type Hex } from 'viem';

export type SignerRefusal = 'KEYSTORE_UNREADABLE' | 'KEYSTORE_NOT_UNLOCKED' | 'NOT_THE_ACCOUNT';

export class SignerRefused extends Error {
  constructor(
    readonly reason: SignerRefusal,
    detail: string,
  ) {
    super(`signer: ${reason}: ${detail}`);
    this.name = 'SignerRefused';
  }
}

/** The narrowed form of one unlocked keystore signer, its address the settings' account. */
export async function typedDataSigner(unlocked: KeystoreSigner, account: Address): Promise<TypedDataSigner> {
  const address = getAddress(await unlocked.getAddress());
  if (address !== getAddress(account)) {
    throw new SignerRefused('NOT_THE_ACCOUNT', `the keystore unlocks ${address}, and the settings' account is ${getAddress(account)}`);
  }
  const signTypedData = (args: TypedDataArgs): Promise<Hex> => unlocked.signTypedData(args as SignTypedDataArgs);
  return Object.freeze({ address, signTypedData });
}

/**
 * Unlocks the keystore at `keystorePath` with `passphrase` and returns its typed-data signer. Refused when the file
 * cannot be read, the passphrase does not unlock it, or it unlocks an address that is not `account`. No refusal
 * carries the passphrase or anything read from the file.
 */
export async function unlockSigner(keystorePath: string, passphrase: string, account: Address): Promise<TypedDataSigner> {
  let json: string;
  try {
    json = readFileSync(keystorePath, 'utf8');
  } catch (err) {
    const code = (err as { code?: unknown }).code;
    throw new SignerRefused('KEYSTORE_UNREADABLE', `the keystore file could not be read (${typeof code === 'string' ? code : 'unreadable'})`);
  }
  let unlocked: KeystoreSigner;
  try {
    unlocked = await KeystoreSigner.unlock(json, passphrase);
  } catch {
    throw new SignerRefused('KEYSTORE_NOT_UNLOCKED', 'the keystore did not unlock with the passphrase given');
  }
  return typedDataSigner(unlocked, account);
}
