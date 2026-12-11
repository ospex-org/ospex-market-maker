import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { KeystoreSigner } from '@ospex/sdk/signers/keystore';
import { bytesToHex, getAddress, recoverTransactionAddress, type Hex } from 'viem';
import { mnemonicToAccount } from 'viem/accounts';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { unlockHandSigner } from './hand.js';
import { SignerRefused } from './index.js';

// The one key these tests use: anvil's published test mnemonic, for a keystore made here and removed here. No key is
// written in this file.
const ANVIL_MNEMONIC = 'test test test test test test test test test test test junk';
const PASSPHRASE = 'made-up passphrase for a hand-step test keystore';
const INDEX = 3;
const ACCOUNT = getAddress(mnemonicToAccount(ANVIL_MNEMONIC, { addressIndex: INDEX }).address);
const OTHER = getAddress(mnemonicToAccount(ANVIL_MNEMONIC, { addressIndex: INDEX + 1 }).address);

let dir: string;
let keystore: string;
beforeAll(async () => {
  const key = mnemonicToAccount(ANVIL_MNEMONIC, { addressIndex: INDEX }).getHdKey().privateKey;
  if (key === null) throw new Error('the test mnemonic gave no key');
  dir = mkdtempSync(join(tmpdir(), 'hand-signer-'));
  keystore = join(dir, 'made-up-keystore.json');
  writeFileSync(keystore, await KeystoreSigner.encrypt(bytesToHex(key), PASSPHRASE));
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

function refusal(e: unknown): SignerRefused {
  if (!(e instanceof SignerRefused)) throw new Error('not a refusal');
  return e;
}

describe('the hand step signer', () => {
  it('unlocks the account: its own keys are exactly address and signTransaction, and its transaction recovers to the account', async () => {
    const signer = await unlockHandSigner(keystore, PASSPHRASE, ACCOUNT);
    expect(Reflect.ownKeys(signer).sort()).toEqual(['address', 'signTransaction']);
    expect('signTypedData' in signer).toBe(false);
    expect(Object.isFrozen(signer)).toBe(true);
    expect(signer.address).toBe(ACCOUNT);
    const raw: Hex = await signer.signTransaction({ type: 'eip1559', chainId: 31337, to: OTHER, data: '0x', value: 0n, nonce: 0, gas: 21_000n, maxFeePerGas: 2n, maxPriorityFeePerGas: 1n });
    expect(await recoverTransactionAddress({ serializedTransaction: raw as `0x02${string}` })).toBe(ACCOUNT);
  });

  it('refuses a passphrase that does not unlock it, and the refusal does not carry the passphrase', async () => {
    const wrong = 'made-up wrong passphrase';
    const e = refusal(await unlockHandSigner(keystore, wrong, ACCOUNT).catch((x: unknown) => x));
    expect(e.reason).toBe('KEYSTORE_NOT_UNLOCKED');
    expect(e.message.includes(wrong)).toBe(false);
  });

  it('refuses a keystore file that is not there', async () => {
    expect(refusal(await unlockHandSigner(join(dir, 'absent.json'), PASSPHRASE, ACCOUNT).catch((x: unknown) => x)).reason).toBe('KEYSTORE_UNREADABLE');
  });

  it('refuses a keystore that unlocks another account than the settings name', async () => {
    expect(refusal(await unlockHandSigner(keystore, PASSPHRASE, OTHER).catch((x: unknown) => x)).reason).toBe('NOT_THE_ACCOUNT');
  });
});
