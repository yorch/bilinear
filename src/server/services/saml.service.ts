import crypto from 'node:crypto';
import zlib from 'node:zlib';
// `@xmldom/xmldom` is not a direct dependency of this package — it's a
// runtime dependency of `xml-crypto` itself (same parser xml-crypto uses
// internally), so it's guaranteed present. We use its `DOMParser` to build a
// real DOM (with correct ancestor-scoped XML namespace resolution) so the
// Signature node we hand to `xml-crypto` carries proper namespace context
// wherever the IdP declares it — required for Exclusive C14N to canonicalize
// identically to what the IdP signed.
import { DOMParser } from '@xmldom/xmldom';
import { SignedXml } from 'xml-crypto';
import type { SamlConfigProblem, SamlFailure } from '@/lib/sso-login';
import type { PrismaClient, SamlConfiguration } from '../../generated/prisma';
import { normalizeEmail } from '../lib/email-address';
import { childLogger } from '../lib/logger';
import { announceJoin, announceTeamJoins, ensureMembership } from '../lib/membership-sync';
import { redis } from '../lib/redis';
import { InviteNotFoundError, OrganizationInviteService } from './organization-invite.service';
import { SyncService } from './sync.service';
import { deriveInitials, isFirstUser, UserService } from './user.service';

const log = childLogger({ module: 'saml', service: 'SamlService' });

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

export interface SamlConfig {
  emailAttribute: string;
  idpCert: string;
  idpEntityId: string;
  idpSsoUrl: string;
  jitProvisioning: boolean;
  nameAttribute: string;
  /**
   * Expected SP entity id / audience for this deployment's ACS endpoint.
   * Used to validate an assertion's `<AudienceRestriction><Audience>` so an
   * assertion minted for a *different* SP can't be replayed against this one.
   * Optional and not persisted in `SamlConfiguration` — callers (the SAML
   * callback route) compute it per-request the same way the metadata/initiate
   * routes do (`${appUrl}/api/auth/saml/metadata?org=${orgKey}`) and pass it
   * through. If omitted, audience validation is skipped defensively rather
   * than failing closed — see `validateAudience`.
   */
  spEntityId?: string;
}

export interface SamlUserClaims {
  email: string;
  name: string;
  nameId: string;
}

export interface SamlConfigInput {
  emailAttribute?: string;
  enabled?: boolean;
  idpCert?: string;
  idpEntityId: string;
  idpSsoUrl: string;
  jitProvisioning?: boolean;
  nameAttribute?: string;
  ssoEnforced?: boolean;
  /** Replace settings that are being enforced with ones nobody has signed in with yet. */
  untestedConfirmed?: boolean;
}

// ---------------------------------------------------------------------------
// XML helpers
//
// Everything is looked up by (namespace, local name), never by prefix: the
// prefix is the identity provider's free choice, and Azure AD and ADFS declare
// the signature with none at all.
// ---------------------------------------------------------------------------

const DSIG_NS = 'http://www.w3.org/2000/09/xmldsig#';
const SAML_NS = 'urn:oasis:names:tc:SAML:2.0:assertion';
const SAMLP_NS = 'urn:oasis:names:tc:SAML:2.0:protocol';
const STATUS_SUCCESS = 'urn:oasis:names:tc:SAML:2.0:status:Success';

/** Parse XML, refusing what a lenient parser would repair and any DOCTYPE. */
function parseXml(xml: string): Document {
  const fail = (): never => {
    throw new SamlParseError('Failed to parse SAML response XML');
  };
  let doc: Document | undefined;
  try {
    doc = new DOMParser({
      errorHandler: { error: fail, fatalError: fail, warning: () => undefined },
    }).parseFromString(xml, 'text/xml');
  } catch {
    fail();
  }
  if (!doc?.documentElement || doc.doctype) {
    return fail();
  }
  return doc;
}

/** Direct child elements only, so a decoy nested elsewhere is never picked up. */
function childElements(parent: Element, ns: string, localName: string): Element[] {
  return Array.from(parent.childNodes).filter(
    (node): node is Element =>
      node.nodeType === 1 &&
      (node as Element).localName === localName &&
      (node as Element).namespaceURI === ns,
  );
}

/** The one such child; null when there is none or more than one. */
function onlyChild(parent: Element | null, ns: string, localName: string): Element | null {
  const found = parent ? childElements(parent, ns, localName) : [];
  return found.length === 1 ? found[0] : null;
}

function textOf(element: Element | null | undefined): string | null {
  return element?.textContent?.trim() || null;
}

/** First non-empty value of the named Attribute. Names match in any letter case. */
function readAttribute(assertion: Element, name: string): string | null {
  for (const statement of childElements(assertion, SAML_NS, 'AttributeStatement')) {
    for (const attribute of childElements(statement, SAML_NS, 'Attribute')) {
      if (attribute.getAttribute('Name')?.toLowerCase() !== name.toLowerCase()) {
        continue;
      }
      for (const value of childElements(attribute, SAML_NS, 'AttributeValue')) {
        const text = textOf(value);
        if (text) {
          return text;
        }
      }
    }
  }
  return null;
}

