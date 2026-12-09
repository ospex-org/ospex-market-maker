import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inspect } from 'node:util';
import { afterAll, describe, expect, it } from 'vitest';

import { loadSettings, parseSettings, SettingsRefused, Url } from './index.js';

// Made-up places. The URLs hold a made-up key, and say so, so a test can prove that none is ever printed.
const MADE_UP_NODE = 'https://made-up-node.invalid/v2/made-up-key-not-a-real-key-7f3a';
const MADE_UP_COURIER = 'https://made-up-courier.invalid/?key=made-up-courier-key-not-real';
const MADE_UP_FEED = 'https://made-up-feed.invalid/made-up-feed-key-not-real';
const ACCOUNT = '0x1111111111111111111111111111111111111111';

function minimal(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    signpost: { entry: 2 },
    nodeUrl: MADE_UP_NODE,
    courierUrl: MADE_UP_COURIER,
    feedUrl: MADE_UP_FEED,
    account: ACCOUNT,
    keystorePath: 'made-up/keystore.json',
    stateDir: 'made-up/state',
    ...extra,
  };
}

function refusal(f: () => unknown): SettingsRefused {
  try {
    f();
  } catch (err) {
    if (err instanceof SettingsRefused) return err;
    throw err;
  }
  throw new Error('expected a refusal, and the settings were accepted');
}

describe('parseSettings: the defaults', () => {
  it('a file with only the places takes the public example for every policy number', () => {
    const s = parseSettings(minimal());
    expect(s.passSeconds).toBe(30);
    expect(s.size).toBe(100_000n);
    expect(s.directionalLimit).toBe(100_000n);
    expect(s.lineThreshold).toBe(1_000_000n);
    expect(s.cap).toBe(50_000_000n);
    expect(s.life).toBe('ten-minutes');
    expect(s.marginBps).toBe(200);
    expect(s.minimumFill).toBe(0n);
    expect(s.reserve).toBe(0n);
    expect(s.stalenessCeilingSeconds).toBeNull();
    expect(s.reportCommand).toBeNull();
    expect(s.approvalReportThreshold).toBe(200_000_000n);
    expect(s.chainId).toBe(137);
    expect(s.signpost).toEqual({ address: '0x6A487d62aA9D803cF465F3d8fcF363d6cEb1602A', entry: 2n, acceptBuilding: false, addresses: {} });
    expect(s.account).toBe(ACCOUNT);
    expect(s.keystorePath).toBe('made-up/keystore.json');
    expect(s.nodeUrl.reveal()).toBe(MADE_UP_NODE);
    expect(s.courierUrl.reveal()).toBe(MADE_UP_COURIER);
    expect(s.feedUrl.reveal()).toBe(MADE_UP_FEED);
  });

  it('every value set by hand is taken as written', () => {
    const s = parseSettings(
      minimal({
        passSeconds: 15,
        size: '0.25',
        directionalLimit: 2,
        lineThreshold: '1.5',
        cap: '50.000001',
        life: 'start',
        marginBps: 0,
        minimumFill: '0.01',
        reserve: '3',
        stalenessCeilingSeconds: 120,
        reportCommand: ['made-up-report', '--once'],
        approvalReportThreshold: '0',
        chainId: 31337,
        signpost: { address: '0x2222222222222222222222222222222222222222', entry: 0, acceptBuilding: true, addresses: { relay: '0x3333333333333333333333333333333333333333' } },
      }),
    );
    expect(s.passSeconds).toBe(15);
    expect(s.size).toBe(250_000n);
    expect(s.directionalLimit).toBe(2_000_000n);
    expect(s.lineThreshold).toBe(1_500_000n);
    expect(s.cap).toBe(50_000_001n);
    expect(s.life).toBe('start');
    expect(s.marginBps).toBe(0);
    expect(s.minimumFill).toBe(10_000n);
    expect(s.reserve).toBe(3_000_000n);
    expect(s.stalenessCeilingSeconds).toBe(120);
    expect(s.reportCommand).toEqual(['made-up-report', '--once']);
    expect(s.approvalReportThreshold).toBe(0n);
    expect(s.chainId).toBe(31337);
    expect(s.signpost).toEqual({ address: '0x2222222222222222222222222222222222222222', entry: 0n, acceptBuilding: true, addresses: { relay: '0x3333333333333333333333333333333333333333' } });
  });

  it('each life the plan allows is accepted, and no other', () => {
    for (const life of ['ten-minutes', 'five-minutes', 'start']) expect(parseSettings(minimal({ life })).life).toBe(life);
    for (const life of ['ten', '10m', 'Start', 5, null]) expect(refusal(() => parseSettings(minimal({ life }))).key).toBe('life');
  });
});

