import { beforeEach, describe, expect, it, vi } from 'vitest';

// Mock the redis singleton before the module under test imports it.
// `runPipeline` is the spy backing the pipeline `.exec()` method — each
// test pre-programs its return so the limiter sees a known reply.
const runPipeline = vi.fn();
const expire = vi.fn().mockReturnThis();
const incr = vi.fn().mockReturnThis();
const incrby = vi.fn().mockReturnThis();
const multi = vi.fn().mockReturnValue({ exec: runPipeline, expire, incr, incrby });

vi.mock('../lib/redis', () => ({
  redis: { multi },
}));

const { checkAuthMutationLimit, checkFixedWindow, checkRateLimit, estimateComplexity } =
  await import('./rate-limit');
const { logger } = await import('../lib/logger');

describe('checkFixedWindow', () => {
  beforeEach(() => {
    runPipeline.mockReset();
    incr.mockClear();
    expire.mockClear();
    multi.mockClear();
  });

  it('returns exceeded=false while under the limit', async () => {
    runPipeline.mockResolvedValue([
      [null, 3], // INCR returned 3
      [null, 1],
    ]);

    const result = await checkFixedWindow('rl:test', 5, 60);

    expect(result).toEqual({ count: 3, exceeded: false });
  });

  it('returns exceeded=true once the count crosses the limit', async () => {
    runPipeline.mockResolvedValue([
      [null, 6],
      [null, 1],
    ]);

    const result = await checkFixedWindow('rl:test', 5, 60);

    expect(result).toEqual({ count: 6, exceeded: true });
  });

  it('fails open when Redis throws so an outage does not block traffic', async () => {
    runPipeline.mockRejectedValue(new Error('redis is down'));

    const result = await checkFixedWindow('rl:test', 5, 60);

    expect(result).toEqual({ count: 0, exceeded: false });
  });

  it('fails open when the pipeline returns null (unexpected state)', async () => {
    runPipeline.mockResolvedValue(null);

    const result = await checkFixedWindow('rl:test', 5, 60);

    expect(result.exceeded).toBe(false);
  });
});

describe('checkAuthMutationLimit', () => {
  beforeEach(() => {
    runPipeline.mockReset();
    incr.mockClear();
    expire.mockClear();
    multi.mockClear();
  });

  it('blocks login once the per-email window is exceeded', async () => {
    // Two pipelines fire (email + IP); per-email comes back over the cap.
    runPipeline
      .mockResolvedValueOnce([
        [null, 6],
        [null, 1],
      ]) // email bucket
      .mockResolvedValueOnce([
        [null, 1],
        [null, 1],
      ]); // ip bucket

    const result = await checkAuthMutationLimit('login', 'attacker@example.com', '1.2.3.4');

    expect(result.exceeded).toBe(true);
  });

  it('allows login while both per-email and per-IP windows are under cap', async () => {
    runPipeline
      .mockResolvedValueOnce([
        [null, 1],
        [null, 1],
      ])
      .mockResolvedValueOnce([
        [null, 1],
        [null, 1],
      ]);

    const result = await checkAuthMutationLimit('login', 'user@example.com', '1.2.3.4');

    expect(result.exceeded).toBe(false);
  });

  it('never refuses on the shared unknown-IP bucket, but warns once when it runs over', async () => {
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    const attempt = async (kind: 'login' | 'verify', emailCount: number, ipCount: number) => {
      runPipeline.mockReset();
      incr.mockClear();
      runPipeline
        .mockResolvedValueOnce([
          [null, emailCount],
          [null, 1],
        ])
        .mockResolvedValueOnce([
          [null, ipCount],
          [null, 1],
        ]);
      return (await checkAuthMutationLimit(kind, 'a@example.com', null)).exceeded;
    };

    expect(await attempt('login', 1, 300)).toBe(false);
    expect(incr.mock.calls.map(args => String(args[0]))).toEqual([
      expect.stringMatching(/^rl:auth:login:email:a@example\.com:\d+$/),
      expect.stringMatching(/^rl:auth:login:ip:unknown-ip:\d+$/),
    ]);
    expect(warn).not.toHaveBeenCalled();

    // One client can fill this bucket; everybody else must still get in.
    expect(await attempt('login', 1, 301)).toBe(false);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0]?.[1])).toContain('TRUST_PROXY_HEADERS');
    expect(await attempt('login', 1, 302)).toBe(false);
    expect(await attempt('login', 1, 50_000)).toBe(false);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(await attempt('login', 6, 302)).toBe(true);

    expect(await attempt('verify', 1, 501)).toBe(false);
    expect(warn).toHaveBeenCalledTimes(2);
    expect(await attempt('verify', 11, 502)).toBe(true);
    warn.mockRestore();
  });

  it('keeps the tighter per-IP cap when the IP is known', async () => {
    runPipeline
      .mockResolvedValueOnce([
        [null, 1],
        [null, 1],
      ])
      .mockResolvedValueOnce([
        [null, 21],
        [null, 1],
      ]);

    expect((await checkAuthMutationLimit('login', 'a@example.com', '1.2.3.4')).exceeded).toBe(true);
  });

  it('blocks verify once the per-email attempt cap is exceeded', async () => {
    runPipeline.mockResolvedValueOnce([
      [null, 11],
      [null, 1],
    ]);

    const result = await checkAuthMutationLimit('verify', 'target@example.com', '1.2.3.4');

    expect(result.exceeded).toBe(true);
  });

  it('lowercases the email before bucketing so case variants share the limit', async () => {
    runPipeline.mockResolvedValue([
      [null, 1],
      [null, 1],
    ]);

    await checkAuthMutationLimit('login', 'User@EXAMPLE.com', '1.2.3.4');

    const incrCalls = incr.mock.calls;
    const sawLowercased = incrCalls.some(args => String(args[0]).includes('user@example.com'));
    expect(sawLowercased).toBe(true);
  });
});