/**
 * Refuse an answer that says the sign-in failed. Such a Response carries no
 * assertion and is usually unsigned, so without this it reads as a signing
 * problem. Read from unverified XML, which is fine: it can only refuse.
 */
function assertStatusSuccess(doc: Document): void {
  const status = onlyChild(
    onlyChild(doc.documentElement, SAMLP_NS, 'Status'),
    SAMLP_NS,
    'StatusCode',
  );
  const value = status?.getAttribute('Value');
  if (status && value && value !== STATUS_SUCCESS) {
    const detail = onlyChild(status, SAMLP_NS, 'StatusCode')?.getAttribute('Value');
    throw new SamlParseError(
      `The identity provider answered ${detail ? `${value} (${detail})` : value}`,
      'refused',
    );
  }
}

// Exact URIs: xml-crypto supports more than this, and a substring test would
// accept anything that merely mentions a known name.
const SIGNATURE_ALGORITHMS = {
  'http://www.w3.org/2000/09/xmldsig#rsa-sha1': 'deprecated',
  'http://www.w3.org/2001/04/xmldsig-more#rsa-sha256': 'ok',
} as const;
const DIGEST_ALGORITHMS = {
  'http://www.w3.org/2000/09/xmldsig#sha1': 'deprecated',
  'http://www.w3.org/2001/04/xmlenc#sha256': 'ok',
} as const;

function assertAllowedAlgorithm(
  allowed: Readonly<Record<string, 'deprecated' | 'ok'>>,
  uri: string,
  kind: 'digest' | 'signature',
): void {
  const status = Object.hasOwn(allowed, uri) ? allowed[uri] : undefined;
  if (!status) {
    throw new SamlParseError(`Unsupported SAML ${kind} algorithm: ${uri}`, 'algorithm');
  }
  if (status === 'deprecated') {
    log.warn({ algorithm: uri }, `SAML ${kind} uses deprecated SHA-1; migrate the IdP to SHA-256`);
  }
}

/**
 * Verify the XML-DSig signature on a SAML Response using the IdP certificate,
 * via `xml-crypto` (Exclusive C14N, digest and signature).
 *
 * Returns the Assertion parsed from the *verified* canonical XML, so callers
 * read every claim from signed content and never from the document as received.
 * Wrapping defences on top of xml-crypto's own verification:
 *   1. Exactly one Signature in the document and one Reference in it, so there
 *      is no ambiguity about which element is "the" signed content.
 *   2. The signed content contains exactly one Assertion, whatever its prefix
 *      or namespace: a Reference may target a *wrapper* that holds both a real
 *      Assertion and an injected decoy.
 *   3. What xml-crypto used (algorithms, Reference) is what was checked here.
 *      It finds some of those elements anywhere under the Signature.
 * xml-crypto also refuses a document with a repeated ID value.
 *
 * The certificate is always the one pinned in the org's SamlConfig;
 * `getCertFromKeyInfo` returns null so one embedded in the document's own
 * KeyInfo is never trusted.
 */
