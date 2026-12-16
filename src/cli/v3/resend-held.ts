import { ChainNode, readSet } from '../../chain/index.js';
import { refusalRecord, resendHeld, type ReplayAnswer } from '../../hand/resend-held.js';
import { chainTransport } from '../../hand/transport.js';
import { NODE_BATCH, REQUEST_TIMEOUT_MS } from '../../loop/limits.js';
import { loadSettings } from '../../settings/index.js';

/** What `resend-held` answers: the replay's answer, or the betting set that could not be read. */
export type ReplayRun = ReplayAnswer | { kind: 'noSet'; detail: string };

/**
 * The replay's live wiring, run by hand: the settings, the betting set from the signpost, and the node's hold read and
 * broadcast, given to the replay with the state folder as the refusal's record. It opens no keystore and asks for no
 * passphrase: the replay signs nothing. Unit tests never load this file; the rig runs it built.
 */
export async function resendHeldLive(settingsPath: string): Promise<ReplayRun> {
  const settings = loadSettings(settingsPath);
  const node = new ChainNode({ url: settings.nodeUrl, timeoutMs: REQUEST_TIMEOUT_MS, batchSize: NODE_BATCH });
  const read = await readSet(node, settings);
  if (read.kind !== 'set') return { kind: 'noSet', detail: `${read.kind === 'refused' ? `${read.reason}: ` : ''}${read.detail}` };
  const { readHold, broadcast } = chainTransport(node, read.set, settings.account);
  return resendHeld({ stateDir: settings.stateDir, set: read.set, account: settings.account, transport: { readHold, broadcast }, recordRefusal: refusalRecord(settings.stateDir) });
}

/** The replay's answer in one line: what it sent and the node's answer, or why it sent nothing and the recorded hash or that there is none. */
export function replayLine(answer: ReplayRun): string {
  if (answer.kind === 'noSet') return `resend-held: nothing sent; the betting set: ${answer.detail}`;
  if (answer.kind === 'refused') {
    const record = answer.record?.kind === 'failed' ? `; its record failed: ${answer.record.detail} (${answer.record.code ?? 'no code'})` : '';
    return `resend-held: nothing sent; ${answer.reason} for ${answer.txHash ?? 'hash unavailable'}: ${answer.detail}${record}`;
  }
  const tail = answer.detail === null ? '' : `: ${answer.detail}`;
  return `resend-held: hold ${answer.holdId}, operation ${answer.n}, ${answer.txHash} sent again from its kept bytes; the node's answer: ${answer.broadcast}${tail}`;
}

/** An answer the node accepted exits 0; anything else, 1. */
export function replayExitCode(answer: ReplayRun): number {
  return answer.kind === 'sent' && answer.broadcast === 'accepted' ? 0 : 1;
}