describe('estimateComplexity', () => {
  it('scales with the field count and a numeric `first`', () => {
    expect(estimateComplexity({ query: 'query Q { a { b } }', variables: { first: 100 } })).toBe(
      20,
    );
    expect(estimateComplexity({ query: 'query Q { a { b } }' })).toBe(10);
  });

  it('falls back to the default page size for a `first` that is not a positive finite number', () => {
    const query = 'query Q { a { b } }';
    for (const first of ['x', '100', null, Number.NaN, Number.POSITIVE_INFINITY, -5, 0, {}, []]) {
      expect(estimateComplexity({ query, variables: { first } })).toBe(10);
    }
  });

  it('stays linear on a long run of word characters', () => {
    const started = performance.now();
    expect(estimateComplexity({ query: 'x'.repeat(300_000) })).toBe(1);
    expect(estimateComplexity({ query: `query Q { a { b } } ${'x '.repeat(100_000)}` })).toBe(10);
    // Quadratic scanning takes tens of seconds here; linear takes milliseconds.
    expect(performance.now() - started).toBeLessThan(2_000);
  });

  it('tolerates a body that is not the expected object', () => {
    for (const body of [null, undefined, 'query', 42, [], { query: 123 }, { query: null }]) {
      expect(estimateComplexity(body)).toBe(1);
    }
    expect(estimateComplexity({ query: 'query Q { a { b } }', variables: 'nope' })).toBe(10);
  });
});

describe('checkRateLimit', () => {
  beforeEach(() => {
    runPipeline.mockReset();
    incrby.mockClear();
  });

  it('charges the single-request maximum for a complexity Redis could not count', async () => {
    runPipeline.mockResolvedValue([
      [null, 1],
      [null, 10_000],
    ]);

    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, -1]) {
      incrby.mockClear();
      const { headers } = await checkRateLimit('user-1', bad);
      expect(incrby).toHaveBeenCalledWith(expect.any(String), 10_000);
      expect(headers['X-Complexity']).toBe('10000');
    }

    incrby.mockClear();
    await checkRateLimit('user-1', 12);
    expect(incrby).toHaveBeenCalledWith(expect.any(String), 12);
  });
});