function verifyXmlSignature(xml: string, certPem: string): Element {
  const doc = parseXml(xml);
  assertStatusSuccess(doc);

  const signatures = doc.getElementsByTagNameNS(DSIG_NS, 'Signature');
  if (signatures.length > 1) {
    throw new SamlParseError(
      'SAML response contains more than one Signature element — refusing to trust ambiguous content',
      'signature',
    );
  }
  const signature = signatures[0];
  const signedInfo = signature ? onlyChild(signature, DSIG_NS, 'SignedInfo') : null;
  if (!signature || !signedInfo) {
    throw new SamlParseError('SAML response is not signed', 'unsigned');
  }

  const signatureAlgorithm =
    onlyChild(signedInfo, DSIG_NS, 'SignatureMethod')?.getAttribute('Algorithm') ?? '';
  assertAllowedAlgorithm(SIGNATURE_ALGORITHMS, signatureAlgorithm, 'signature');

  const signedReferences = childElements(signedInfo, DSIG_NS, 'Reference');
  if (signedReferences.length > 1) {
    throw new SamlParseError(
      'SAML signature must cover exactly one Reference (possible signature-wrapping attempt)',
      'signature',
    );
  }
  // Fail closed: xml-crypto treats an empty or absent URI as "the whole
  // document", so it must be rejected before the document gets there.
  const uri = signedReferences[0]?.getAttribute('URI') ?? '';
  if (!/^#./.test(uri)) {
    throw new SamlParseError(
      'SAML signature has no Reference URI — refusing to trust the entire document',
      'signature',
    );
  }

  const digestAlgorithm = onlyChild(signedReferences[0], DSIG_NS, 'DigestMethod')?.getAttribute(
    'Algorithm',
  );
  if (!digestAlgorithm || !textOf(onlyChild(signedReferences[0], DSIG_NS, 'DigestValue'))) {
    throw new SamlParseError(
      'SAML signature reference is missing a DigestMethod/DigestValue',
      'signature',
    );
  }
  assertAllowedAlgorithm(DIGEST_ALGORITHMS, digestAlgorithm, 'digest');

  const verifier = new SignedXml({ getCertFromKeyInfo: () => null, publicCert: certPem });

  try {
    verifier.loadSignature(signature);
  } catch (err) {
    throw new SamlParseError(
      `SAML signature could not be parsed: ${err instanceof Error ? err.message : String(err)}`,
      'signature',
    );
  }

  let valid: boolean;
  try {
    valid = verifier.checkSignature(xml);
  } catch (err) {
    if (err instanceof Error && err.message.includes('multiple elements with the same value')) {
      throw new SamlParseError(
        'SAML response contains multiple elements with the same ID (possible signature-wrapping attempt)',
        'signature',
      );
    }
    throw new SamlParseError('SAML response signature is invalid', 'signature');
  }

  const references = verifier.getReferences();
  if (!valid) {
    // False (rather than a throw) means a Reference's digest doesn't match its
    // element, which usually means the content was changed after signing.
    const failed = references.find(ref => ref.validationError);
    if (failed?.validationError?.message.includes('calculated digest')) {
      throw new SamlParseError('SAML response reference digest mismatch', 'signature');
    }
    throw new SamlParseError('SAML response signature is invalid', 'signature');
  }

  const [reference] = references;
  if (
    references.length !== 1 ||
    reference.uri !== uri ||
    reference.digestAlgorithm !== digestAlgorithm ||
    verifier.signatureAlgorithm !== signatureAlgorithm
  ) {
    throw new SamlParseError(
      'SAML signature is ambiguous (possible signature-wrapping attempt)',
      'signature',
    );
  }
  if (!reference.signedReference) {
    // Unreachable while `valid` is true; fail closed if that ever changes.
    throw new SamlParseError(
      'SAML signed reference content is unavailable after verification',
      'signature',
    );
  }

  const signed = parseXml(reference.signedReference);
  const assertions = Array.from(signed.getElementsByTagNameNS('*', 'Assertion'));
  if (assertions.length !== 1 || assertions[0].namespaceURI !== SAML_NS) {
    throw new SamlParseError(
      'SAML signed content must contain exactly one Assertion (possible signature-wrapping attempt)',
      'signature',
    );
  }
  return assertions[0];
}

/** Generate a random ID suitable for SAML request identifiers. */
function generateSamlId(): string {
  return `_${crypto.randomUUID().replace(/-/g, '')}`;
}

// Tolerate small clock drift between the IdP and this server when checking
// Conditions/SubjectConfirmationData time bounds.
const CLOCK_SKEW_MS = 60_000;

/**
 * Validate <Conditions NotBefore/NotOnOrAfter> on the signed assertion.
 *
 * A previous version of this service never checked Conditions at all, which
 * meant a captured SAMLResponse had no expiry and could be replayed
 * indefinitely. Conditions is required here (fail closed) rather than
 * treated as optional — an assertion with no time bound at all provides no
 * real defense against replay even before the one-time-use check below.
 */
function validateConditions(assertion: Element, now: Date): { notOnOrAfterMs: number } {
  const conditions = onlyChild(assertion, SAML_NS, 'Conditions');
  if (!conditions) {
    throw new SamlParseError('SAML assertion is missing a Conditions element');
  }

  const notBefore = conditions.getAttribute('NotBefore');
  const notOnOrAfter = conditions.getAttribute('NotOnOrAfter');
  // NotOnOrAfter is required here (fail closed): without it there is no
  // expiry bound and nothing to key the replay-prune cache on. NotBefore,
  // however, is individually optional per SAML 2.0 §2.5.1 — a conformant IdP
  // may omit it, and rejecting that assertion would be a false-positive SSO
  // failure, not a real security check (omitting NotBefore only means the
  // assertion has no "not yet valid" bound, which is a strictly narrower
  // relaxation than omitting NotOnOrAfter's expiry bound).
  if (!notOnOrAfter) {
    throw new SamlParseError('SAML assertion Conditions is missing NotOnOrAfter');
  }

  let notBeforeMs: number | undefined;
  if (notBefore) {
    notBeforeMs = Date.parse(notBefore);
    if (Number.isNaN(notBeforeMs)) {
      throw new SamlParseError('SAML assertion Conditions has an unparseable NotBefore timestamp');
    }
  }

  const notOnOrAfterMs = Date.parse(notOnOrAfter);
  if (Number.isNaN(notOnOrAfterMs)) {
    throw new SamlParseError('SAML assertion Conditions has an unparseable NotOnOrAfter timestamp');
  }

  const nowMs = now.getTime();
  if (notBeforeMs !== undefined && nowMs < notBeforeMs - CLOCK_SKEW_MS) {
    throw new SamlParseError(
      'SAML assertion is not yet valid (Conditions NotBefore)',
      'not_yet_valid',
    );
  }
  if (nowMs >= notOnOrAfterMs + CLOCK_SKEW_MS) {
    throw new SamlParseError('SAML assertion has expired (Conditions NotOnOrAfter)', 'expired');
  }

  return { notOnOrAfterMs };
}

