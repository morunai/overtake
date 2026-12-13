// A miniature Sigstore for tests: a Fulcio-like CA, a certificate transparency log and a Rekor-like
// transparency log, all with fresh keys, and a trust root naming them. It issues the same kind of
// bundle GitHub's attest-build-provenance does (DSSE envelope with an in-toto statement, a
// short-lived certificate with an embedded SCT, a dsse 0.0.1 log entry with an inclusion promise
// and an inclusion proof), so bridge/update-verify.ts runs its production checks on it. The
// certificate's identity is whatever a test asks for. Nothing here touches the network.

import { createHash, generateKeyPairSync, randomBytes, sign, type KeyObject } from 'node:crypto';

// --- DER ---------------------------------------------------------------------------------------
function len(n: number): Buffer {
  if (n < 0x80) return Buffer.from([n]);
  const bytes: number[] = [];
  for (let v = n; v > 0; v >>= 8) bytes.unshift(v & 0xff);
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}
const tlv = (tag: number, ...content: Buffer[]) => {
  const body = Buffer.concat(content);
  return Buffer.concat([Buffer.from([tag]), len(body.length), body]);
};
const seq = (...c: Buffer[]) => tlv(0x30, ...c);
const set = (...c: Buffer[]) => tlv(0x31, ...c);
const octet = (b: Buffer) => tlv(0x04, b);
const utf8 = (s: string) => tlv(0x0c, Buffer.from(s, 'utf8'));
const bool = (v: boolean) => tlv(0x01, Buffer.from([v ? 0xff : 0]));
const bits = (b: Buffer, unused = 0) => tlv(0x03, Buffer.from([unused]), b);
const explicit = (n: number, c: Buffer) => tlv(0xa0 + n, c);
function int(v: number | Buffer): Buffer {
  let hex = typeof v === 'number' ? v.toString(16) : '';
  if (hex.length % 2) hex = '0' + hex;
  let b = typeof v === 'number' ? Buffer.from(hex, 'hex') : v;
  while (b.length > 1 && b[0] === 0 && !(b[1] & 0x80)) b = b.subarray(1);
  if (b[0] & 0x80) b = Buffer.concat([Buffer.from([0]), b]);
  return tlv(0x02, b);
}
function oid(s: string): Buffer {
  const [a, b, ...rest] = s.split('.').map(Number);
  const out = [40 * a + b];
  for (const n of rest) {
    const enc = [n & 0x7f];
    for (let v = n >> 7; v > 0; v >>= 7) enc.unshift((v & 0x7f) | 0x80);
    out.push(...enc);
  }
  return tlv(0x06, Buffer.from(out));
}
function time(d: Date): Buffer {
  const s = d.toISOString().replace(/[-:T]/g, '').slice(2, 14) + 'Z';
  return tlv(0x17, Buffer.from(s, 'ascii'));
}
const name = (o: string, cn: string) => seq(set(seq(oid('2.5.4.10'), utf8(o))), set(seq(oid('2.5.4.3'), utf8(cn))));
const ecdsaSha256 = seq(oid('1.2.840.10045.4.3.2'));
const ext = (id: string, value: Buffer, critical = false) => seq(oid(id), ...(critical ? [bool(true)] : []), octet(value));
const spki = (k: KeyObject) => k.export({ type: 'spki', format: 'der' }) as Buffer;
const sha256 = (b: Buffer | string) => createHash('sha256').update(b).digest();

function certificate(tbs: Buffer, issuerKey: KeyObject): Buffer {
  return seq(tbs, ecdsaSha256, bits(sign('sha256', tbs, issuerKey)));
}

const pem = (der: Buffer) => `-----BEGIN CERTIFICATE-----\n${der.toString('base64').match(/.{1,64}/g)!.join('\n')}\n-----END CERTIFICATE-----\n`;

// --- the services ------------------------------------------------------------------------------
const keyPair = () => generateKeyPairSync('ec', { namedCurve: 'P-256' });

export interface Identity {
  /** owner/name */
  repo: string;
  repoId: string;
  ownerId: string;
  workflow: string;
  ref: string;
  issuer: string;
  runner?: string;
  /** The certificate's SAN, when it should differ from the one the fields above make. */
  san?: string;
}

export const OVERTAKE_IDENTITY = (version: string): Identity => ({
  repo: 'morunai/overtake', repoId: '1467542766', ownerId: '69038704', workflow: '.github/workflows/release.yml',
  ref: `refs/tags/v${version}`, issuer: 'https://token.actions.githubusercontent.com',
});

