// Verifies that a release tarball was built by this repository's release workflow, from a
// release tag, before anything in it is unpacked (docs/auto-update.md).
//
// The proof is the GitHub artifact attestation of the tarball: a Sigstore bundle holding an
// in-toto statement (SLSA build provenance) whose subject is the tarball's SHA-256, signed with
// a short-lived Fulcio certificate issued to the workflow run, and logged in Rekor. The
// verification uses sigstore-js (@sigstore/verify) with the Sigstore public-good trust root
// pinned in sigstore-trusted-root.json: the broker never fetches trust material, so the only
// network requests of an update are to GitHub. A new trust root arrives with a release.

import { bundleFromJSON } from '@sigstore/bundle';
import { TrustedRoot } from '@sigstore/protobuf-specs';
import { Verifier, toSignedEntity, toTrustMaterial } from '@sigstore/verify';
import type { ObjectIdentifierValuePair } from '@sigstore/protobuf-specs';
import publicGoodRoot from './sigstore-trusted-root.json' with { type: 'json' };
import { RELEASE_SOURCE, ManifestError, checkRelease, sha256, tagOf, tarballName } from './release.ts';
import type { ReleaseManifest } from './release.ts';
import { readTarGzAsync } from './tar.ts';
import { parseVersion } from '../shared/version.ts';

export const GITHUB_ACTIONS_ISSUER = 'https://token.actions.githubusercontent.com';
const IN_TOTO_PAYLOAD_TYPE = 'application/vnd.in-toto+json';
const IN_TOTO_STATEMENT_V1 = 'https://in-toto.io/Statement/v1';
const SLSA_PROVENANCE_V1 = 'https://slsa.dev/provenance/v1';

// Fulcio certificate extensions (https://github.com/sigstore/fulcio/blob/main/docs/oid-info.md).
const OID = {
  sourceRepositoryUri: '1.3.6.1.4.1.57264.1.12',
  sourceRepositoryRef: '1.3.6.1.4.1.57264.1.14',
  sourceRepositoryId: '1.3.6.1.4.1.57264.1.15',
  sourceRepositoryOwnerId: '1.3.6.1.4.1.57264.1.17',
  runnerEnvironment: '1.3.6.1.4.1.57264.1.11',
};

export interface AttestationPolicy {
  /** owner/name */
  repo: string;
  /** Numeric GitHub ids, as strings: they survive renames and do not transfer to a new repository. */
  repoId: string;
  ownerId: string;
  /** Path of the workflow file in the repository, e.g. .github/workflows/release.yml */
  workflow: string;
  /** The git ref the workflow ran on, e.g. refs/tags/v0.2.0 */
  ref: string;
  /** The attested file: its name and SHA-256 (hex). */
  subjectName: string;
  sha256: string;
}

export class AttestationError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = 'AttestationError';
    this.code = code;
  }
}

// Fulcio v2 extensions hold a DER UTF8String; the policy compares those bytes exactly.
function utf8Der(s: string): Buffer {
  const body = Buffer.from(s, 'utf8');
  if (body.length > 0xffff) throw new Error('value too long');
  const len = body.length < 0x80 ? [body.length] : body.length < 0x100 ? [0x81, body.length] : [0x82, body.length >> 8, body.length & 0xff];
  return Buffer.concat([Buffer.from([0x0c, ...len]), body]);
}

const oid = (id: string, value: string): ObjectIdentifierValuePair => ({ oid: { id: id.split('.').map(Number) }, value: utf8Der(value) });

let defaultVerifier: Verifier | null = null;
function verifierFor(trustedRoot?: unknown): Verifier {
  if (!trustedRoot && defaultVerifier) return defaultVerifier;
  // Thresholds are sigstore-js defaults, spelled out: one transparency log entry, one SCT from a
  // certificate transparency log, one verified timestamp.
  const v = new Verifier(toTrustMaterial(TrustedRoot.fromJSON(trustedRoot ?? publicGoodRoot)), { tlogThreshold: 1, ctlogThreshold: 1, timestampThreshold: 1 });
  if (!trustedRoot) defaultVerifier = v;
  return v;
}

/** Throws AttestationError unless `bundleJson` is a valid Sigstore bundle, signed by a GitHub
 *  Actions run of `policy.workflow` in `policy.repo` on `policy.ref`, attesting SLSA build
 *  provenance for a file named `policy.subjectName` with SHA-256 `policy.sha256`. */