/**
 * Validate <AudienceRestriction><Audience> against the configured SP entity
 * id, when both are present. Guards against an assertion legitimately signed
 * by the IdP but minted for a *different* SP being replayed against this one.
 */
function validateAudience(assertion: Element, expectedAudience: string | undefined): void {
  const audiences = childElements(assertion, SAML_NS, 'Conditions')
    .flatMap(conditions => childElements(conditions, SAML_NS, 'AudienceRestriction'))
    .flatMap(restriction => childElements(restriction, SAML_NS, 'Audience'))
    .map(textOf);

  if (audiences.length === 0) {
    // SAML core does not mandate AudienceRestriction — nothing to validate.
    return;
  }

  if (!expectedAudience) {
    // Documented limitation: SamlConfig.spEntityId is optional and not every
    // caller supplies it. Tolerate absence of configuration here rather than
    // failing closed, since we can't invent an expected audience — but this
    // means audience scoping is not enforced unless callers pass it through.
    log.warn(
      'SAML assertion has an AudienceRestriction but no expected SP audience is configured to validate it against',
    );
    return;
  }

  if (!audiences.includes(expectedAudience)) {
    throw new SamlParseError(
      `SAML audience restriction mismatch: expected "${expectedAudience}"`,
      'audience',
    );
  }
}

/**
 * Reject an expired <SubjectConfirmationData NotOnOrAfter>, when present.
 * Optional per SAML core, so absence is not itself an error.
 */
function validateSubjectConfirmation(assertion: Element, now: Date): void {
  const [data] = childElements(assertion, SAML_NS, 'Subject')
    .flatMap(subject => childElements(subject, SAML_NS, 'SubjectConfirmation'))
    .flatMap(confirmation => childElements(confirmation, SAML_NS, 'SubjectConfirmationData'));
  const notOnOrAfter = data?.getAttribute('NotOnOrAfter');
  if (!notOnOrAfter) {
    return;
  }

  const notOnOrAfterMs = Date.parse(notOnOrAfter);
  if (Number.isNaN(notOnOrAfterMs)) {
    throw new SamlParseError(
      'SAML SubjectConfirmationData has an unparseable NotOnOrAfter timestamp',
    );
  }

  if (now.getTime() >= notOnOrAfterMs + CLOCK_SKEW_MS) {
    throw new SamlParseError('SAML SubjectConfirmationData has expired (NotOnOrAfter)', 'expired');
  }
}

// ---------------------------------------------------------------------------
// Replay guard (one-time-use enforcement)
//
// The authoritative record of consumed assertion IDs lives in Redis, keyed by
// assertion ID with a TTL equal to the assertion's own acceptance horizon, so
// it is shared across every app instance and survives a restart — a captured
// SAMLResponse replayed against a *different* instance than the one that
// consumed it is refused the same way. `SET NX` makes the claim atomic: two
// concurrent replays of the same assertion cannot both win.
//
// The in-process map remains as the fallback when Redis is unreachable: the
// login must not fail outright on a cache outage, but a replay against the
// same process during that window is still caught. That degradation is the
// documented trade, not an accident.
// ---------------------------------------------------------------------------

const MAX_REPLAY_CACHE_SIZE = 10_000;
const REPLAY_KEY_PREFIX = 'saml:assertion:';
// assertionId -> acceptance-horizon expiry (epoch ms). This is NOT the raw
// Conditions/@NotOnOrAfter instant — validateConditions() still ACCEPTS an
// assertion for an extra CLOCK_SKEW_MS past NotOnOrAfter, so pruning a cache
// entry at the raw NotOnOrAfter would let a replay through inside the skew
// tail. The stored expiry must be the actual last instant at which the
// assertion could still pass validateConditions.
const seenAssertionIds = new Map<string, number>();

function recordAssertionUseInMemoryOrThrow(assertionId: string, acceptanceHorizonMs: number): void {
  const now = Date.now();

  for (const [id, expiry] of seenAssertionIds) {
    if (expiry <= now) {
      seenAssertionIds.delete(id);
    }
  }

  if (seenAssertionIds.has(assertionId)) {
    throw new SamlParseError('SAML assertion has already been used (replay detected)', 'used');
  }

  if (seenAssertionIds.size >= MAX_REPLAY_CACHE_SIZE) {
    // Defensive bound so a flood of distinct assertion IDs can't grow this
    // map unboundedly; drop the oldest (insertion-ordered) entry.
    const oldestId = seenAssertionIds.keys().next().value;
    if (oldestId !== undefined) {
      seenAssertionIds.delete(oldestId);
    }
  }

  seenAssertionIds.set(assertionId, acceptanceHorizonMs);
}

async function recordAssertionUseOrThrow(
  assertionId: string,
  notOnOrAfterMs: number,
): Promise<void> {
  const acceptanceHorizonMs = notOnOrAfterMs + CLOCK_SKEW_MS;
  const ttlMs = Math.max(1, acceptanceHorizonMs - Date.now());

  let claimed: 'OK' | null | undefined;
  try {
    claimed = await redis.set(`${REPLAY_KEY_PREFIX}${assertionId}`, '1', 'PX', ttlMs, 'NX');
  } catch (err) {
    log.warn({ err }, 'SAML replay cache unavailable — falling back to in-process guard');
    claimed = undefined;
  }
  if (claimed === null) {
    throw new SamlParseError('SAML assertion has already been used (replay detected)', 'used');
  }
  // Always record locally too: it is the only guard left if Redis goes away
  // mid-window, and it costs nothing.
  recordAssertionUseInMemoryOrThrow(assertionId, acceptanceHorizonMs);
}

