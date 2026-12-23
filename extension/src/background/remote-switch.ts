// Remote handoff: the person's switch, their paired phones, and the pairing code. All of it is
// set in the overview and kept in chrome.storage.local; the broker only gets a copy to work with,
// so nothing an agent can write on the computer's disk turns it on or adds a phone.

import type { ExtensionToBroker, RemoteDevice, RemoteWaiting } from '../../../shared/protocol.ts';

export const REMOTE_KEY = 'remoteHandoff';
export const REMOTE_PORT = 8790;
const PAIR_MS = 120_000;
const MAX_DEVICES = 10;

interface Stored { on: boolean; port: number; publicUrl: string | null; devices: RemoteDevice[] }

/** For the overview. Null when the broker cannot do it. */
export interface RemoteState {
  on: boolean;
  listening: boolean;
  port: number;
  error: string | null;
  publicUrl: string | null;
  devices: { id: string; name: string }[];
  pairing: { code: string; until: number } | null;
  /** How the last pairing ended. */
  paired: 'paired' | 'expired' | 'tries' | null;
}

export interface RemoteSwitchDeps {
  send(msg: ExtensionToBroker): void;
  changed(): void;
  waiting(): RemoteWaiting[];
  off(): Promise<void>;
}

/** An https origin, null for none. Throws when it is something else. */
export function parsePublicUrl(v: unknown): string | null {
  const t = typeof v === 'string' ? v.trim() : '';
  if (!t) return null;
  let u: URL;
  try {
    u = new URL(/^[a-z]+:\/\//i.test(t) ? t : `https://${t}`);
  } catch {
    throw new Error('That is not an address.');
  }
  if (u.protocol !== 'https:') throw new Error('The address must start with https://.');
  if (!u.hostname.endsWith('.ts.net')) throw new Error('Enter the address that tailscale serve prints. It ends in .ts.net.');
  return u.origin;
}

function newCode(): string {
  // 8 digits without bias: the few values above the last whole range are drawn again.
  for (;;) {
    const n = crypto.getRandomValues(new Uint32Array(1))[0];
    if (n < 4_200_000_000) return String(n % 100_000_000).padStart(8, '0');
  }
}

export class RemoteSwitch {
  #deps: RemoteSwitchDeps;
  #stored: Stored = { on: false, port: REMOTE_PORT, publicUrl: null, devices: [] };
  #loaded: Promise<void>;
  #broker = false;
  #listening = false;
  #port = 0;
  #error: string | null = null;
  #pairing: { code: string; until: number } | null = null;
  #paired: RemoteState['paired'] = null;
  #lastWaiting = '';

  constructor(deps: RemoteSwitchDeps) {
    this.#deps = deps;
    this.#loaded = chrome.storage.local.get(REMOTE_KEY).then((r) => {
      const v = r[REMOTE_KEY] as Partial<Stored> | undefined;
      if (v) this.#stored = { on: v.on === true, port: Number(v.port) || REMOTE_PORT, publicUrl: v.publicUrl ?? null, devices: Array.isArray(v.devices) ? v.devices : [] };
    }).catch(() => {});
  }

  state(): RemoteState | null {
    if (!this.#broker) return null;
    const { on, port, publicUrl, devices } = this.#stored;
    return { on, listening: this.#listening, port: this.#port || port, error: this.#error, publicUrl, devices: devices.map(({ id, name }) => ({ id, name })), pairing: this.#pairing, paired: this.#paired };
  }

  /** A phone can take a handoff right now. */
  ready(): boolean {
    return this.#broker && this.#listening && this.#stored.devices.length > 0;
  }

  /** A broker connected (and can serve the page), or went away. */
  async connected(able: boolean) {
    this.#broker = able;
    this.#listening = false;
    this.#error = null;
    this.#pairing = null;
    this.#lastWaiting = '';
    if (!able) return;
    await this.#loaded;
    this.#configure();
    this.#deps.changed();
  }

  #configure() {
    if (!this.#broker) return;
    const { on, port, publicUrl, devices } = this.#stored;
    this.#deps.send({ t: 'remoteConfig', config: on ? { port, publicUrl, devices } : null });
    this.waiting();
  }

  /** Tell the broker which Spaces wait, when that changed. */
  waiting() {
    if (!this.#broker) return;
    const spaces = this.#stored.on ? this.#deps.waiting() : [];
    const text = JSON.stringify(spaces);
    if (text === (this.#lastWaiting || '[]')) return;
    this.#lastWaiting = text;
    this.#deps.send({ t: 'remoteWaiting', spaces });
  }

  async #save(change: Partial<Stored>) {
    this.#stored = { ...this.#stored, ...change };
    this.#configure();
    this.#deps.changed();
    await chrome.storage.local.set({ [REMOTE_KEY]: this.#stored });
  }

  /** From the overview page only. */
  async request(r: unknown) {
    await this.#loaded;
    const q = (r && typeof r === 'object' ? r : {}) as Record<string, unknown>;
    if (!this.#broker) throw new Error('The local bridge is not connected.');
    switch (q.action) {
      case 'switch':
        if (q.on !== true) {
          this.#stopPairing();
          await this.#deps.off();
        }
        this.#paired = null;
        return this.#save({ on: q.on === true, ...(Number.isInteger(q.port) ? { port: q.port as number } : {}) });
      case 'address':
        return this.#save({ publicUrl: parsePublicUrl(q.url) });
      case 'pair':
        if (!this.#listening) throw new Error('Turn it on first.');
        if (this.#stored.devices.length >= MAX_DEVICES) throw new Error('Remove a phone first.');
        this.#paired = null;
        this.#pairing = { code: newCode(), until: Date.now() + PAIR_MS };
        this.#deps.send({ t: 'remotePair', code: this.#pairing.code, ttlMs: PAIR_MS });
        return this.#deps.changed();
      case 'cancel':
        this.#stopPairing();
        return this.#deps.changed();
      case 'remove':
        return this.#save({ devices: this.#stored.devices.filter((d) => d.id !== q.id) });
    }
    throw new Error('Unknown request.');
  }

  #stopPairing() {
    if (this.#pairing) this.#deps.send({ t: 'remotePair', code: null, ttlMs: 0 });
    this.#pairing = null;
  }

  async paired(device: RemoteDevice) {
    if (!this.#pairing) return this.#configure(); // cancelled in the same moment: the broker forgets it
    await this.#save({ devices: [...this.#stored.devices, { id: device.id, hash: device.hash, name: String(device.name).slice(0, 40) }] });
  }

  pairingOver(reason: 'paired' | 'expired' | 'tries') {
    if (!this.#pairing) return;
    this.#pairing = null;
    this.#paired = reason;
    this.#deps.changed();
  }

  status(s: { listening: boolean; port: number; error?: string }) {
    this.#listening = s.listening;
    this.#port = s.port;
    this.#error = s.error ?? null;
    this.#deps.changed();
  }
}
