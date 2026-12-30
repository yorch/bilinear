import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Prisma } from '../../generated/prisma';
import { createStubConfig } from '../../test/config-mock';
import { TEST_ORG, TEST_USER } from '../../test/fixtures';
import { createMockPrisma, type MockPrismaClient } from '../../test/prisma-mock';
import {
  isBlockedHost,
  signPayload,
  verifySignature,
  WebhookInvalidEventError,
  WebhookInvalidNameError,
  WebhookInvalidTeamError,
  WebhookInvalidUrlError,
  WebhookNoEventsError,
  WebhookNotFoundError,
  WebhookPrivateUrlError,
  WebhookService,
  WebhookTestUnavailableError,
} from './webhook.service';

// Mirrors the private constants in webhook.service.ts (not exported — kept
// in sync by name/value so these tests fail loudly if the schedule drifts).
const REQUEST_TIMEOUT_MS = 10_000;
const CLAIM_WINDOW_MS = REQUEST_TIMEOUT_MS + 60_000; // 70s
const MAX_ATTEMPTS = 5;
const RETRY_BACKOFF_SECONDS = [30, 120, 600, 1800, 7200];
const AUTO_DISABLE_AFTER = 20;

const TEST_WEBHOOK = {
  archivedAt: null,
  consecutiveFailures: 0,
  createdAt: new Date('2026-05-01T00:00:00Z'),
  createdById: TEST_USER.id,
  enabled: true,
  events: ['issue.created'],
  id: '00000000-0000-0000-0000-000000000a00',
  lastDeliveryAt: null,
  lastSuccessAt: null,
  name: 'Test webhook',
  organizationId: TEST_ORG.id,
  signingSecret: 'secret123',
  teamId: null,
  updatedAt: new Date('2026-05-01T00:00:00Z'),
  url: 'https://example.com/hook',
};

// A public IP-literal URL so processDelivery's assertSafeUrl() short-
// circuits on parseIpLiteral() and never calls dns.lookup() — keeps these
// tests hermetic (no real DNS resolution) and deterministic.
const TEST_WEBHOOK_IP = { ...TEST_WEBHOOK, url: 'https://93.184.216.34/hook' };

const TEST_DELIVERY = {
  attempts: 0,
  createdAt: new Date('2026-06-01T00:00:00Z'),
  deliveredAt: null,
  errorCode: null,
  errorMessage: null,
  errorParams: null,
  event: 'issue.created',
  id: '00000000-0000-0000-0000-000000000b00',
  nextAttemptAt: new Date('2026-06-01T00:00:00Z'),
  payload: {
    data: { id: 'issue-1' },
    deliveryId: '00000000-0000-0000-0000-000000000b00',
    event: 'issue.created',
    organizationId: TEST_ORG.id,
    timestamp: '2026-06-01T00:00:00.000Z',
  },
  responseBody: null,
  responseStatus: null,
  status: 'pending',
  updatedAt: new Date('2026-06-01T00:00:00Z'),
  webhookId: TEST_WEBHOOK_IP.id,
};

const FROZEN_NOW = new Date('2026-06-01T00:00:00.000Z');