const TEST_RUN_KEY_PREFIX = 'saml:test:';
const TEST_RUN_TTL_SECONDS = 10 * 60;
const WORKED_KEY_PREFIX = 'saml:worked:';
const WORKED_TTL_SECONDS = 30 * 24 * 60 * 60;

type ConnectionSettings = Pick<
  SamlConfig,
  'emailAttribute' | 'idpCert' | 'idpEntityId' | 'idpSsoUrl'
>;

function connectionFingerprint(s: ConnectionSettings): string {
  return crypto
    .createHash('sha256')
    .update(JSON.stringify([s.idpSsoUrl, s.idpEntityId, s.idpCert, s.emailAttribute]))
    .digest('hex');
}

/** Names of the settings a save changed, for the audit log. */
export function samlConfigChanges(
  before: SamlConfiguration | null,
  after: SamlConfiguration,
): string[] {
  const fields = [
    'enabled',
    'ssoEnforced',
    'idpSsoUrl',
    'idpEntityId',
    'idpCert',
    'emailAttribute',
    'nameAttribute',
    'jitProvisioning',
  ] as const;
  return fields.filter(field => before?.[field] !== after[field]);
}

/** Test-only: clear the in-memory replay cache between test cases. */
export function resetSamlReplayCacheForTests(): void {
  seenAssertionIds.clear();
}

// ---------------------------------------------------------------------------
// Service
// ---------------------------------------------------------------------------

export class SamlService {
  constructor(private prisma: PrismaClient) {}

  // -------------------------------------------------------------------------
  // Config CRUD
  // -------------------------------------------------------------------------

  async getConfig(orgId: string): Promise<SamlConfiguration | null> {
    return this.prisma.samlConfiguration.findUnique({
      where: { organizationId: orgId },
    });
  }

  async saveConfig(
    orgId: string,
    userId: string,
    input: SamlConfigInput,
  ): Promise<SamlConfiguration> {
    log.info({ orgId }, 'Saving SAML configuration');
    assertUsableIdpUrl(input.idpSsoUrl);
    const enabled = input.enabled ?? false;
    const ssoEnforced = input.ssoEnforced ?? false;

    const stored = await this.getConfig(orgId);
    // Omitted when other fields are edited without pasting the PEM again.
    const idpCert = input.idpCert?.trim()
      ? normalizeIdpCertificate(input.idpCert)
      : (stored?.idpCert ?? '');

    if (enabled) {
      if (!idpCert) {
        throw new SamlInvalidConfigError('An IdP certificate is required', 'certificate_missing');
      }
      // One stored before certificates were checked can't verify anything.
      normalizeIdpCertificate(idpCert);
    }
    if (ssoEnforced) {
      if (!enabled) {
        throw new SamlInvalidConfigError(
          'Single sign-on must be enabled to be enforced',
          'enforce_disabled',
        );
      }
      // Wrong settings lock everyone but the owners out. Already on, a
      // certificate rotation must stay possible, so that only takes a yes.
      const enforcedNow = stored?.enabled === true && stored.ssoEnforced ? stored : null;
      const next = {
        emailAttribute: input.emailAttribute ?? 'email',
        idpCert,
        idpEntityId: input.idpEntityId,
        idpSsoUrl: input.idpSsoUrl,
      };
      const accepted = enforcedNow
        ? input.untestedConfirmed === true ||
          connectionFingerprint(enforcedNow) === connectionFingerprint(next)
        : false;
      if (!accepted && !(await this.hasWorked(orgId, next))) {
        throw enforcedNow
          ? new SamlInvalidConfigError(
              'SSO is enforced and these settings have not completed a sign-in yet; set untestedConfirmed to save them anyway',
              'enforced_change_untested',
            )
          : new SamlInvalidConfigError(
              'These settings have not completed a sign-in yet',
              'enforce_untested',
            );
      }
    }

    return this.prisma.samlConfiguration.upsert({
      create: {
        createdById: userId,
        emailAttribute: input.emailAttribute ?? 'email',
        enabled,
        idpCert,
        idpEntityId: input.idpEntityId,
        idpSsoUrl: input.idpSsoUrl,
        jitProvisioning: input.jitProvisioning ?? true,
        nameAttribute: input.nameAttribute ?? 'name',
        organizationId: orgId,
        ssoEnforced,
      },
      update: {
        emailAttribute: input.emailAttribute ?? 'email',
        enabled,
        idpCert,
        idpEntityId: input.idpEntityId,
        idpSsoUrl: input.idpSsoUrl,
        jitProvisioning: input.jitProvisioning ?? true,
        nameAttribute: input.nameAttribute ?? 'name',
        ssoEnforced,
      },
      where: { organizationId: orgId },
    });
  }

