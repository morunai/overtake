// A small storefront framework, shaped like the big ones: controllers return result objects,
// plugins run after a controller and may change its result, a form key guards every write, and
// a logger keeps what went wrong. The demo bugs sit in the seams between these parts, where
// real shops have theirs.

import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const shopRoot = fileURLToPath(new URL('..', import.meta.url));

// ---------------------------------------------------------------------------
// Results

export class JsonResult {
  constructor(data, status = 200) {
    this.data = data;
    this.status = status;
  }
}

export class RedirectResult {
  constructor(url) {
    this.url = url;
  }
}

/** A PHP-style argument type check, as typed plugin signatures do. */
export function expectType(value, Type, where) {
  if (value instanceof Type) return;
  const given = value === null ? 'null' : value?.constructor?.name ?? typeof value;
  throw new TypeError(`${where} must be of type ${Type.name}, ${given} given`);
}

// ---------------------------------------------------------------------------
// Plugins: functions that run after a controller and may change its result.

const plugins = new Map();

export function addPlugin(controller, p) {
  if (!plugins.has(controller)) plugins.set(controller, []);
  plugins.get(controller).push(p);
}

export async function dispatch(name, controller, ctx) {
  let result = await controller(ctx);
  for (const p of plugins.get(name) ?? []) result = await p.afterExecute(ctx, result);
  return result;
}

// ---------------------------------------------------------------------------
// Form keys: one per session, sent with every form; replaced on sign-in and when it expires.

export const FORM_KEY_TTL = Math.max(1, Number(process.env.FORM_KEY_TTL_MIN || 20)) * 60_000;
const key = () => randomBytes(8).toString('base64url');

export function issueFormKey(s, why) {
  if (s.fk) s.prevFk = { value: s.fk, why, at: Date.now(), issuedAt: s.fkAt };
  s.fk = key();
  s.fkAt = Date.now();
}

/** Replace the session's key if it is too old (on any request, before the controller runs). */
export function refreshFormKey(s) {
  if (!s.fk) issueFormKey(s, 'new');
  else if (Date.now() - s.fkAt > FORM_KEY_TTL) issueFormKey(s, 'expired');
}

const short = (v) => (v ? `${String(v).slice(0, 4)}…` : '(none)');

/** Null when the key is good; otherwise why not, for the log. */
export function checkFormKey(s, sent) {
  if (sent && sent === s.fk) return null;
  if (!sent) return { reason: 'missing', detail: {} };
  const p = s.prevFk;
  if (p && sent === p.value) {
    const age = Math.round((p.at - p.issuedAt) / 60_000);
    return p.why === 'expired'
      ? { reason: 'expired', detail: { sent: short(sent), issuedMinutesAgo: age, ttlMinutes: FORM_KEY_TTL / 60_000 } }
      : { reason: `replaced (${p.why})`, detail: { sent: short(sent), current: short(s.fk) } };
  }
  return { reason: 'mismatch', detail: { sent: short(sent), current: short(s.fk) } };
}

// ---------------------------------------------------------------------------
// Logger: a ring per session (what /admin/logs shows that visitor) and one line per entry on
// stdout. Stack traces are trimmed to the shop's own files, with paths relative to the shop.

const RING = 300;
let seq = 0;

export function cleanStack(err) {
  return String(err?.stack ?? err)
    .split('\n')
    .filter((l, i) => i === 0 || (l.includes(shopRoot) && !l.includes('node:')))
    .map((l) => l.replaceAll(`file://${shopRoot}`, '').replaceAll(shopRoot, ''))
    .slice(0, 8)
    .join('\n');
}

export function logger(s, base = {}) {
  const write = (level, message, context = {}, err = null) => {
    const e = { seq: ++seq, at: new Date().toISOString(), channel: 'fernway', level, message, context: { ...base, ...context }, ...(err ? { stack: cleanStack(err) } : {}) };
    s.log.push(e);
    if (s.log.length > RING) s.log.splice(0, s.log.length - RING);
    const ctx = JSON.stringify({ ...e.context, session: s.id.slice(0, 6) });
    if (!process.env.FERNWAY_QUIET) process.stdout.write(`[${e.at}] ${e.channel}.${level}: ${message} ${ctx}\n`);
    return e;
  };
  return {
    info: (m, c) => write('INFO', m, c),
    warning: (m, c) => write('WARNING', m, c),
    error: (m, c, err) => write('ERROR', m, c, err),
    critical: (m, c, err) => write('CRITICAL', m, c, err),
  };
}