export class FakeSigstore {
  readonly ca = keyPair();
  readonly ct = keyPair();
  readonly rekor = keyPair();
  readonly caCert: Buffer;
  readonly caName = name('fake.test', 'fake-intermediate');
  readonly start = new Date('2026-01-01T00:00:00Z');

  constructor() {
    const tbs = seq(
      explicit(0, int(2)), int(1), ecdsaSha256, this.caName, seq(time(this.start), time(new Date('2036-01-01T00:00:00Z'))), this.caName,
      spki(this.ca.publicKey),
      explicit(3, seq(
        ext('2.5.29.15', bits(Buffer.from([0x06]), 1), true), // keyCertSign, cRLSign
        ext('2.5.29.19', seq(bool(true)), true),
      )),
    );
    this.caCert = certificate(tbs, this.ca.privateKey);
  }

  /** A trust root in the format of sigstore's trusted_root.json. */
  trustedRoot() {
    const key = (k: KeyObject) => ({ rawBytes: spki(k).toString('base64'), keyDetails: 'PKIX_ECDSA_P256_SHA_256', validFor: { start: this.start.toISOString() } });
    return {
      mediaType: 'application/vnd.dev.sigstore.trustedroot+json;version=0.1',
      tlogs: [{ baseUrl: 'https://rekor.fake.test', hashAlgorithm: 'SHA2_256', publicKey: key(this.rekor.publicKey), logId: { keyId: sha256(spki(this.rekor.publicKey)).toString('base64') } }],
      certificateAuthorities: [{ subject: { organization: 'fake.test', commonName: 'fake-intermediate' }, uri: 'https://fulcio.fake.test', certChain: { certificates: [{ rawBytes: this.caCert.toString('base64') }] }, validFor: { start: this.start.toISOString() } }],
      ctlogs: [{ baseUrl: 'https://ctfe.fake.test', hashAlgorithm: 'SHA2_256', publicKey: key(this.ct.publicKey), logId: { keyId: sha256(spki(this.ct.publicKey)).toString('base64') } }],
      timestampAuthorities: [],
    };
  }