describe('parseSettings: every unknown key is refused', () => {
  it('at the top', () => {
    const r = refusal(() => parseSettings(minimal({ sizee: '0.1' })));
    expect(r.key).toBe('sizee');
    expect(r.why).toBe('is not a known setting');
  });

  it('in the signpost', () => {
    expect(refusal(() => parseSettings(minimal({ signpost: { entry: 2, acceptbuilding: true } }))).key).toBe('signpost.acceptbuilding');
  });

  it('among the addresses', () => {
    expect(refusal(() => parseSettings(minimal({ signpost: { entry: 2, addresses: { courier: ACCOUNT } } }))).key).toBe('signpost.addresses.courier');
  });

  it('a key spelled right beside it is accepted', () => {
    expect(parseSettings(minimal({ size: '0.1', signpost: { entry: 2, acceptBuilding: true, addresses: { matching: ACCOUNT } } })).signpost.addresses).toEqual({ matching: ACCOUNT });
  });
});

describe('parseSettings: the places are required', () => {
  for (const key of ['nodeUrl', 'courierUrl', 'feedUrl', 'account', 'keystorePath', 'stateDir', 'signpost']) {
    it(`without ${key}: refused, naming it`, () => {
      const raw = minimal();
      delete raw[key];
      expect(refusal(() => parseSettings(raw)).key).toBe(key);
    });
  }

  it('without the signpost entry: refused', () => {
    expect(refusal(() => parseSettings(minimal({ signpost: {} }))).key).toBe('signpost.entry');
  });
});

describe('parseSettings: amounts are exact', () => {
  const cases: Array<[unknown, bigint]> = [
    ['0', 0n],
    ['0.000001', 1n],
    ['0.1', 100_000n],
    ['1', 1_000_000n],
    ['123456789012.123456', 123_456_789_012_123_456n],
    [0, 0n],
    [7, 7_000_000n],
  ];
  for (const [written, units] of cases) {
    it(`${JSON.stringify(written)} is ${units} units`, () => {
      expect(parseSettings(minimal({ minimumFill: written })).minimumFill).toBe(units);
    });
  }

  for (const written of ['0.0000001', '-1', '1e3', '.5', '01', ' 1', '1.', 0.1, -1, true, null, '']) {
    it(`${JSON.stringify(written)} is refused`, () => {
      expect(refusal(() => parseSettings(minimal({ minimumFill: written }))).key).toBe('minimumFill');
    });
  }

  it('the size, D, the line threshold and the cap must be above zero; the floor and the reserve may be zero', () => {
    for (const key of ['size', 'directionalLimit', 'lineThreshold', 'cap']) {
      expect(refusal(() => parseSettings(minimal({ [key]: '0' }))).why).toBe('must be above zero');
      expect(parseSettings(minimal({ [key]: '0.000001' }))[key as 'size']).toBe(1n);
    }
    expect(parseSettings(minimal({ minimumFill: '0', reserve: '0' })).reserve).toBe(0n);
  });
});

describe('parseSettings: addresses', () => {
  it('a lower-case address is accepted and checksummed', () => {
    expect(parseSettings(minimal({ account: '0x6a487d62aa9d803cf465f3d8fcf363d6ceb1602a' })).account).toBe('0x6A487d62aA9D803cF465F3d8fcF363d6cEb1602A');
  });

  it('a mixed-case address whose checksum does not match is refused', () => {
    expect(refusal(() => parseSettings(minimal({ account: '0x6A487d62aA9D803cF465F3d8fcF363d6cEb1602a' }))).key).toBe('account');
  });

  it('a short address is refused', () => {
    expect(refusal(() => parseSettings(minimal({ account: '0x1111' }))).key).toBe('account');
  });
});

