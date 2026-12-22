import type { Issue, PrismaClient } from '../../generated/prisma';
import { type ConfigReader, DEFAULTS_ONLY_CONFIG } from '../config/reader';
import { type AiProvider, resolveAiProvider } from '../lib/ai-provider';
import { childLogger } from '../lib/logger';
import { checkFixedWindow } from '../middleware/rate-limit';
import type { SearchService } from './search.service';

const log = childLogger({ module: 'ai' });

/** Give up on a stalled provider: the caller is holding a request open for it. */
const AI_REQUEST_TIMEOUT_MS = 30_000;
const AI_LIMIT_WINDOW_SECONDS = 60 * 60;

/** Thrown when AI is not configured/enabled — resolver maps to FORBIDDEN. */
export class AiDisabledError extends Error {
  constructor() {
    super('AI features are not enabled for this workspace');
    this.name = 'AiDisabledError';
  }
}

/** Thrown when the upstream model call fails — resolver maps to BAD_USER_INPUT. */
export class AiRequestError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AiRequestError';
  }
}

/** Thrown when the caller or their workspace used up the hourly allowance — RATELIMITED. */
export class AiRateLimitedError extends Error {
  constructor() {
    super('AI request limit reached — try again later');
    this.name = 'AiRateLimitedError';
  }
}

export interface DuplicateCandidate {
  id: string;
  identifier: string;
  title: string;
}

/**
 * AI assistant features backed by a pluggable provider (Anthropic Messages by
 * default, or any OpenAI-compatible Chat Completions endpoint — selected with
 * `AI_PROVIDER`; see `ai-provider.ts`). Stateless — every call resolves the
 * provider from the environment (its credentials gate availability) and reads
 * the per-org `aiEnabled` flag. Network calls happen at request time and are
 * never persisted; resolvers expose the results as plain payloads (no
 * SyncAction, since nothing is written to the replicated dataset).
 */
export class AiService {
  constructor(
    private prisma: PrismaClient,
    private search: SearchService,
    private config: ConfigReader = DEFAULTS_ONLY_CONFIG,
  ) {}

  /**
   * Resolved per call so provider/model/credential changes take effect live —
   * from the config registry first, then the environment. Not memoised: the
   * point of putting these on the registry was that switching model during an
   * incident should not need a redeploy, and a cached provider would defeat it.
   */
  private async getProvider(): Promise<AiProvider> {
    const [provider, anthropicModel, openaiModel] = await Promise.all([
      this.config.get<string>('ai.provider'),
      this.config.get<string>('ai.anthropicModel'),
      this.config.get<string>('ai.openaiModel'),
    ]);
    return resolveAiProvider({ anthropicModel, openaiModel, provider });
  }

  /**
   * Server-side: are credentials for the active provider configured?
   *
   * Credentials are env-only and redacted, so this checks presence without
   * ever reading a value through the config chain.
   */
  async isConfigured(): Promise<boolean> {
    return (await this.getProvider()).isConfigured();
  }

  /** Both a server key AND the per-org toggle are required. */
  async assertEnabled(orgId: string): Promise<void> {
    if (!(await this.isConfigured())) {
      throw new AiDisabledError();
    }
    const org = await this.prisma.organization.findUnique({
      select: { aiEnabled: true },
      where: { id: orgId },
    });
    if (!org?.aiEnabled) {
      throw new AiDisabledError();
    }
  }

  /**
   * Count one request against the caller's and the workspace's hourly
   * allowance. The per-user window comes first, so someone already over theirs
   * cannot keep draining what the rest of the workspace shares.
   */
  async consumeAllowance(orgId: string, userId: string): Promise<void> {
    const [perUser, perOrg] = await Promise.all([
      this.config.getInt('ai.maxRequestsPerUserPerHour', { orgId }),
      this.config.getInt('ai.maxRequestsPerOrgPerHour', { orgId }),
    ]);
    const windows = [
      { key: `rl:ai:org:${orgId}:user:${userId}`, limit: perUser },
      { key: `rl:ai:org:${orgId}`, limit: perOrg },
    ];
    for (const { key, limit } of windows) {
      if ((await checkFixedWindow(key, limit, AI_LIMIT_WINDOW_SECONDS)).exceeded) {
        throw new AiRateLimitedError();
      }
    }
  }