  /** A short-lived signing certificate for `id`, with an SCT from the fake CT log. */
  #leaf(id: Identity, key: KeyObject, at: Date, issuedBy = this.ca.privateKey): Buffer {
    const san = id.san ?? `https://github.com/${id.repo}/${id.workflow}@${id.ref}`;
    const exts = [
      ext('2.5.29.15', bits(Buffer.from([0x80]), 7), true), // digitalSignature
      ext('2.5.29.37', seq(oid('1.3.6.1.5.5.7.3.3'))), // codeSigning
      ext('2.5.29.17', seq(tlv(0x86, Buffer.from(san, 'ascii'))), true),
      ext('1.3.6.1.4.1.57264.1.1', Buffer.from(id.issuer, 'ascii')),
      ext('1.3.6.1.4.1.57264.1.8', utf8(id.issuer)),
      ext('1.3.6.1.4.1.57264.1.9', utf8(san)),
      ext('1.3.6.1.4.1.57264.1.11', utf8(id.runner ?? 'github-hosted')),
      ext('1.3.6.1.4.1.57264.1.12', utf8(`https://github.com/${id.repo}`)),
      ext('1.3.6.1.4.1.57264.1.14', utf8(id.ref)),
      ext('1.3.6.1.4.1.57264.1.15', utf8(id.repoId)),
      ext('1.3.6.1.4.1.57264.1.17', utf8(id.ownerId)),
    ];
    const notBefore = new Date(at.getTime() - 60_000);
    const notAfter = new Date(at.getTime() + 9 * 60_000);
    const serial = randomSerial();
    const tbsWith = (extensions: Buffer[]) => seq(
      explicit(0, int(2)), int(serial), ecdsaSha256, this.caName, seq(time(notBefore), time(notAfter)), seq(),
      spki(key), explicit(3, seq(...extensions)),
    );
    // Embedded SCT (RFC 6962 3.2): signed over the certificate without the SCT extension.
    const preTbs = tbsWith(exts);
    const ts = Buffer.alloc(8);
    ts.writeBigUInt64BE(BigInt(at.getTime()));
    const issuerKeyHash = sha256(spki(this.ca.publicKey));
    const tbsLen = Buffer.alloc(3);
    tbsLen.writeUIntBE(preTbs.length, 0, 3);
    const signed = Buffer.concat([Buffer.from([0, 0]), ts, Buffer.from([0, 1]), issuerKeyHash, tbsLen, preTbs, Buffer.from([0, 0])]);
    const sig = sign('sha256', signed, this.ct.privateKey);
    const sigLen = Buffer.alloc(2);
    sigLen.writeUInt16BE(sig.length);
    const sct = Buffer.concat([Buffer.from([0]), sha256(spki(this.ct.publicKey)), ts, Buffer.from([0, 0]), Buffer.from([4, 3]), sigLen, sig]);
    const item = Buffer.concat([u16(sct.length), sct]);
    const list = Buffer.concat([u16(item.length), item]);
    return certificate(tbsWith([...exts, ext('1.3.6.1.4.1.11129.2.4.2', octet(list))]), issuedBy);
  }

  /** A bundle like attest-build-provenance's for these subjects, signed as `id`. Options break
   *  it in one place for negative tests. */
  attest(subjects: { name: string; sha256: string }[], id: Identity, opts: { at?: Date; untrustedCa?: boolean; predicateType?: string } = {}) {
    const at = opts.at ?? new Date('2026-12-01T12:00:00Z');
    const statement = {
      _type: 'https://in-toto.io/Statement/v1',
      subject: subjects.map((s) => ({ name: s.name, digest: { sha256: s.sha256 } })),
      predicateType: opts.predicateType ?? 'https://slsa.dev/provenance/v1',
      predicate: { buildDefinition: { buildType: 'https://actions.github.io/buildtypes/workflow/v1' } },
    };
    const payload = Buffer.from(JSON.stringify(statement));
    const payloadType = 'application/vnd.in-toto+json';
    const signer = keyPair();
    const pae = Buffer.concat([Buffer.from(`DSSEv1 ${payloadType.length} ${payloadType} ${payload.length} `), payload]);
    const sig = sign('sha256', pae, signer.privateKey);
    const leaf = this.#leaf(id, signer.publicKey, at, opts.untrustedCa ? keyPair().privateKey : undefined);

    const envelopeJson = JSON.stringify({ payload: payload.toString('base64'), payloadType, signatures: [{ keyid: '', sig: sig.toString('base64') }] });
    const body = Buffer.from(JSON.stringify({
      apiVersion: '0.0.1', kind: 'dsse',
      spec: {
        envelopeHash: { algorithm: 'sha256', value: sha256(envelopeJson).toString('hex') },
        payloadHash: { algorithm: 'sha256', value: sha256(payload).toString('hex') },
        signatures: [{ signature: sig.toString('base64'), verifier: Buffer.from(pem(leaf)).toString('base64') }],
      },
    }));
    const logId = sha256(spki(this.rekor.publicKey));
    const integratedTime = Math.floor(at.getTime() / 1000);
    // Inclusion promise: Rekor's signature over the canonical entry.
    const setPayload = `{"body":"${body.toString('base64')}","integratedTime":${integratedTime},"logID":"${logId.toString('hex')}","logIndex":0}`;
    const set = sign('sha256', Buffer.from(setPayload), this.rekor.privateKey);
    // Inclusion proof in a one-entry tree: the root is the leaf hash; a signed checkpoint.
    const root = sha256(Buffer.concat([Buffer.from([0]), body]));
    const note = `rekor.fake.test - 1\n1\n${root.toString('base64')}\n`;
    const noteSig = Buffer.concat([logId.subarray(0, 4), sign('sha256', Buffer.from(note), this.rekor.privateKey)]);
    return {
      mediaType: 'application/vnd.dev.sigstore.bundle.v0.3+json',
      verificationMaterial: {
        certificate: { rawBytes: leaf.toString('base64') },
        tlogEntries: [{
          logIndex: '0', logId: { keyId: logId.toString('base64') }, kindVersion: { kind: 'dsse', version: '0.0.1' },
          integratedTime: String(integratedTime), inclusionPromise: { signedEntryTimestamp: set.toString('base64') },
          inclusionProof: { logIndex: '0', rootHash: root.toString('base64'), treeSize: '1', hashes: [], checkpoint: { envelope: `${note}\n\u2014 rekor.fake.test ${noteSig.toString('base64')}\n` } },
          canonicalizedBody: body.toString('base64'),
        }],
        timestampVerificationData: {},
      },
      dsseEnvelope: { payload: payload.toString('base64'), payloadType, signatures: [{ sig: sig.toString('base64'), keyid: '' }] },
    };
  }
}

function u16(n: number) {
  const b = Buffer.alloc(2);
  b.writeUInt16BE(n);
  return b;
}

function randomSerial(): Buffer {
  const b = randomBytes(16);
  b[0] = (b[0] & 0x7f) | 0x01;
  return b;
}