describe('WebhookService', () => {
  let prisma: MockPrismaClient;
  let service: WebhookService;

  beforeEach(() => {
    prisma = createMockPrisma();
    service = new WebhookService(prisma as never);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('create', () => {
    it('creates a webhook with a generated signing secret', async () => {
      prisma.webhook.create.mockResolvedValue(TEST_WEBHOOK);

      const webhook = await service.create(TEST_ORG.id, TEST_USER.id, {
        events: ['issue.created'],
        name: 'Test',
        url: 'https://example.com/hook',
      });

      expect(webhook).toEqual(TEST_WEBHOOK);
      const args = prisma.webhook.create.mock.calls[0][0];
      expect(args.data.signingSecret).toBeTypeOf('string');
      expect(args.data.signingSecret.length).toBeGreaterThan(20);
    });

    it('rejects invalid URLs', async () => {
      await expect(
        service.create(TEST_ORG.id, TEST_USER.id, {
          events: ['issue.created'],
          name: 'Test',
          url: 'not-a-url',
        }),
      ).rejects.toThrow(WebhookInvalidUrlError);
    });

    it('rejects unknown events', async () => {
      await expect(
        service.create(TEST_ORG.id, TEST_USER.id, {
          events: ['issue.invented'],
          name: 'Test',
          url: 'https://example.com/hook',
        }),
      ).rejects.toThrow(WebhookInvalidEventError);
    });

    it('rejects a team outside the workspace, on create and update', async () => {
      prisma.team.findFirst.mockResolvedValue(null);
      const teamId = 'other-org-team';
      await expect(
        service.create(TEST_ORG.id, TEST_USER.id, {
          events: ['issue.created'],
          name: 'x',
          teamId,
          url: 'https://93.184.216.34/hook',
        }),
      ).rejects.toThrow(WebhookInvalidTeamError);
      await expect(service.update(TEST_ORG.id, TEST_WEBHOOK.id, { teamId })).rejects.toThrow(
        WebhookInvalidTeamError,
      );
      expect(prisma.webhook.create).not.toHaveBeenCalled();
      expect(prisma.webhook.updateMany).not.toHaveBeenCalled();
      expect(prisma.team.findFirst).toHaveBeenCalledWith({
        select: { id: true },
        where: { id: teamId, organizationId: TEST_ORG.id },
      });
    });

    it('rejects empty events list', async () => {
      await expect(
        service.create(TEST_ORG.id, TEST_USER.id, {
          events: [],
          name: 'Test',
          url: 'https://example.com/hook',
        }),
      ).rejects.toThrow(WebhookNoEventsError);
    });

    it('rejects a name over the length cap', async () => {
      await expect(
        service.create(TEST_ORG.id, TEST_USER.id, {
          events: ['issue.created'],
          name: 'a'.repeat(257),
          url: 'https://example.com/hook',
        }),
      ).rejects.toThrow(WebhookInvalidNameError);
      expect(prisma.webhook.create).not.toHaveBeenCalled();
    });
  });

  describe('update', () => {
    it('rejects a name over the length cap', async () => {
      await expect(
        service.update(TEST_ORG.id, TEST_WEBHOOK.id, { name: 'a'.repeat(257) }),
      ).rejects.toThrow(WebhookInvalidNameError);
      expect(prisma.webhook.updateMany).not.toHaveBeenCalled();
    });
  });

  describe('sendTest', () => {
    const delivery = (over: Record<string, unknown>) => ({
      ...TEST_DELIVERY,
      event: 'ping',
      ...over,
    });

    it('creates a signed ping delivery, processes it now, and returns the outcome', async () => {
      prisma.webhook.findFirst.mockResolvedValue(TEST_WEBHOOK_IP);
      prisma.webhookDelivery.create.mockResolvedValue({});
      const spy = vi.spyOn(service, 'processDelivery').mockResolvedValue();
      prisma.webhookDelivery.findUnique.mockResolvedValue(
        delivery({ responseStatus: 204, status: 'success' }),
      );

      const result = await service.sendTest(TEST_ORG.id, TEST_WEBHOOK_IP.id);

      expect(result.status).toBe('success');
      const data = prisma.webhookDelivery.create.mock.calls[0]?.[0].data;
      expect(data).toMatchObject({
        event: 'ping',
        status: 'pending',
        webhookId: TEST_WEBHOOK_IP.id,
      });
      expect(data.payload.deliveryId).toBe(data.id);
      expect(spy).toHaveBeenCalledWith(data.id);
      expect(prisma.webhookDelivery.update).not.toHaveBeenCalled();
    });

    it('closes a failed ping out instead of leaving it on the retry schedule', async () => {
      prisma.webhook.findFirst.mockResolvedValue(TEST_WEBHOOK_IP);
      prisma.webhookDelivery.create.mockResolvedValue({});
      vi.spyOn(service, 'processDelivery').mockResolvedValue();
      prisma.webhookDelivery.findUnique.mockResolvedValue(
        delivery({ attempts: 1, errorMessage: 'connect ECONNREFUSED', status: 'pending' }),
      );
      prisma.webhookDelivery.update.mockResolvedValue(delivery({ status: 'failed' }));

      const result = await service.sendTest(TEST_ORG.id, TEST_WEBHOOK_IP.id);

      expect(prisma.webhookDelivery.update).toHaveBeenCalledWith({
        data: { nextAttemptAt: null, status: 'failed' },
        where: { id: expect.any(String) },
      });
      expect(result.status).toBe('failed');
    });

    it('rejects a disabled or archived webhook without enqueueing anything', async () => {
      prisma.webhook.findFirst.mockResolvedValue({ ...TEST_WEBHOOK_IP, enabled: false });
      await expect(service.sendTest(TEST_ORG.id, TEST_WEBHOOK_IP.id)).rejects.toBeInstanceOf(
        WebhookTestUnavailableError,
      );
      expect(prisma.webhookDelivery.create).not.toHaveBeenCalled();
    });

    it('is org-scoped: an unknown id in this org is NotFound', async () => {
      prisma.webhook.findFirst.mockResolvedValue(null);
      await expect(service.sendTest(TEST_ORG.id, 'nope')).rejects.toBeInstanceOf(
        WebhookNotFoundError,
      );
      expect(prisma.webhook.findFirst).toHaveBeenCalledWith({
        where: { id: 'nope', organizationId: TEST_ORG.id },
      });
    });
  });

  describe('redeliver', () => {
    const found = { ...TEST_DELIVERY, webhook: TEST_WEBHOOK_IP };

    it('requeues a finished delivery under its own id and sends it', async () => {
      prisma.webhookDelivery.findFirst.mockResolvedValue(found);
      prisma.webhookDelivery.updateMany.mockResolvedValue({ count: 1 });
      prisma.webhookDelivery.findUnique.mockResolvedValue(TEST_DELIVERY);
      const spy = vi.spyOn(service, 'processDelivery').mockResolvedValue();

      await service.redeliver(TEST_ORG.id, TEST_DELIVERY.id);

      expect(prisma.webhookDelivery.findFirst.mock.calls[0]?.[0].where).toEqual({
        id: TEST_DELIVERY.id,
        webhook: { organizationId: TEST_ORG.id },
      });
      expect(spy).toHaveBeenCalledWith(TEST_DELIVERY.id);
    });

    it('does not send one that is still queued', async () => {
      prisma.webhookDelivery.findFirst.mockResolvedValue(found);
      prisma.webhookDelivery.updateMany.mockResolvedValue({ count: 0 });
      prisma.webhookDelivery.findUnique.mockResolvedValue(TEST_DELIVERY);
      const spy = vi.spyOn(service, 'processDelivery').mockResolvedValue();

      await service.redeliver(TEST_ORG.id, TEST_DELIVERY.id);

      expect(spy).not.toHaveBeenCalled();
    });

    it("refuses another workspace's delivery", async () => {
      prisma.webhookDelivery.findFirst.mockResolvedValue(null);
      await expect(service.redeliver(TEST_ORG.id, 'nope')).rejects.toBeInstanceOf(
        WebhookNotFoundError,
      );
    });
  });

  describe('signPayload / verifySignature', () => {
    it('produces a hex SHA-256 HMAC', () => {
      const sig = signPayload('hello', 'secret');
      // sha256 hex output is 64 chars
      expect(sig).toMatch(/^[0-9a-f]{64}$/);
    });

    it('verifies a matching signature', () => {
      const body = '{"a":1}';
      const secret = 'topsecret';
      const sig = signPayload(body, secret);
      expect(verifySignature(body, secret, `sha256=${sig}`)).toBe(true);
    });

    it('rejects a mismatched signature', () => {
      const sig = signPayload('hello', 'secret');
      expect(verifySignature('hello', 'other-secret', `sha256=${sig}`)).toBe(false);
    });

    it('handles signatures without sha256= prefix', () => {
      const body = 'x';
      const sig = signPayload(body, 'k');
      expect(verifySignature(body, 'k', sig)).toBe(true);
    });

    it('rejects non-hex header values without throwing', () => {
      // 64 chars but all 'g' — Buffer.from(_, 'hex') silently truncates,
      // so without the regex guard timingSafeEqual would throw on length
      // mismatch. We expect a clean `false`.
      const badHex = 'g'.repeat(64);
      expect(verifySignature('hello', 'secret', `sha256=${badHex}`)).toBe(false);
    });

    it('rejects header values with wrong length', () => {
      expect(verifySignature('hello', 'secret', 'sha256=deadbeef')).toBe(false);
    });

    it('rejects empty header value', () => {
      expect(verifySignature('hello', 'secret', '')).toBe(false);
      expect(verifySignature('hello', 'secret', 'sha256=')).toBe(false);
    });
  });

  describe('isBlockedHost special-purpose ranges', () => {
    it.each([
      ['100.64.0.1', 'CGNAT low'],
      ['100.100.100.200', 'CGNAT cloud metadata'],
      ['100.127.255.254', 'CGNAT high'],
      ['198.18.0.1', 'benchmarking'],
      ['198.19.255.255', 'benchmarking high'],
      ['192.0.0.8', 'IETF protocol assignments'],
      ['192.0.2.1', 'TEST-NET-1'],
      ['198.51.100.1', 'TEST-NET-2'],
      ['203.0.113.1', 'TEST-NET-3'],
      ['240.0.0.1', 'reserved'],
      ['255.255.255.255', 'broadcast'],
      ['fe90::1', 'link-local beyond fe80:'],
      ['febf::1', 'link-local top'],
      ['fec0::1', 'site-local'],
      ['::7f00:1', 'IPv4-compatible loopback'],
      ['::ffff:0:7f00:1', 'IPv4-translated loopback'],
      ['::ffff:7f00:1', 'IPv4-mapped loopback'],
      ['::ffff:100.100.100.200', 'IPv4-mapped CGNAT'],
      ['64:ff9b::7f00:1', 'NAT64'],
      ['2002:7f00:1::', '6to4 embedding loopback'],
      ['2001:db8::1', 'documentation'],
      ['ff02::1', 'multicast'],
    ])('blocks %s (%s)', host => {
      expect(isBlockedHost(host)).toBe(true);
      expect(isBlockedHost(`[${host}]`)).toBe(true);
    });

    it.each([
      '8.8.8.8',
      '100.63.255.255',
      '100.128.0.1',
      '198.17.255.255',
      '198.20.0.1',
      '172.32.0.1',
      '1.1.1.1',
      '2606:4700:4700::1111',
      '2001:4860:4860::8888',
      '::ffff:8.8.8.8',
    ])('does not block the public address %s', host => {
      expect(isBlockedHost(host)).toBe(false);
    });
  });

  describe('isBlockedHost (SSRF guard)', () => {
    it('blocks loopback and meta hostnames', () => {
      expect(isBlockedHost('localhost')).toBe(true);
      expect(isBlockedHost('foo.local')).toBe(true);
      expect(isBlockedHost('bar.internal')).toBe(true);
      expect(isBlockedHost('0')).toBe(true);
    });

    it('blocks dotted-quad IPv4 in private/loopback ranges', () => {
      expect(isBlockedHost('127.0.0.1')).toBe(true);
      expect(isBlockedHost('10.0.0.1')).toBe(true);
      expect(isBlockedHost('192.168.1.1')).toBe(true);
      expect(isBlockedHost('172.16.0.1')).toBe(true);
      expect(isBlockedHost('169.254.169.254')).toBe(true); // AWS IMDS
      expect(isBlockedHost('0.0.0.0')).toBe(true);
    });

    it('blocks decimal-encoded IPv4 (2130706433 = 127.0.0.1)', () => {
      expect(isBlockedHost('2130706433')).toBe(true);
    });

    it('blocks hex-encoded IPv4 (0x7f000001 = 127.0.0.1)', () => {
      expect(isBlockedHost('0x7f000001')).toBe(true);
    });

    it('blocks dotted hex octets (0x7f.0.0.1)', () => {
      expect(isBlockedHost('0x7f.0.0.1')).toBe(true);
    });

    it('blocks IPv4-mapped IPv6 (::ffff:127.0.0.1)', () => {
      expect(isBlockedHost('::ffff:127.0.0.1')).toBe(true);
      expect(isBlockedHost('::ffff:10.0.0.1')).toBe(true);
    });

    it('blocks IPv6 loopback and ULA / link-local', () => {
      expect(isBlockedHost('::1')).toBe(true);
      expect(isBlockedHost('fe80::1')).toBe(true);
      expect(isBlockedHost('fc00::1')).toBe(true);
      expect(isBlockedHost('fd12::3456')).toBe(true);
    });

    it('allows public hostnames and IPs', () => {
      expect(isBlockedHost('api.example.com')).toBe(false);
      expect(isBlockedHost('1.1.1.1')).toBe(false);
      expect(isBlockedHost('8.8.8.8')).toBe(false);
    });
  });

  describe('validateUrl via create (SSRF integration)', () => {
    afterEach(() => {
      delete process.env.ALLOW_PRIVATE_WEBHOOK_URLS;
    });

    it('rejects decimal-encoded loopback in production', async () => {
      delete process.env.ALLOW_PRIVATE_WEBHOOK_URLS;
      await expect(
        service.create(TEST_ORG.id, TEST_USER.id, {
          events: ['issue.created'],
          name: 'evil',
          url: 'http://2130706433/path',
        }),
      ).rejects.toThrow(WebhookPrivateUrlError);
    });

    it('rejects IPv4-mapped IPv6 loopback', async () => {
      delete process.env.ALLOW_PRIVATE_WEBHOOK_URLS;
      await expect(
        service.create(TEST_ORG.id, TEST_USER.id, {
          events: ['issue.created'],
          name: 'evil',
          url: 'http://[::ffff:127.0.0.1]/x',
        }),
      ).rejects.toThrow(WebhookPrivateUrlError);
    });

    it('allows private URLs only when ALLOW_PRIVATE_WEBHOOK_URLS=1', async () => {
      process.env.ALLOW_PRIVATE_WEBHOOK_URLS = '1';
      prisma.webhook.create.mockResolvedValue(TEST_WEBHOOK);
      // Should NOT throw.
      await service.create(TEST_ORG.id, TEST_USER.id, {
        events: ['issue.created'],
        name: 'dev',
        url: 'http://127.0.0.1:3000/hook',
      });
      expect(prisma.webhook.create).toHaveBeenCalled();
    });
  });

  describe('dispatchEvent', () => {
    it('does nothing when no subscribers match', async () => {
      prisma.webhook.findMany.mockResolvedValue([]);
      const result = await service.dispatchEvent(TEST_ORG.id, 'issue.created', { id: 'x' });
      expect(result).toEqual([]);
      expect(prisma.webhookDelivery.create).not.toHaveBeenCalled();
    });

    it('team-scoped dispatch includes org-wide hooks; teamScopedOnly excludes them', async () => {
      prisma.webhook.findMany.mockResolvedValue([]);
      await service.dispatchEvent(TEST_ORG.id, 'issue.updated', { id: 'x' }, 'team-1');
      expect(prisma.webhook.findMany.mock.calls[0][0].where).toMatchObject({
        OR: [{ teamId: null }, { teamId: 'team-1' }],
      });
      await service.dispatchEvent(TEST_ORG.id, 'issue.updated', { id: 'x' }, 'team-1', {
        teamScopedOnly: true,
      });
      const where = prisma.webhook.findMany.mock.calls[1][0].where;
      expect(where.teamId).toBe('team-1');
      expect(where.OR).toBeUndefined();
    });

    it('an event from a PRIVATE team goes only to hooks scoped to that team', async () => {
      prisma.webhook.findMany.mockResolvedValue([]);
      prisma.team.findFirst.mockResolvedValue({ private: true });
      await service.dispatchEvent(TEST_ORG.id, 'issue.updated', { id: 'x' }, 'team-priv');
      const where = prisma.webhook.findMany.mock.calls[0][0].where;
      expect(where.teamId).toBe('team-priv');
      expect(where.OR).toBeUndefined();
    });

    it('an event from a public team still reaches org-wide hooks', async () => {
      prisma.webhook.findMany.mockResolvedValue([]);
      prisma.team.findFirst.mockResolvedValue({ private: false });
      await service.dispatchEvent(TEST_ORG.id, 'issue.updated', { id: 'x' }, 'team-pub');
      expect(prisma.webhook.findMany.mock.calls[0][0].where).toMatchObject({
        OR: [{ teamId: null }, { teamId: 'team-pub' }],
      });
    });

    it('leaves private columns of a nested user out of the payload', async () => {
      prisma.webhook.findMany.mockResolvedValue([TEST_WEBHOOK]);
      prisma.webhookDelivery.createMany.mockResolvedValue({ count: 1 });
      vi.spyOn(service, 'processDelivery').mockResolvedValue();
      await service.dispatchEvent(TEST_ORG.id, 'comment.created', {
        author: { calendarFeedToken: 'feed-secret', id: 'ben', passwordHash: 'hash' },
        id: 'c1',
      });
      const [row] = prisma.webhookDelivery.createMany.mock.calls[0][0].data;
      expect(row.payload.data).toEqual({ author: { id: 'ben' }, id: 'c1' });
    });

    it('leaves server-only columns out of the payload', async () => {
      prisma.webhook.findMany.mockResolvedValue([TEST_WEBHOOK]);
      prisma.webhookDelivery.createMany.mockResolvedValue({ count: 1 });
      vi.spyOn(service, 'processDelivery').mockResolvedValue();

      await service.dispatchEvent(TEST_ORG.id, 'issue.created', {
        descriptionState: new Uint8Array(4),
        id: 'issue-1',
        movedFromTeamId: 'secret-team',
      });

      const { payload } = prisma.webhookDelivery.createMany.mock.calls[0][0].data[0];
      expect(payload.data).toEqual({ id: 'issue-1' });
    });

    it('dispatchEvents looks subscribers up once per scope, not once per row', async () => {
      prisma.webhook.findMany.mockResolvedValue([TEST_WEBHOOK]);
      prisma.webhookDelivery.createMany.mockResolvedValue({ count: 50 });
      vi.spyOn(service, 'processDelivery').mockResolvedValue();
      const items = Array.from({ length: 50 }, (_, i) => ({
        data: { id: `issue-${i}` },
        teamId: 'team-1',
      }));

      await service.dispatchEvents(TEST_ORG.id, 'issue.updated', items);

      expect(prisma.webhook.findMany).toHaveBeenCalledTimes(1);
      expect(prisma.webhookDelivery.createMany).toHaveBeenCalledTimes(1);
      expect(prisma.webhookDelivery.createMany.mock.calls[0][0].data).toHaveLength(50);
    });

    it('a bulk change does not send everything at once', async () => {
      prisma.webhook.findMany.mockResolvedValue([TEST_WEBHOOK]);
      prisma.webhookDelivery.createMany.mockResolvedValue({ count: 200 });
      let running = 0;
      let most = 0;
      const send = vi.spyOn(service, 'processDelivery').mockImplementation(async () => {
        most = Math.max(most, ++running);
        await new Promise(resolve => setImmediate(resolve));
        running--;
        throw new Error('one failure must not stop the rest');
      });

      await service.dispatchEvents(
        TEST_ORG.id,
        'issue.updated',
        Array.from({ length: 200 }, (_, i) => ({ data: { id: `issue-${i}` }, teamId: 'team-1' })),
      );

      await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(200));
      expect(most).toBeLessThanOrEqual(20);
    });

    it('batches deliveries with createMany and fires processDelivery per row', async () => {
      const TEST_WEBHOOK_2 = { ...TEST_WEBHOOK, id: '00000000-0000-0000-0000-000000000a01' };
      prisma.webhook.findMany.mockResolvedValue([TEST_WEBHOOK, TEST_WEBHOOK_2]);
      prisma.webhookDelivery.createMany.mockResolvedValue({ count: 2 });
      // Stub processDelivery so the test doesn't make real HTTP calls.
      const spy = vi.spyOn(service, 'processDelivery').mockResolvedValue();

      const result = await service.dispatchEvent(TEST_ORG.id, 'issue.created', {
        id: 'issue-1',
      });

      expect(result).toHaveLength(2);
      // One round-trip (createMany), not N per-row inserts.
      expect(prisma.webhookDelivery.create).not.toHaveBeenCalled();
      expect(prisma.webhookDelivery.createMany).toHaveBeenCalledTimes(1);
      const args = prisma.webhookDelivery.createMany.mock.calls[0][0];
      expect(args.data).toHaveLength(2);
      expect(args.data[0]).toMatchObject({
        event: 'issue.created',
        status: 'pending',
        webhookId: TEST_WEBHOOK.id,
      });
      // Each delivery's first attempt is queued.
      expect(spy).toHaveBeenCalledTimes(2);
    });
  });

  describe('pruneDeliveries', () => {
    it('deletes only finished deliveries older than the retention period', async () => {
      vi.useFakeTimers({ now: new Date('2026-03-31T00:00:00Z') });
      prisma.webhookDelivery.deleteMany.mockResolvedValue({ count: 3 });
      try {
        await expect(service.pruneDeliveries()).resolves.toBe(3);
      } finally {
        vi.useRealTimers();
      }

      expect(prisma.webhookDelivery.deleteMany).toHaveBeenCalledWith({
        where: {
          status: { in: ['success', 'failed'] },
          updatedAt: { lt: new Date('2026-03-01T00:00:00Z') },
        },
      });
    });

    it('takes the retention period from configuration', async () => {
      const configured = new WebhookService(
        prisma as never,
        createStubConfig({ 'webhook.deliveryRetentionDays': 1 }),
      );
      prisma.webhookDelivery.deleteMany.mockResolvedValue({ count: 0 });
      const before = Date.now();

      await configured.pruneDeliveries();

      const { lt } = prisma.webhookDelivery.deleteMany.mock.calls[0][0].where.updatedAt;
      expect(before - lt.getTime()).toBeLessThanOrEqual(24 * 60 * 60 * 1000);
      expect(Date.now() - lt.getTime()).toBeGreaterThanOrEqual(24 * 60 * 60 * 1000);
    });
  });

  describe('processDelivery', () => {
    const fetchMock = vi.fn();

    beforeEach(() => {
      fetchMock.mockReset();
      service = new WebhookService(prisma as never, undefined, undefined, fetchMock as never);
      vi.useFakeTimers();
      vi.setSystemTime(FROZEN_NOW);
    });

    afterEach(() => {
      vi.unstubAllGlobals();
      vi.useRealTimers();
    });

    it('re-screens a stored IP-literal URL on every delivery (stale rows are not grandfathered)', async () => {
      prisma.webhookDelivery.updateMany.mockResolvedValue({ count: 1 });
      prisma.webhookDelivery.findUnique.mockResolvedValue({
        ...TEST_DELIVERY,
        webhook: { ...TEST_WEBHOOK_IP, url: 'http://100.100.100.200/latest/meta-data/' },
      });
      prisma.webhookDelivery.update.mockResolvedValue({});

      await service.processDelivery(TEST_DELIVERY.id);

      expect(fetchMock).not.toHaveBeenCalled();
      expect(prisma.webhookDelivery.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ nextAttemptAt: null, status: 'failed' }),
        }),
      );
    });

    describe('atomic pending→in_flight claim', () => {
      it('claims via a conditional updateMany with a due-pending-or-stale-in_flight where-guard', async () => {
        prisma.webhookDelivery.updateMany.mockResolvedValue({ count: 1 });
        prisma.webhookDelivery.findUnique.mockResolvedValue({
          ...TEST_DELIVERY,
          webhook: TEST_WEBHOOK_IP,
        });
        prisma.webhookDelivery.update.mockResolvedValue({});
        prisma.webhook.update.mockResolvedValue({});
        fetchMock.mockResolvedValue({ status: 200, text: async () => 'ok' });

        await service.processDelivery(TEST_DELIVERY.id);

        expect(prisma.webhookDelivery.updateMany).toHaveBeenCalledTimes(1);
        const [claimArgs] = prisma.webhookDelivery.updateMany.mock.calls[0];
        expect(claimArgs.where.id).toBe(TEST_DELIVERY.id);
        expect(claimArgs.data.status).toBe('in_flight');
        // Claim deadline stamped into nextAttemptAt is symmetric with the
        // reclaim window below (now + CLAIM_WINDOW_MS).
        expect(claimArgs.data.nextAttemptAt).toEqual(
          new Date(FROZEN_NOW.getTime() + CLAIM_WINDOW_MS),
        );
        // The where-guard: claim if pending, OR if a prior claim's window
        // (in_flight + stale nextAttemptAt) has elapsed.
        // A pending row is claimable only once due, so a backoff is honoured.
        const pendingArms = claimArgs.where.OR.filter(
          (c: { status: string }) => c.status === 'pending',
        );
        expect(pendingArms).toEqual([
          { nextAttemptAt: null, status: 'pending' },
          { nextAttemptAt: { lte: FROZEN_NOW }, status: 'pending' },
        ]);
        const staleArm = claimArgs.where.OR.find(
          (c: { status: string }) => c.status === 'in_flight',
        );
        expect(staleArm.nextAttemptAt).toEqual({
          lte: new Date(FROZEN_NOW.getTime() - CLAIM_WINDOW_MS),
        });
        // Claim succeeded, so the delivery was actually fetched.
        expect(prisma.webhookDelivery.findUnique).toHaveBeenCalledWith({
          include: { webhook: true },
          where: { id: TEST_DELIVERY.id },
        });
      });

      it('does not re-claim a row already in_flight within its (non-stale) claim window', async () => {
        // updateMany returns count 0 — the where-guard above (pending OR
        // stale-in_flight) simply doesn't match a fresh in_flight row on a
        // real Postgres, so the mock is set up to reflect that outcome.
        prisma.webhookDelivery.updateMany.mockResolvedValue({ count: 0 });

        await service.processDelivery(TEST_DELIVERY.id);

        // No further work happens — no read of the row, no HTTP attempt, no
        // status-transition writes. A second concurrent runner is a no-op.
        expect(prisma.webhookDelivery.findUnique).not.toHaveBeenCalled();
        expect(fetchMock).not.toHaveBeenCalled();
        expect(prisma.webhookDelivery.update).not.toHaveBeenCalled();
        expect(prisma.$transaction).not.toHaveBeenCalled();
      });

      it('reclaims a stale in_flight row past the claim deadline and proceeds with delivery', async () => {
        // Row is in_flight (a prior worker claimed it) but its claim window
        // has elapsed — the mock reflects a successful reclaim (count: 1).
        prisma.webhookDelivery.updateMany.mockResolvedValue({ count: 1 });
        prisma.webhookDelivery.findUnique.mockResolvedValue({
          ...TEST_DELIVERY,
          nextAttemptAt: new Date(FROZEN_NOW.getTime() - CLAIM_WINDOW_MS - 1000),
          status: 'in_flight',
          webhook: TEST_WEBHOOK_IP,
        });
        prisma.webhookDelivery.update.mockResolvedValue({});
        prisma.webhook.update.mockResolvedValue({});
        fetchMock.mockResolvedValue({ status: 200, text: async () => 'ok' });

        await service.processDelivery(TEST_DELIVERY.id);

        // The claim query's stale-reclaim arm is exactly the boundary a
        // Postgres `lte` comparison would use to pick up this row.
        const [claimArgs] = prisma.webhookDelivery.updateMany.mock.calls[0];
        const staleArm = claimArgs.where.OR.find(
          (c: { status: string }) => c.status === 'in_flight',
        );
        expect(staleArm.nextAttemptAt.lte.getTime()).toBe(FROZEN_NOW.getTime() - CLAIM_WINDOW_MS);
        // Reclaim succeeded, so processing continued past the claim.
        expect(prisma.webhookDelivery.findUnique).toHaveBeenCalled();
        expect(fetchMock).toHaveBeenCalledTimes(1);
      });
    });

    describe('success path', () => {
      it('marks a 2xx delivery delivered, resets consecutiveFailures, and schedules no retry', async () => {
        prisma.webhookDelivery.updateMany.mockResolvedValue({ count: 1 });
        prisma.webhookDelivery.findUnique.mockResolvedValue({
          ...TEST_DELIVERY,
          attempts: 0,
          webhook: TEST_WEBHOOK_IP,
        });
        prisma.webhookDelivery.update.mockResolvedValue({});
        prisma.webhook.update.mockResolvedValue({});
        fetchMock.mockResolvedValue({ status: 204, text: async () => '' });

        await service.processDelivery(TEST_DELIVERY.id);

        expect(prisma.$transaction).toHaveBeenCalledTimes(1);
        expect(prisma.webhookDelivery.update).toHaveBeenCalledWith({
          data: {
            attempts: 1,
            deliveredAt: FROZEN_NOW,
            errorCode: null,
            errorMessage: null,
            errorParams: Prisma.DbNull,
            nextAttemptAt: null,
            responseBody: '',
            responseStatus: 204,
            status: 'success',
          },
          where: { id: TEST_DELIVERY.id },
        });
        expect(prisma.webhook.update).toHaveBeenCalledWith({
          data: {
            consecutiveFailures: 0,
            lastDeliveryAt: FROZEN_NOW,
            lastSuccessAt: FROZEN_NOW,
          },
          where: { id: TEST_WEBHOOK_IP.id },
        });
        // No retry: exactly one webhookDelivery.update call (the success
        // write), and it never touches the pending/failed retry fields.
        expect(prisma.webhookDelivery.update).toHaveBeenCalledTimes(1);
      });
    });

    describe('failure + backoff', () => {
      it('increments attempts and schedules nextAttemptAt per RETRY_BACKOFF_SECONDS on the first failure', async () => {
        prisma.webhookDelivery.updateMany.mockResolvedValue({ count: 1 });
        prisma.webhookDelivery.findUnique.mockResolvedValue({
          ...TEST_DELIVERY,
          attempts: 0,
          webhook: TEST_WEBHOOK_IP,
        });
        prisma.webhookDelivery.update.mockResolvedValue({});
        prisma.webhook.update.mockResolvedValue({});
        fetchMock.mockResolvedValue({ status: 500, text: async () => 'server error' });

        await service.processDelivery(TEST_DELIVERY.id);

        expect(prisma.webhookDelivery.update).toHaveBeenCalledWith({
          data: {
            attempts: 1,
            errorCode: 'HTTP_STATUS',
            errorMessage: 'Received HTTP 500',
            errorParams: { status: 500 },
            nextAttemptAt: new Date(FROZEN_NOW.getTime() + RETRY_BACKOFF_SECONDS[0] * 1000),
            responseBody: 'server error',
            responseStatus: 500,
            status: 'pending',
          },
          where: { id: TEST_DELIVERY.id },
        });
        expect(prisma.webhook.update).toHaveBeenCalledWith({
          data: { lastDeliveryAt: FROZEN_NOW },
          where: { id: TEST_WEBHOOK_IP.id },
        });
        // Not yet at MAX_ATTEMPTS — the auto-disable guard must not run.
        expect(prisma.webhook.updateMany).not.toHaveBeenCalled();
      });

      it('records a network error as errorMessage and still schedules a backoff retry', async () => {
        prisma.webhookDelivery.updateMany.mockResolvedValue({ count: 1 });
        prisma.webhookDelivery.findUnique.mockResolvedValue({
          ...TEST_DELIVERY,
          attempts: 1,
          webhook: TEST_WEBHOOK_IP,
        });
        prisma.webhookDelivery.update.mockResolvedValue({});
        prisma.webhook.update.mockResolvedValue({});
        fetchMock.mockRejectedValue(new Error('ECONNREFUSED'));

        await service.processDelivery(TEST_DELIVERY.id);

        expect(prisma.webhookDelivery.update).toHaveBeenCalledWith({
          data: {
            attempts: 2,
            errorCode: null,
            errorMessage: 'ECONNREFUSED',
            errorParams: Prisma.DbNull,
            nextAttemptAt: new Date(FROZEN_NOW.getTime() + RETRY_BACKOFF_SECONDS[1] * 1000),
            responseBody: null,
            responseStatus: null,
            status: 'pending',
          },
          where: { id: TEST_DELIVERY.id },
        });
      });

      it('marks the delivery failed on the final attempt without scheduling a further retry', async () => {
        prisma.webhookDelivery.updateMany.mockResolvedValue({ count: 1 });
        prisma.webhookDelivery.findUnique.mockResolvedValue({
          ...TEST_DELIVERY,
          attempts: MAX_ATTEMPTS - 1,
          webhook: TEST_WEBHOOK_IP,
        });
        prisma.webhookDelivery.update.mockResolvedValue({});
        prisma.webhook.update.mockResolvedValue({});
        prisma.webhook.updateMany.mockResolvedValue({ count: 0 });
        fetchMock.mockResolvedValue({ status: 503, text: async () => 'down' });

        await service.processDelivery(TEST_DELIVERY.id);

        expect(prisma.webhookDelivery.update).toHaveBeenCalledWith({
          data: {
            attempts: MAX_ATTEMPTS,
            errorCode: 'HTTP_STATUS',
            errorMessage: 'Received HTTP 503',
            errorParams: { status: 503 },
            nextAttemptAt: null,
            responseBody: 'down',
            responseStatus: 503,
            status: 'failed',
          },
          where: { id: TEST_DELIVERY.id },
        });
        expect(prisma.webhook.update).toHaveBeenCalledWith({
          data: { consecutiveFailures: { increment: 1 }, lastDeliveryAt: FROZEN_NOW },
          where: { id: TEST_WEBHOOK_IP.id },
        });
        // Only ever one delivery-row write on the final attempt — no
        // separate retry-scheduling write follows it.
        expect(prisma.webhookDelivery.update).toHaveBeenCalledTimes(1);
      });
    });

    describe('auto-disable', () => {
      it('disables the webhook via a conditional updateMany once consecutiveFailures reaches AUTO_DISABLE_AFTER', async () => {
        prisma.webhookDelivery.updateMany.mockResolvedValue({ count: 1 });
        prisma.webhookDelivery.findUnique.mockResolvedValue({
          ...TEST_DELIVERY,
          attempts: MAX_ATTEMPTS - 1,
          webhook: TEST_WEBHOOK_IP,
        });
        prisma.webhookDelivery.update.mockResolvedValue({});
        prisma.webhook.update.mockResolvedValue({});
        // Simulates the DB row having reached the threshold.
        prisma.webhook.updateMany.mockResolvedValue({ count: 1 });
        fetchMock.mockResolvedValue({ status: 500, text: async () => 'err' });

        await service.processDelivery(TEST_DELIVERY.id);

        expect(prisma.webhook.updateMany).toHaveBeenCalledWith({
          data: { enabled: false },
          where: {
            consecutiveFailures: { gte: AUTO_DISABLE_AFTER },
            enabled: true,
            id: TEST_WEBHOOK_IP.id,
          },
        });
      });

      it('uses a where-guard that cannot clobber a concurrent success (count 0 -> no throw, no double-disable)', async () => {
        prisma.webhookDelivery.updateMany.mockResolvedValue({ count: 1 });
        prisma.webhookDelivery.findUnique.mockResolvedValue({
          ...TEST_DELIVERY,
          attempts: MAX_ATTEMPTS - 1,
          webhook: TEST_WEBHOOK_IP,
        });
        prisma.webhookDelivery.update.mockResolvedValue({});
        prisma.webhook.update.mockResolvedValue({});
        // A concurrent successful delivery already reset consecutiveFailures
        // to 0 in the "real" DB, so the conditional updateMany matches
        // nothing here — the guard clause (consecutiveFailures gte
        // threshold AND enabled: true) is what prevents the clobber.
        prisma.webhook.updateMany.mockResolvedValue({ count: 0 });
        fetchMock.mockResolvedValue({ status: 500, text: async () => 'err' });

        await expect(service.processDelivery(TEST_DELIVERY.id)).resolves.toBeUndefined();

        expect(prisma.webhook.updateMany).toHaveBeenCalledWith({
          data: { enabled: false },
          where: {
            consecutiveFailures: { gte: AUTO_DISABLE_AFTER },
            enabled: true,
            id: TEST_WEBHOOK_IP.id,
          },
        });
      });
    });
  });
});