export function verifyAttestation(bundleJson: unknown, policy: AttestationPolicy, trustedRoot?: unknown): void {
  if (!/^[0-9a-f]{64}$/.test(policy.sha256)) throw new AttestationError('BAD_DIGEST', 'the artifact digest is not a SHA-256 hex string');
  let bundle: ReturnType<typeof bundleFromJSON>;
  try {
    bundle = bundleFromJSON(bundleJson);
  } catch (e) {
    throw new AttestationError('BAD_BUNDLE', `not a valid Sigstore bundle: ${(e as Error).message}`);
  }
  if (bundle.content.$case !== 'dsseEnvelope') throw new AttestationError('BAD_BUNDLE', 'the bundle does not hold an attestation (DSSE envelope)');
  const env = bundle.content.dsseEnvelope;
  if (env.payloadType !== IN_TOTO_PAYLOAD_TYPE) throw new AttestationError('BAD_STATEMENT', `unexpected payload type ${env.payloadType}`);

  // Signature, certificate chain to the pinned Fulcio CA, SCT, transparency log inclusion and
  // timestamp, then the signer's identity.
  const identity = `https://github.com/${policy.repo}/${policy.workflow}@${policy.ref}`;
  let signerIdentity: string | undefined;
  try {
    // @sigstore/verify matches the SAN with String.prototype.match, so a plain string would be an
    // unanchored pattern with wildcard dots: pass an escaped, anchored one, and compare the
    // signer's SAN literally below as well.
    const signer = verifierFor(trustedRoot).verify(toSignedEntity(bundle), {
      subjectAlternativeName: new RegExp(`^${identity.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')}$`),
      extensions: { issuer: GITHUB_ACTIONS_ISSUER },
      oids: [
        oid(OID.sourceRepositoryUri, `https://github.com/${policy.repo}`),
        oid(OID.sourceRepositoryRef, policy.ref),
        oid(OID.sourceRepositoryId, policy.repoId),
        oid(OID.sourceRepositoryOwnerId, policy.ownerId),
        oid(OID.runnerEnvironment, 'github-hosted'),
      ],
    });
    signerIdentity = signer.identity?.subjectAlternativeName;
  } catch (e) {
    const err = e as Error & { code?: string };
    throw new AttestationError(err.code === 'UNTRUSTED_SIGNER_ERROR' || err.name === 'PolicyError' ? 'WRONG_SIGNER' : 'SIGNATURE_INVALID',
      `${err.message}${err.cause instanceof Error ? ` (${err.cause.message})` : ''}`);
  }
  if (signerIdentity !== identity) throw new AttestationError('WRONG_SIGNER', `certificate identity ${String(signerIdentity)} is not ${identity}`);

  // The signed statement must name this artifact by its digest.
  let statement: { _type?: unknown; predicateType?: unknown; subject?: unknown };
  try {
    statement = JSON.parse(Buffer.from(env.payload).toString('utf8'));
  } catch {
    throw new AttestationError('BAD_STATEMENT', 'the attestation payload is not JSON');
  }
  if (statement._type !== IN_TOTO_STATEMENT_V1) throw new AttestationError('BAD_STATEMENT', 'the attestation is not an in-toto v1 statement');
  if (statement.predicateType !== SLSA_PROVENANCE_V1) throw new AttestationError('BAD_STATEMENT', `unexpected predicate type ${String(statement.predicateType)}`);
  const subjects = Array.isArray(statement.subject) ? (statement.subject as { name?: unknown; digest?: { sha256?: unknown } }[]) : [];
  const match = subjects.find((s) => s && s.name === policy.subjectName);
  if (!match) throw new AttestationError('DIGEST_MISMATCH', `the attestation does not name ${policy.subjectName}`);
  if (match.digest?.sha256 !== policy.sha256) throw new AttestationError('DIGEST_MISMATCH', `${policy.subjectName} does not match the attested SHA-256`);
}

export interface VerifiedRelease {
  manifest: ReleaseManifest;
  files: Map<string, Buffer>;
}

/** The whole check of a downloaded release, in memory, before anything is written: the
 *  attestation of the tarball (this repository, its release workflow, the tag of `version`),
 *  then the archive's contents against its manifest, whose version must be `version`. */
export async function verifyRelease(version: string, tarball: Buffer, bundleJson: unknown, opts: { trustedRoot?: unknown; source?: typeof RELEASE_SOURCE; maxUnpacked?: number } = {}): Promise<VerifiedRelease> {
  if (!parseVersion(version)) throw new AttestationError('BAD_VERSION', `not a release version: ${JSON.stringify(version)}`);
  const source = opts.source ?? RELEASE_SOURCE;
  verifyAttestation(bundleJson, {
    repo: source.repo, repoId: source.repoId, ownerId: source.ownerId, workflow: source.workflow,
    ref: `refs/tags/${tagOf(version)}`, subjectName: tarballName(version), sha256: sha256(tarball),
  }, opts.trustedRoot);
  let files: Map<string, Buffer>;
  try {
    files = await readTarGzAsync(tarball, opts.maxUnpacked);
  } catch (e) {
    throw new AttestationError('BAD_ARCHIVE', (e as Error).message);
  }
  try {
    return { manifest: checkRelease(files, version), files };
  } catch (e) {
    throw new AttestationError(e instanceof ManifestError ? 'BAD_MANIFEST' : 'BAD_ARCHIVE', (e as Error).message);
  }
}