  async deleteConfig(orgId: string): Promise<void> {
    log.info({ orgId }, 'Deleting SAML configuration');
    await this.prisma.samlConfiguration.deleteMany({
      where: { organizationId: orgId },
    });
  }

  // -------------------------------------------------------------------------
  // Trying a configuration out
  // -------------------------------------------------------------------------

  /**
   * Remember that these exact settings let a member in. A valid answer about
   * someone the workspace doesn't know is not enough: the wrong email attribute
   * looks just like that, and enforcing it would lock every member out.
   */
  async recordWorked(orgId: string, settings: ConnectionSettings): Promise<void> {
    try {
      await redis.set(
        `${WORKED_KEY_PREFIX}${orgId}`,
        connectionFingerprint(settings),
        'EX',
        WORKED_TTL_SECONDS,
      );
    } catch (err) {
      log.warn({ err, orgId }, 'Could not record a working SAML configuration');
    }
  }

  private async hasWorked(orgId: string, settings: ConnectionSettings): Promise<boolean> {
    return (await redis.get(`${WORKED_KEY_PREFIX}${orgId}`)) === connectionFingerprint(settings);
  }

  /** Whether a member got in with these settings lately; null when that can't be told. */
  async isProven(config: SamlConfiguration): Promise<boolean | null> {
    try {
      return await this.hasWorked(config.organizationId, config);
    } catch (err) {
      log.warn({ err, orgId: config.organizationId }, 'Could not read the SAML test record');
      return null;
    }
  }

  /**
   * Allow one test run against a configuration that is not enabled yet. The
   * caller has checked that an owner of `orgId` is asking. The IdP's cross-site
   * POST carries no session cookie, so the permission travels in the relay
   * state instead: unguessable, short-lived, and good for one answer.
   */
  async allowTestRun(orgId: string): Promise<string> {
    const nonce = crypto.randomBytes(24).toString('base64url');
    await redis.set(`${TEST_RUN_KEY_PREFIX}${nonce}`, orgId, 'EX', TEST_RUN_TTL_SECONDS);
    return nonce;
  }

  /** True once per `allowTestRun`, and only for the org it was made for. */
  async claimTestRun(orgId: string, nonce: string): Promise<boolean> {
    return (await redis.getdel(`${TEST_RUN_KEY_PREFIX}${nonce}`)) === orgId;
  }

  // -------------------------------------------------------------------------
  // SP Metadata
  // -------------------------------------------------------------------------

  generateSpMetadata(_orgId: string, spEntityId: string, acsUrl: string): string {
    return [
      `<?xml version="1.0" encoding="UTF-8"?>`,
      `<md:EntityDescriptor xmlns:md="urn:oasis:names:tc:SAML:2.0:metadata"`,
      `  entityID="${escapeXml(spEntityId)}">`,
      `  <md:SPSSODescriptor`,
      `    AuthnRequestsSigned="false"`,
      `    WantAssertionsSigned="true"`,
      `    protocolSupportEnumeration="urn:oasis:names:tc:SAML:2.0:protocol">`,
      `    <md:AssertionConsumerService`,
      `      Binding="urn:oasis:names:tc:SAML:2.0:bindings:HTTP-POST"`,
      `      Location="${escapeXml(acsUrl)}"`,
      `      index="1"/>`,
      `  </md:SPSSODescriptor>`,
      `</md:EntityDescriptor>`,
    ].join('\n');
  }

  // -------------------------------------------------------------------------
  // AuthnRequest (SP-initiated SSO, HTTP-Redirect binding)
  // -------------------------------------------------------------------------

  buildAuthnRequest(
    config: SamlConfig,
    spEntityId: string,
    acsUrl: string,
    relayState: string,
  ): string {
    const id = generateSamlId();
    const issueInstant = new Date().toISOString();

    const authnRequest = [
      `<samlp:AuthnRequest`,
      `  xmlns:samlp="urn:oasis:names:tc:SAML:2.0:protocol"`,
      `  xmlns:saml="urn:oasis:names:tc:SAML:2.0:assertion"`,
      `  ID="${id}"`,
      `  Version="2.0"`,
      `  IssueInstant="${issueInstant}"`,
      `  Destination="${escapeXml(config.idpSsoUrl)}"`,
      `  AssertionConsumerServiceURL="${escapeXml(acsUrl)}"`,
      `  ProtocolBinding="urn:oasis:names:tc:SAML:2.0:bindings:HTTP-POST">`,
      `  <saml:Issuer>${escapeXml(spEntityId)}</saml:Issuer>`,
      `</samlp:AuthnRequest>`,
    ].join('\n');

    // HTTP-Redirect binding: deflate (raw, no zlib wrapper), then base64-encode
    const deflated = zlib.deflateRawSync(Buffer.from(authnRequest, 'utf8'));
    const encoded = deflated.toString('base64');

    // Some IdP endpoints already carry a query (tenant or app id): add to it.
    const url = new URL(config.idpSsoUrl);
    url.searchParams.set('RelayState', relayState);
    url.searchParams.set('SAMLRequest', encoded);
    return url.toString();
  }