describe('the URLs are never printed', () => {
  const env = { OSPEX_RPC_URL: 'https://made-up-env-node.invalid/made-up-env-key-not-real' };

  it('the environment gives a URL in place of the file', () => {
    const s = parseSettings(minimal(), env);
    expect(s.nodeUrl.reveal()).toBe('https://made-up-env-node.invalid/made-up-env-key-not-real');
    expect(s.courierUrl.reveal()).toBe(MADE_UP_COURIER);
  });

  it('the settings print without any URL, through String, JSON and inspect', () => {
    const s = parseSettings(minimal(), env);
    const printed = [JSON.stringify(s, (_k, v: unknown) => (typeof v === 'bigint' ? v.toString() : v)), inspect(s, { depth: 10 }), String(s.nodeUrl), `${s.feedUrl}`];
    for (const text of printed) {
      expect(text).not.toContain('made-up-key');
      expect(text).not.toContain('made-up-env-key');
      expect(text).not.toContain('made-up-courier-key');
      expect(text).not.toContain('made-up-feed-key');
      expect(text).not.toContain('.invalid');
    }
    expect(JSON.stringify({ u: s.nodeUrl })).toBe('{"u":"[url hidden]"}');
  });

  it('a refused URL is named, never quoted', () => {
    for (const bad of ['ftp://made-up.invalid/made-up-key-not-real', 'made-up-key-not-real', '']) {
      const r = refusal(() => parseSettings(minimal({ nodeUrl: bad })));
      expect(r.key).toBe('nodeUrl');
      expect(r.message).not.toContain('made-up');
    }
    const r = refusal(() => parseSettings(minimal({ feedUrl: 'not a url, made-up-key-not-real' })));
    expect(r.message).not.toContain('made-up-key');
  });

  it('no refusal quotes a value written in the file', () => {
    const r = refusal(() => parseSettings(minimal({ life: 'made-up-secret-text' })));
    expect(r.message).not.toContain('made-up-secret-text');
    expect(refusal(() => parseSettings(minimal({ account: 'made-up-secret-text' }))).message).not.toContain('made-up-secret-text');
  });

  it('a Url is what it was given, by reveal only', () => {
    const u = new Url('https://made-up.invalid/made-up-key-not-real');
    expect(u.reveal()).toBe('https://made-up.invalid/made-up-key-not-real');
    expect(String(u)).toBe('[url hidden]');
  });
});

// Each way a URL prints, in a test of its own: the node URL from the file, and the one the environment gives in its
// place. Each case first shows the URL it prints is the one in use.
describe('each way a URL prints, alone', () => {
  const env = { OSPEX_RPC_URL: 'https://made-up-env-node.invalid/made-up-env-key-not-real' };
  const inUse = [
    { s: parseSettings(minimal()), url: MADE_UP_NODE, key: 'made-up-key' },
    { s: parseSettings(minimal(), env), url: env.OSPEX_RPC_URL, key: 'made-up-env-key' },
  ];

  it('String and a template give "[url hidden]"', () => {
    for (const { s, url, key } of inUse) {
      expect(s.nodeUrl.reveal()).toBe(url);
      expect(String(s.nodeUrl)).toBe('[url hidden]');
      expect(`${s.nodeUrl}`).toBe('[url hidden]');
      expect(`${s.nodeUrl}`).not.toContain(key);
    }
  });

  it('JSON gives "[url hidden]"', () => {
    for (const { s, url, key } of inUse) {
      expect(s.nodeUrl.reveal()).toBe(url);
      expect(JSON.stringify(s.nodeUrl)).toBe('"[url hidden]"');
      expect(JSON.stringify(s.nodeUrl)).not.toContain(key);
    }
  });

  it('inspect gives "[url hidden]"', () => {
    for (const { s, url, key } of inUse) {
      expect(s.nodeUrl.reveal()).toBe(url);
      expect(inspect(s.nodeUrl)).toBe('[url hidden]');
      expect(inspect(s.nodeUrl)).not.toContain(key);
    }
  });
});

