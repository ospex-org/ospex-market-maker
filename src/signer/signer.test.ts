import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { signOrder, signStop, type OspexOrder } from '@ospex/rules';
import { KeystoreSigner } from '@ospex/sdk/signers/keystore';
import { bytesToHex, getAddress, keccak256, recoverTypedDataAddress, toBytes, type Address, type Hex } from 'viem';
import { mnemonicToAccount, privateKeyToAddress } from 'viem/accounts';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { SignerRefused, typedDataSigner, unlockSigner } from './index.js';

// The keys these tests use, and nothing else:
// - anvil's published test mnemonic, for a keystore made here and removed here;
// - the signing package's three public fixture keys, each derived from its label as the package's signature
//   vectors say, for the comparison with those frozen signatures only.
// No key is written in this file.
const ANVIL_MNEMONIC = 'test test test test test test test test test test test junk';
const PASSPHRASE = 'made-up passphrase for a test keystore';

interface SignatureCase {
  label: string;
  source: string;
  kind: string;
  signs: string;
  keyLabel?: string;
  signer: Address;
  signature: Hex;
}
interface OrderCase {
  label: string;
  chainId: number;
  matching: Address;
  order: Record<string, string | number>;
}
interface StopCase {
  label: string;
  chainId: number;
  relay: Address;
  account: Address;
  orderHashes: Hex[];
}

const require = createRequire(import.meta.url);
const signatures = require('@ospex/rules/vectors/signatures.json') as {
  provenance: { fixtureKeys: Array<{ label: string; address: Address }>; keyDerivation: string };
  cases: SignatureCase[];
};
const orders = require('@ospex/rules/vectors/orders.json') as { cases: OrderCase[] };
const stops = require('@ospex/rules/vectors/stops.json') as { cases: StopCase[] };

function fixtureKey(label: string): Hex {
  return keccak256(toBytes(label));
}

function anvilKey(index: number): Hex {
  const key = mnemonicToAccount(ANVIL_MNEMONIC, { addressIndex: index }).getHdKey().privateKey;
  if (key === null) throw new Error('the test mnemonic gave no key');
  return bytesToHex(key);
}

function orderOf(c: OrderCase): OspexOrder {
  const o = c.order;
  return {
    account: o.account as Address,
    gameId: BigInt(o.gameId as string),
    scorer: o.scorer as Address,
    lineTicks: o.lineTicks as number,
    positionType: o.positionType as 0 | 1,
    oddsTick: o.oddsTick as number,
    riskAmount: BigInt(o.riskAmount as string),
    nonce: BigInt(o.nonce as string),
    expiry: BigInt(o.expiry as string),
    minFill: BigInt(o.minFill as string),
  };
}

function only<T>(list: T[], pick: (t: T) => boolean, what: string): T {
  const found = list.filter(pick);
  if (found.length !== 1) throw new Error(`expected one ${what}, found ${found.length}`);
  return found[0] as T;
}

const dir = mkdtempSync(join(tmpdir(), 'v3-signer-'));
let fixtureKeystore = '';
let anvilKeystore = '';

beforeAll(async () => {
  fixtureKeystore = join(dir, 'fixture-1.json');
  writeFileSync(fixtureKeystore, await KeystoreSigner.encrypt(fixtureKey('ospex-rules fixture key 1'), PASSPHRASE));
  anvilKeystore = join(dir, 'anvil-2.json');
  writeFileSync(anvilKeystore, await KeystoreSigner.encrypt(anvilKey(2), PASSPHRASE));
}, 60_000);

afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe('the unlocked signer holds only typed data', () => {
  it('its own keys are exactly address and signTypedData, and nothing on it signs a transaction', async () => {
    const account = privateKeyToAddress(anvilKey(2));
    const signer = await unlockSigner(anvilKeystore, PASSPHRASE, account);
    expect(Object.keys(signer).sort()).toEqual(['address', 'signTypedData']);
    expect(Reflect.ownKeys(signer).sort()).toEqual(['address', 'signTypedData']);
    expect(Object.getPrototypeOf(signer)).toBe(Object.prototype);
    expect('signTransaction' in signer).toBe(false);
    expect('getAddress' in signer).toBe(false);
    expect(Object.isFrozen(signer)).toBe(true);
    expect(signer.address).toBe(account);
  });
});