  // -------------------------------------------------------------------------
  // Response parsing
  // -------------------------------------------------------------------------

  /** Parse a base64-encoded SAML Response, verify the issuer and signature, and extract user claims. */
  async parseAndValidateResponse(
    config: SamlConfig,
    samlResponse: string,
  ): Promise<SamlUserClaims> {
    let xml: string;
    try {
      xml = Buffer.from(samlResponse, 'base64').toString('utf8');
    } catch {
      throw new SamlParseError('Failed to decode SAML response');
    }

    log.debug({ idpEntityId: config.idpEntityId }, 'Parsing SAML response');

    // Verify XML signature and get the signed fragment to restrict all claim
    // extraction AND all condition/audience/replay validation to content that
    // is actually covered by the signature (prevents signature-wrapping
    // attacks from smuggling unsigned Conditions/Audience/claims in).
    const assertion = verifyXmlSignature(xml, config.idpCert);

    // The Assertion carries its own Issuer, so this holds whether the IdP
    // signed the Response or only the Assertion.
    const issuer = textOf(onlyChild(assertion, SAML_NS, 'Issuer'));
    if (!issuer) {
      throw new SamlParseError('SAML response missing Issuer', 'issuer');
    }
    if (issuer !== config.idpEntityId) {
      throw new SamlParseError(
        `SAML Issuer mismatch: expected "${config.idpEntityId}", got "${issuer}"`,
        'issuer',
      );
    }

    // Assertion condition/replay validation. A previous version of this
    // service validated only Issuer + XML signature, which meant a captured
    // SAMLResponse could be replayed indefinitely and an assertion minted for
    // a different SP could be accepted here.
    const now = new Date();
    const { notOnOrAfterMs } = validateConditions(assertion, now);
    validateAudience(assertion, config.spEntityId);
    validateSubjectConfirmation(assertion, now);

    const assertionId = assertion.getAttribute('ID');
    if (!assertionId) {
      throw new SamlParseError('SAML assertion is missing an ID');
    }
    await recordAssertionUseOrThrow(assertionId, notOnOrAfterMs);

    const nameId = textOf(onlyChild(onlyChild(assertion, SAML_NS, 'Subject'), SAML_NS, 'NameID'));
    if (!nameId) {
      throw new SamlParseError('SAML response missing NameID');
    }

    // Prefer the configured attribute names; fall back to common alternatives
    let email =
      readAttribute(assertion, config.emailAttribute) ??
      readAttribute(assertion, 'email') ??
      readAttribute(assertion, 'mail') ??
      readAttribute(
        assertion,
        'http://schemas.xmlsoap.org/ws/2005/05/identity/claims/emailaddress',
      );

    if (!email) {
      // Some IdPs put the email in the NameID directly when format is email
      if (nameId.includes('@')) {
        email = nameId;
      } else {
        throw new SamlParseError('SAML response missing email attribute', 'email');
      }
    }

    const name =
      readAttribute(assertion, config.nameAttribute) ??
      readAttribute(assertion, 'name') ??
      readAttribute(assertion, 'displayName') ??
      readAttribute(assertion, 'http://schemas.xmlsoap.org/ws/2005/05/identity/claims/name') ??
      email.split('@')[0];

    return { email: normalizeEmail(email), name, nameId };
  }

  // -------------------------------------------------------------------------
  // Sign-in
  // -------------------------------------------------------------------------

