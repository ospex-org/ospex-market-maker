/**
 * The attended transaction signer, for the hand step's command alone: never reachable from the loop, whose signer
 * signs typed data only. It is one unlocked keystore signer narrowed to its address and `signTransaction`, the
 * address checked against the settings' account by the typed-data signer's own check.
 */

import { resolve } from 'node:path';
import { OspexSignerResolutionError, type SignTransactionArgs } from '@ospex/sdk';
import { KeystoreSigner } from '@ospex/sdk/signers/keystore';
import type { Address, Hex } from 'viem';

import { SignerRefused, typedDataSigner } from './index.js';

/** A signer of one kind of thing: transactions, for the hand step. */
export interface HandSigner {
  readonly address: Address;
  signTransaction(tx: SignTransactionArgs): Promise<Hex>;
}

/** The hand step's signer from one unlocked keystore signer, refused unless it unlocks the settings' account. */
export async function handSigner(unlocked: KeystoreSigner, account: Address): Promise<HandSigner> {
  const { address } = await typedDataSigner(unlocked, account);
  const signTransaction = (tx: SignTransactionArgs): Promise<Hex> => unlocked.signTransaction(tx);
  return Object.freeze({ address, signTransaction });
}

/**
 * The hand step's signer from the keystore file and the passphrase given, with no other source of a passphrase read.
 * Refused as the loop's signer is: a file that cannot be read, a passphrase that does not unlock it, or another
 * account. No refusal carries the passphrase or anything read from the file.
 */
export async function unlockHandSigner(keystorePath: string, passphrase: string, account: Address): Promise<HandSigner> {
  let unlocked: KeystoreSigner;
  try {
    unlocked = await KeystoreSigner.fromKeystoreFile({ keystorePath: resolve(keystorePath), passphrase, readEnv: false });
  } catch (err) {
    const reason = err instanceof OspexSignerResolutionError ? err.reason : null;
    if (reason === 'keystore_not_found') throw new SignerRefused('KEYSTORE_UNREADABLE', `the keystore file could not be read (${reason})`);
    throw new SignerRefused('KEYSTORE_NOT_UNLOCKED', `the keystore did not unlock with the passphrase given (${reason ?? 'no reason given'})`);
  }
  return handSigner(unlocked, account);
}