  /**
   * Single-turn completion against the Messages API. Kept private so callers
   * go through the task-specific helpers below, which own their prompts.
   */
  private async complete(system: string, user: string, maxTokens: number): Promise<string> {
    const provider = await this.getProvider();
    const { url, init } = provider.buildRequest(system, user, maxTokens);
    let res: Response;
    try {
      // The signal covers reading the body as well as the headers.
      res = await fetch(url, { ...init, signal: AbortSignal.timeout(AI_REQUEST_TIMEOUT_MS) });
    } catch (err) {
      log.error({ err, provider: provider.name }, 'AI provider request failed');
      throw new AiRequestError('Failed to reach the AI provider');
    }
    if (!res.ok) {
      const detail = await res.text().catch(() => '');
      log.error({ detail, provider: provider.name, status: res.status }, 'AI provider error');
      throw new AiRequestError(`AI provider returned ${res.status}`);
    }
    let data: unknown;
    try {
      data = await res.json();
    } catch (err) {
      log.error({ err, provider: provider.name }, 'AI provider response unreadable');
      throw new AiRequestError('The AI provider did not return a usable response');
    }
    return provider.parseResponse(data).trim();
  }

  /** Suggest a concise issue title from a free-form description. */
  async suggestTitle(description: string): Promise<string> {
    const trimmed = description.trim();
    if (!trimmed) {
      throw new AiRequestError('Description is empty');
    }
    const system =
      'You write concise, specific issue tracker titles. Reply with ONLY the title — ' +
      'no quotes, no trailing punctuation, at most 80 characters, imperative mood.';
    const text = await this.complete(system, `Description:\n${trimmed.slice(0, 4000)}`, 64);
    // Take the first line, then strip wrapping quotes/backticks and clamp.
    return (text.split('\n')[0] ?? '')
      .trim()
      .replace(/^["'`]+|["'`]+$/g, '')
      .trim()
      .slice(0, 200);
  }

  /** Summarize an issue (title + description) into a short paragraph. */
  async summarizeIssue(orgId: string, issueId: string): Promise<string> {
    const issue = await this.prisma.issue.findFirst({
      select: { description: true, identifier: true, organizationId: true, title: true },
      where: { id: issueId, organizationId: orgId },
    });
    if (!issue) {
      throw new AiRequestError('Issue not found');
    }
    const system =
      'You summarize software issues for busy teammates. Reply with a 1-3 sentence ' +
      'plain-text summary capturing the problem and any decisions. No preamble.';
    const body = `Title: ${issue.title}\n\nDescription:\n${(issue.description ?? '').slice(0, 8000)}`;
    return this.complete(system, body, 256);
  }

  /**
   * Find likely duplicates of an issue. Retrieves candidates via full-text
   * search on the title (cheap, bounded) and asks the model to keep only the
   * genuine duplicates, returning their identifiers. Resolves identifiers back
   * to issue rows for the caller.
   */
  async findDuplicates(orgId: string, issueId: string): Promise<DuplicateCandidate[]> {
    const issue = await this.prisma.issue.findFirst({
      select: { id: true, organizationId: true, title: true },
      where: { id: issueId, organizationId: orgId },
    });
    if (!issue) {
      throw new AiRequestError('Issue not found');
    }
    const candidates = (await this.search.searchIssues(orgId, issue.title, 15))
      .filter(c => c.id !== issue.id)
      .slice(0, 12);
    if (candidates.length === 0) {
      return [];
    }
    const list = candidates.map(c => `${c.identifier}: ${c.title}`).join('\n');
    const system =
      'You detect duplicate issues. Given a target issue and candidates, reply with a ' +
      'comma-separated list of the identifiers (e.g. ENG-12) that are genuine duplicates ' +
      'of the target. Reply with "none" if there are no duplicates. Identifiers only.';
    const answer = await this.complete(
      system,
      `Target: ${issue.title}\n\nCandidates:\n${list}`,
      128,
    );
    if (/^\s*none\s*$/i.test(answer)) {
      return [];
    }
    const picked = new Set(
      answer
        .toUpperCase()
        .match(/[A-Z][A-Z0-9]{1,9}-\d+/g)
        ?.map(s => s.trim()) ?? [],
    );
    return candidates
      .filter((c): c is Issue => picked.has(c.identifier.toUpperCase()))
      .map(c => ({ id: c.id, identifier: c.identifier, title: c.title }));
  }
}
