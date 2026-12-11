import { ChainNode, readSet } from '../../chain/index.js';
import { cancelHeld, type HandAnswer } from '../../hand/cancel-held.js';
import { chainTransport } from '../../hand/transport.js';
import { NODE_BATCH, REQUEST_TIMEOUT_MS } from '../../loop/limits.js';
import { loadSettings } from '../../settings/index.js';
import { unlockHandSigner } from '../../signer/hand.js';
import { keystorePassphrase } from './passphrase.js';

/**
 * The hand step's live wiring, run by hand: the settings, the betting set from the signpost, the keystore's attended
 * signer, and the node as the transport, given to the shared hand step. Tests never load this file; they give the
 * hand step Anvil's public account and the local chain.
 */
export async function cancelHeldLive(settingsPath: string): Promise<HandAnswer | { kind: 'noSet'; detail: string }> {
  const settings = loadSettings(settingsPath);
  const node = new ChainNode({ url: settings.nodeUrl, timeoutMs: REQUEST_TIMEOUT_MS, batchSize: NODE_BATCH });
  const read = await readSet(node, settings);
  if (read.kind !== 'set') return { kind: 'noSet', detail: `${read.kind === 'refused' ? `${read.reason}: ` : ''}${read.detail}` };
  const signer = await unlockHandSigner(settings.keystorePath, await keystorePassphrase(), settings.account);
  return cancelHeld({ stateDir: settings.stateDir, set: read.set, account: settings.account, signer, transport: chainTransport(node, read.set, settings.account) });
}

/** The hand step's answer in one line. */
export function handLine(answer: HandAnswer | { kind: 'noSet'; detail: string }): string {
  if (answer.kind === 'noSet') return `cancel-held: nothing sent; the betting set: ${answer.detail}`;
  if (answer.kind === 'refused') return `cancel-held: nothing sent; ${answer.reason}: ${answer.detail}`;
  const tail = answer.detail === null ? '' : `: ${answer.detail}`;
  return `cancel-held: hold ${answer.holdId}, operation ${answer.n}, ${answer.txHash} recorded, then sent; the node's answer: ${answer.broadcast}${tail}`;
}

/** An answer the node accepted exits 0; anything else, 1. */
export function handExitCode(answer: HandAnswer | { kind: 'noSet'; detail: string }): number {
  return answer.kind === 'sent' && answer.broadcast === 'accepted' ? 0 : 1;
}