  /**
   * Resolve a validated assertion to the user it may sign in, joining them to
   * the org if they are entitled to it.
   *
   * The identity provider belongs to the workspace, not to this deployment:
   * whoever owns a workspace can configure one that asserts any address they
   * like. So an assertion alone never attaches an existing account to the org —
   * that needs a membership or an invitation. Only an address with no account
   * at all may be provisioned from the assertion, and only with JIT on. An
   * account nobody has ever signed in to counts as none
   * (`UserService.claimUnusedSignUp`).
   *
   * Throws `SamlAccessDeniedError` otherwise, having written nothing.
   */
  async resolveSsoUser(
    orgId: string,
    claims: SamlUserClaims,
    opts: { jitProvisioning: boolean },
  ): Promise<{ isNew: boolean; userId: string }> {
    const existing = await this.prisma.user.findUnique({
      select: { active: true, id: true },
      where: { email: claims.email },
    });

    if (existing) {
      if (!existing.active) {
        throw new SamlAccessDeniedError('account deactivated');
      }
      const member = await this.prisma.organizationMember.findUnique({
        select: { id: true },
        where: { organizationId_userId: { organizationId: orgId, userId: existing.id } },
      });
      if (member) {
        // Log by userId/orgId only — the email is PII and the user id is enough
        // to correlate an SSO login without persisting an address in log storage.
        log.info({ orgId, userId: existing.id }, 'SSO login — existing user');
        return { isNew: false, userId: existing.id };
      }
    }

    // The account and the membership commit together: an account left behind
    // without one would be refused as a stranger's on the next attempt.
    const joined = await this.prisma.$transaction(async tx => {
      const client = tx as unknown as PrismaClient;
      const invites = new OrganizationInviteService(client);
      const invite = await invites.findLiveByEmail(orgId, claims.email);
      if (!invite && !opts.jitProvisioning) {
        throw new SamlAccessDeniedError(existing ? 'not a member and not invited' : 'no account');
      }
      const isNew =
        !existing || (await new UserService(client).claimUnusedSignUp(existing.id, claims.name));
      if (!invite && !isNew) {
        throw new SamlAccessDeniedError('not a member and not invited');
      }

      // Bootstrap the platform admin if this is the very first account in the
      // deployment (an enterprise install whose first login is SSO must still
      // end up with an operator — see UserService.isFirstUser). An SSO session
      // cannot use that power; the operator signs in by email for it.
      const { id: userId } =
        existing ??
        (await tx.user.create({
          data: {
            displayName: claims.name,
            email: claims.email,
            initials: deriveInitials(claims.name),
            isPlatformAdmin: await isFirstUser(client),
            name: claims.name,
          },
        }));

      if (!invite) {
        return {
          ...(await ensureMembership(client, orgId, userId, 'member')),
          invited: false,
          isNew,
          teamMemberships: [],
          userId,
        };
      }
      try {
        return { ...(await invites.claim(invite, userId)), invited: true, isNew, userId };
      } catch (err) {
        if (err instanceof InviteNotFoundError) {
          throw new SamlAccessDeniedError('invitation no longer valid');
        }
        throw err;
      }
    });

    // The roster is synced: without the broadcast the new member is invisible
    // to every client already running. After the commit, so none of them hears
    // of a join that was rolled back.
    const { created, invited, isNew, membership, teamMemberships, userId } = joined;
    const sync = new SyncService(this.prisma, redis);
    if (created) {
      await announceJoin(this.prisma, sync, orgId, membership);
    }
    await announceTeamJoins(sync, orgId, teamMemberships);
    log.info({ invited, isNew, orgId, userId }, 'SSO login — joined');
    return { isNew, userId };
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** The browser is redirected here with a sign-in request, so it must be https. */
function assertUsableIdpUrl(value: string): void {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new SamlInvalidConfigError('IdP SSO URL must be a valid https URL', 'sso_url');
  }
  const localDev =
    process.env.NODE_ENV !== 'production' &&
    url.protocol === 'http:' &&
    ['127.0.0.1', 'localhost'].includes(url.hostname);
  if (url.protocol !== 'https:' && !localDev) {
    throw new SamlInvalidConfigError('IdP SSO URL must be a valid https URL', 'sso_url');
  }
}

/**
 * The certificate as canonical PEM. Accepts PEM or the bare base64 that IdP
 * consoles and metadata files show. An expired one is accepted: IdPs keep
 * signing with them, and what is trusted is this exact key.
 */
function normalizeIdpCertificate(input: string): string {
  if ((input.match(/-----BEGIN /g) ?? []).length > 1) {
    throw new SamlInvalidConfigError('Paste one certificate only', 'certificate_multiple');
  }
  const pem = input.includes('-----BEGIN ')
    ? input.trim()
    : `-----BEGIN CERTIFICATE-----\n${input.replace(/\s+/g, '')}\n-----END CERTIFICATE-----`;
  let certificate: crypto.X509Certificate;
  try {
    certificate = new crypto.X509Certificate(pem);
  } catch {
    throw new SamlInvalidConfigError(
      'The IdP certificate is not a readable X.509 certificate',
      'certificate_invalid',
    );
  }
  if (certificate.publicKey.asymmetricKeyType !== 'rsa') {
    throw new SamlInvalidConfigError('The IdP certificate must have an RSA key', 'certificate_key');
  }
  return certificate.toString();
}

/** When the stored certificate runs out, or null when it cannot be read. */
export function idpCertificateExpiry(pem: string): Date | null {
  try {
    return new Date(new crypto.X509Certificate(pem).validTo);
  } catch {
    return null;
  }
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

export class SamlNotConfiguredError extends Error {
  constructor() {
    super('SAML SSO is not configured for this organization');
    this.name = 'SamlNotConfiguredError';
  }
}

export class SamlNotEnabledError extends Error {
  constructor() {
    super('SAML SSO is not enabled for this organization');
    this.name = 'SamlNotEnabledError';
  }
}

export class SamlInvalidConfigError extends Error {
  constructor(
    message: string,
    readonly reason: SamlConfigProblem,
  ) {
    super(message);
    this.name = 'SamlInvalidConfigError';
  }
}

/** A valid assertion for someone this org may not sign in. `reason` is for logs only. */
export class SamlAccessDeniedError extends Error {
  constructor(readonly reason: string) {
    super('This account does not have access to the workspace');
    this.name = 'SamlAccessDeniedError';
  }
}

/** `message` is for the log; `code` is what a page may explain. */
export class SamlParseError extends Error {
  constructor(
    message: string,
    readonly code: SamlFailure = 'malformed',
  ) {
    super(message);
    this.name = 'SamlParseError';
  }
}