describe('Url.hide: a URL taken out of remote text', () => {
  const u = new Url('https://made-up-user:made-up-pass@made-up-courier.invalid:8443/v9/made-up-key-0123/?token=made-up-token-456&x=1#made-up-frag');

  it('the whole, the host, the user, the password, a path segment, a query name and value and the fragment, in any case', () => {
    const text = [
      'whole: https://made-up-user:made-up-pass@made-up-courier.invalid:8443/v9/made-up-key-0123/?token=made-up-token-456&x=1#made-up-frag',
      'host: made-up-courier.invalid:8443',
      'hostname: MADE-UP-COURIER.INVALID',
      'user: made-up-user, password: made-up-pass',
      'segment: Made-Up-Key-0123',
      'query: token is made-up-token-456',
      'fragment: made-up-frag',
    ].join('\n');
    const out = u.hide(text);
    for (const part of ['made-up-user', 'made-up-pass', 'made-up-courier', 'made-up-key', 'made-up-token', 'made-up-frag']) expect(out.toLowerCase()).not.toContain(part);
    expect(out).toBe(
      [
        'whole: [url hidden]',
        'host: [url hidden]',
        'hostname: [url hidden]',
        'user: [url hidden], password: [url hidden]',
        'segment: [url hidden]',
        'query: [url hidden] is [url hidden]',
        'fragment: [url hidden]',
      ].join('\n'),
    );
  });

  it('a part decoded, and a part as a detail shows it (every other character a "?")', () => {
    const enc = new Url('https://made-up.invalid/made%20up%2Fkey?k=made-up%3Dvalue');
    expect(enc.hide('decoded: made up/key and made-up=value')).toBe('decoded: [url hidden] and [url hidden]');
    expect(enc.hide('as shown: "made up?key" and "made-up?value"')).toBe('as shown: "[url hidden]" and "[url hidden]"');
  });

  it('a part cut short by a detail: its start just before "…" is taken out; the same start elsewhere is not', () => {
    expect(u.hide('code "made-up-key-01…"')).toBe('code "[url hidden]…"');
    expect(u.hide('code "a value that ends in made-up-cou…"')).toBe('code "a value that ends in [url hidden]…"');
    expect(u.hide('made-up-ke in the middle')).toBe('made-up-ke in the middle');
  });

  it('the control: text with no part of the URL comes back as it was, and the port alone is kept', () => {
    const plain = 'HTTP 503 with code "SOMETHING_NEW", 8443 rows of a bound of 2000…';
    expect(u.hide(plain)).toBe(plain);
    expect(new Url('').hide(plain)).toBe(plain);
  });
});

describe('loadSettings', () => {
  const dir = mkdtempSync(join(tmpdir(), 'v3-settings-'));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it('reads YAML from a file', () => {
    const path = join(dir, 'settings.yaml');
    writeFileSync(
      path,
      [
        'size: "0.2"',
        'life: five-minutes',
        'signpost:',
        '  entry: 2',
        '  acceptBuilding: true',
        `nodeUrl: ${MADE_UP_NODE}`,
        `courierUrl: "${MADE_UP_COURIER}"`,
        `feedUrl: ${MADE_UP_FEED}`,
        `account: "${ACCOUNT}"`,
        'keystorePath: made-up/keystore.json',
        'stateDir: made-up/state',
        '',
      ].join('\n'),
    );
    const s = loadSettings(path, {});
    expect(s.size).toBe(200_000n);
    expect(s.life).toBe('five-minutes');
    expect(s.signpost.acceptBuilding).toBe(true);
    expect(s.courierUrl.reveal()).toBe(MADE_UP_COURIER);
  });

  it('a file that cannot be read: refused, without its path', () => {
    const r = refusal(() => loadSettings(join(dir, 'absent-made-up.yaml'), {}));
    expect(r.message).toBe('settings: `(the file)` could not be read (ENOENT)');
  });

  it('a file that is not YAML: refused, without its text', () => {
    const path = join(dir, 'bad.yaml');
    writeFileSync(path, 'nodeUrl: [made-up-key-not-real\n');
    const r = refusal(() => loadSettings(path, {}));
    expect(r.message).toBe('settings: `(the file)` is not valid YAML');
  });
});