describe('the frozen signatures, through the signer', () => {
  it('the fixture key derived from its label is the fixture account the vectors name', () => {
    const named = only(signatures.provenance.fixtureKeys, (k) => k.label === 'ospex-rules fixture key 1', 'fixture key');
    expect(privateKeyToAddress(fixtureKey('ospex-rules fixture key 1'))).toBe(named.address);
    expect(named.address).toBe('0x2A13666EB43302F5A8A3472FbcEE4F486e751B53');
  });

  it("signs the base order to the vectors' frozen signature, byte for byte", async () => {
    const frozen = only(signatures.cases, (c) => c.source === 'reference' && c.kind === 'order' && c.signs === 'base' && c.keyLabel === 'ospex-rules fixture key 1', 'order case');
    const c = only(orders.cases, (o) => o.label === 'base', 'base order');
    const signer = await unlockSigner(fixtureKeystore, PASSPHRASE, frozen.signer);
    const signature = await signOrder(orderOf(c), c.chainId, c.matching, signer);
    expect(signature).toBe(frozen.signature);
  });

  it("signs a stop to the vectors' frozen signature, byte for byte", async () => {
    const frozen = only(signatures.cases, (c) => c.source === 'reference' && c.kind === 'stop' && c.signs === 'one hash, chain 137' && c.keyLabel === 'ospex-rules fixture key 1', 'stop case');
    const c = only(stops.cases, (s) => s.label === 'one hash, chain 137', 'stop');
    const signer = await unlockSigner(fixtureKeystore, PASSPHRASE, frozen.signer);
    const signature = await signStop(c.account, c.orderHashes, c.chainId, c.relay, signer);
    expect(signature).toBe(frozen.signature);
  });
});

describe('an anvil account signs through the signer', () => {
  it('an order and a stop, each recovering to the account', async () => {
    const account = privateKeyToAddress(anvilKey(2));
    const signer = await unlockSigner(anvilKeystore, PASSPHRASE, account);
    const matching = getAddress('0x00000000000000000000000000000000000a11ce');
    const relay = getAddress('0x00000000000000000000000000000000000b0b00');
    const order: OspexOrder = {
      account,
      gameId: 429n,
      scorer: getAddress('0x00000000000000000000000000000000000005c1'),
      lineTicks: 0,
      positionType: 1,
      oddsTick: 206,
      riskAmount: 100_000n,
      nonce: 1_796_175_959n,
      expiry: 1_796_176_559n,
      minFill: 0n,
    };
    const orderSignature = await signOrder(order, 31337, matching, signer);
    const { ORDER_TYPES, STOP_TYPES } = await import('@ospex/rules');
    expect(
      getAddress(
        await recoverTypedDataAddress({
          domain: { name: 'Ospex', version: '3', chainId: 31337, verifyingContract: matching },
          types: ORDER_TYPES,
          primaryType: 'OspexOrder',
          message: order as unknown as Record<string, unknown>,
          signature: orderSignature,
        }),
      ),
    ).toBe(account);
    const hashes: Hex[] = [keccak256(toBytes('a made-up order hash'))];
    const stopSignature = await signStop(account, hashes, 31337, relay, signer);
    expect(
      getAddress(
        await recoverTypedDataAddress({
          domain: { name: 'Ospex Courier', version: '1', chainId: 31337, verifyingContract: relay },
          types: STOP_TYPES,
          primaryType: 'OspexStop',
          message: { account, orderHashes: hashes },
          signature: stopSignature,
        }),
      ),
    ).toBe(account);
  });
});

describe("the keystore must be the settings' account", () => {
  it('a keystore of another address: refused NOT_THE_ACCOUNT', async () => {
    const other = privateKeyToAddress(anvilKey(3));
    const err = await unlockSigner(anvilKeystore, PASSPHRASE, other).then(
      () => null,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(SignerRefused);
    expect((err as SignerRefused).reason).toBe('NOT_THE_ACCOUNT');
  });

  it('the same keystore with its own address: accepted', async () => {
    const account = privateKeyToAddress(anvilKey(2));
    expect((await unlockSigner(anvilKeystore, PASSPHRASE, account)).address).toBe(account);
  });

  it('the account compared in any case', async () => {
    const account = privateKeyToAddress(anvilKey(2));
    expect((await unlockSigner(anvilKeystore, PASSPHRASE, account.toLowerCase() as Address)).address).toBe(account);
  });

  it('the narrowing alone refuses another address too, and takes its own', async () => {
    const unlocked = KeystoreSigner.fromPrivateKey(anvilKey(2));
    await expect(typedDataSigner(unlocked, privateKeyToAddress(anvilKey(3)))).rejects.toMatchObject({ reason: 'NOT_THE_ACCOUNT' });
    // The control: the same unlocked signer, narrowed to its own address.
    expect((await typedDataSigner(unlocked, privateKeyToAddress(anvilKey(2)))).address).toBe(privateKeyToAddress(anvilKey(2)));
  });
});

describe('a keystore that does not unlock', () => {
  it('a wrong passphrase: refused, and the refusal holds neither passphrase', async () => {
    const err = (await unlockSigner(anvilKeystore, 'made-up wrong passphrase', privateKeyToAddress(anvilKey(2))).catch((e: unknown) => e)) as SignerRefused;
    expect(err.reason).toBe('KEYSTORE_NOT_UNLOCKED');
    expect(err.message).not.toContain('made-up wrong passphrase');
    expect(err.message).not.toContain(PASSPHRASE);
  });

  it('a missing file: refused, without its path', async () => {
    const err = (await unlockSigner(join(dir, 'absent-made-up.json'), PASSPHRASE, privateKeyToAddress(anvilKey(2))).catch((e: unknown) => e)) as SignerRefused;
    expect(err.reason).toBe('KEYSTORE_UNREADABLE');
    expect(err.message).not.toContain('absent-made-up');
  });
});
