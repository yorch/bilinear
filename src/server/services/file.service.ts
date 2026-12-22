import { unlink } from 'node:fs/promises';
import { join } from 'node:path';
import type { PrismaClient, File as PrismaFile } from '../../generated/prisma';
import { isDocumentVisible, isIssueVisible, isProjectVisible } from '../lib/entity-visibility';
import { childLogger } from '../lib/logger';
import { getSyncVisibility } from '../lib/sync-visibility';
import { getUploadDir } from '../lib/upload-dir';

const log = childLogger({ module: 'file' });

export interface FileCreateInput {
  issueId?: string;
  key: string;
  mimeType: string;
  name: string;
  projectId?: string;
  size: number;
  url: string;
}

/**
 * Avatars are the one upload with no issue/project parent. The server mints
 * their key with this prefix (a client cannot choose a key), which is how a
 * parent-less row is recognised as an avatar without a schema column.
 */
export const AVATAR_KEY_PREFIX = 'avatar-';
export const AVATAR_EXTENSIONS = ['png', 'jpg', 'jpeg', 'gif', 'webp'] as const;
export const MAX_AVATAR_SIZE = 2 * 1024 * 1024; // 2 MB

/**
 * A workspace logo has no issue/project parent either. It is readable only
 * while a workspace names it as its logo, and by that workspace's members.
 * Same types and size cap as an avatar.
 */
export const LOGO_KEY_PREFIX = 'logo-';

/**
 * An image in a document. There is no column for a document parent, so the key names
 * it: `doc-<document id>-<file id>.<ext>`.
 */
const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const DOCUMENT_KEY_PATTERN = new RegExp(`^doc-(${UUID})-${UUID}\\.`);
export const documentKeyPrefix = (documentId: string) => `doc-${documentId.toLowerCase()}-`;

const AVATAR_KEY_PATTERN = new RegExp(
  `^${AVATAR_KEY_PREFIX}[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\\.(${AVATAR_EXTENSIONS.join('|')})$`,
);

/**
 * The storage key of `url` when it is exactly `<appUrl>/api/uploads/<avatar key>`
 * — same origin, no query/fragment/userinfo — else null.
 */
export function avatarKeyFromUrl(url: string, appUrl: string): string | null {
  let parsed: URL;
  let base: URL;
  try {
    parsed = new URL(url);
    base = new URL(appUrl);
  } catch {
    return null;
  }
  if (
    parsed.origin !== base.origin ||
    parsed.search ||
    parsed.hash ||
    parsed.username ||
    parsed.password
  ) {
    return null;
  }
  const prefix = '/api/uploads/';
  if (!parsed.pathname.startsWith(prefix)) {
    return null;
  }
  const key = parsed.pathname.slice(prefix.length);
  return AVATAR_KEY_PATTERN.test(key) ? key : null;
}

export class FileNotFoundError extends Error {
  constructor() {
    super('File not found');
    this.name = 'FileNotFoundError';
  }
}

export class FileForbiddenError extends Error {
  constructor() {
    super('Forbidden: you do not own this file');
    this.name = 'FileForbiddenError';
  }
}

export class FileService {
  constructor(private prisma: PrismaClient) {}

  async createFile(uploaderId: string, input: FileCreateInput): Promise<PrismaFile> {
    return this.prisma.file.create({
      data: {
        issueId: input.issueId ?? null,
        key: input.key,
        mimeType: input.mimeType,
        name: input.name,
        projectId: input.projectId ?? null,
        size: input.size,
        uploaderId,
        url: input.url,
      },
    });
  }

  /**
   * Whether `userId` may read the issue `issue` (already known to be in the
   * caller's org): not in a private team they are outside of, and, as a guest,
   * only their own work. Fails closed when there is no user.
   */
  private async canReadIssue(
    issue: { assigneeId: string | null; creatorId: string | null; teamId: string },
    orgId: string,
    userId: string | undefined,
  ): Promise<boolean> {
    if (!userId) {
      return false;
    }
    return isIssueVisible(await getSyncVisibility(this.prisma, userId, orgId), issue);
  }

  /**
   * Write gate for `/api/upload`: the issue exists in `orgId`, `userId` is on its
   * team, and, as a guest, it is their own work. Reading a public team's issue
   * from outside does not let you attach to it. A refused and a missing issue
   * are indistinguishable to the caller.
   */
  async canAttachToIssue(issueId: string, orgId: string, userId: string): Promise<boolean> {
    const issue = await this.prisma.issue.findFirst({
      select: { assigneeId: true, creatorId: true, teamId: true },
      where: {
        id: issueId,
        organizationId: orgId,
        team: { memberships: { some: { userId } } },
      },
    });
    return !!issue && (await this.canReadIssue(issue, orgId, userId));
  }

  /**
   * Whether `userId` may read the project, and so its files, and attach to it:
   * it is in `orgId` and not hidden behind private teams.
   */
  async canReadProject(
    projectId: string,
    orgId: string,
    userId: string | undefined,
  ): Promise<boolean> {
    const project = await this.prisma.project.findFirst({
      select: { id: true },
      where: { id: projectId, organizationId: orgId },
    });
    return (
      !!project &&
      !!userId &&
      isProjectVisible(await getSyncVisibility(this.prisma, userId, orgId), projectId)
    );
  }

  /**
   * Write gate for a document's images: whoever may edit the document. For a team
   * document that is its team without the guests.
   */
  async canAttachToDocument(documentId: string, orgId: string, userId: string): Promise<boolean> {
    const document = await this.prisma.document.findFirst({
      select: { projectId: true, teamId: true },
      where: {
        archivedAt: null,
        id: documentId,
        OR: [{ teamId: null }, { team: { memberships: { some: { userId } } } }],
        organizationId: orgId,
      },
    });
    if (!document) {
      return false;
    }
    const vis = await getSyncVisibility(this.prisma, userId, orgId);
    return (
      isDocumentVisible(vis, document) &&
      !(document.teamId && vis.guestTeamIds.includes(document.teamId))
    );
  }

  private async canReadDocument(
    documentId: string,
    orgId: string,
    userId: string | undefined,
  ): Promise<boolean> {
    const document = await this.prisma.document.findFirst({
      select: { projectId: true, teamId: true },
      where: { id: documentId, organizationId: orgId },
    });
    return (
      !!document &&
      !!userId &&
      isDocumentVisible(await getSyncVisibility(this.prisma, userId, orgId), document)
    );
  }

  async getIssueFiles(issueId: string, orgId: string, userId?: string): Promise<PrismaFile[]> {
    // Scope to the caller's org AND the caller's visibility before returning
    // file metadata. Org membership alone let any member list (and then
    // download) the attachments of a private team's issue.
    const issue = await this.prisma.issue.findFirst({
      select: { assigneeId: true, creatorId: true, id: true, teamId: true },
      where: { id: issueId, organizationId: orgId },
    });
    if (!issue || !(await this.canReadIssue(issue, orgId, userId))) {
      return [];
    }
    return this.prisma.file.findMany({
      orderBy: { createdAt: 'asc' },
      where: { issueId },
    });
  }

  async deleteFile(fileId: string, userId: string, orgId: string): Promise<PrismaFile> {
    const file = await this.prisma.file.findUnique({ where: { id: fileId } });
    if (!file) {
      throw new FileNotFoundError();
    }
    if (file.uploaderId !== userId) {
      throw new FileForbiddenError();
    }
    // Confirm the file's parent issue/project belongs to orgId — otherwise
    // an uploader who has since left an org could still mutate the row.
    if (file.issueId) {
      const ok = await this.prisma.issue.findFirst({
        select: { id: true },
        where: { id: file.issueId, organizationId: orgId },
      });
      if (!ok) {
        throw new FileForbiddenError();
      }
    } else if (file.projectId) {
      const ok = await this.prisma.project.findFirst({
        select: { id: true },
        where: { id: file.projectId, organizationId: orgId },
      });
      if (!ok) {
        throw new FileForbiddenError();
      }
    } else {
      // Orphan file — refuse rather than allow the legacy uploader-only path
      // to mutate a row that nothing else references.
      throw new FileForbiddenError();
    }

    return this.prisma.file.delete({ where: { id: fileId } });
  }

  /**
   * Whether `userId` may set `url` as a workspace logo. An external address is
   * allowed; one served by this app must be their own logo upload.
   */
  async canUseAsLogo(url: string, userId: string): Promise<boolean> {
    if (!url.includes('/api/uploads/')) {
      return true;
    }
    const file = await this.prisma.file.findFirst({
      select: { key: true },
      where: { issueId: null, projectId: null, uploaderId: userId, url },
    });
    return !!file?.key.startsWith(LOGO_KEY_PREFIX);
  }

  /** Delete a replaced logo, row and bytes, unless a workspace still uses it. Best-effort. */
  async discardLogo(url: string): Promise<void> {
    try {
      const file = await this.prisma.file.findFirst({
        where: { issueId: null, projectId: null, url },
      });
      if (!file?.key.startsWith(LOGO_KEY_PREFIX)) {
        return;
      }
      if (
        await this.prisma.organization.findFirst({ select: { id: true }, where: { logoUrl: url } })
      ) {
        return;
      }
      await this.prisma.file.delete({ where: { id: file.id } });
      await unlink(join(getUploadDir(), file.key));
    } catch (err) {
      log.warn({ err }, 'could not discard a replaced logo');
    }
  }

  /**
   * Fetches a file by its storage key and verifies it belongs to the caller's
   * org via the attached issue or project. Returns null when the file is not
   * found or is cross-org.
   *
   * File has a Prisma relation to Issue but not to Project (see
   * prisma/schema.prisma). We therefore look up the file, then verify
   * ownership via whichever parent is set.
   */
  async findByKeyInOrg(key: string, orgId: string, userId?: string): Promise<PrismaFile | null> {
    const file = await this.prisma.file.findFirst({
      where: { key },
    });
    if (!file) {
      return null;
    }
    if (file.issueId) {
      const issue = await this.prisma.issue.findFirst({
        select: { assigneeId: true, creatorId: true, teamId: true },
        where: { id: file.issueId, organizationId: orgId },
      });
      return issue && (await this.canReadIssue(issue, orgId, userId)) ? file : null;
    }
    if (file.projectId) {
      return (await this.canReadProject(file.projectId, orgId, userId)) ? file : null;
    }
    // A logo is shown in the switcher, so it is readable by its workspace's
    // members whichever workspace their session is in.
    if (file.key.startsWith(LOGO_KEY_PREFIX)) {
      if (!userId) {
        return null;
      }
      const org = await this.prisma.organization.findFirst({
        select: { id: true },
        where: { logoUrl: file.url, members: { some: { userId } } },
      });
      return org ? file : null;
    }
    // An avatar is shown to everyone the uploader works with, so it is readable
    // from any org the uploader belongs to — and from no other.
    if (file.uploaderId && file.key.startsWith(AVATAR_KEY_PREFIX)) {
      const member = await this.prisma.organizationMember.findFirst({
        select: { userId: true },
        where: { organizationId: orgId, userId: file.uploaderId },
      });
      return member ? file : null;
    }
    const documentId = DOCUMENT_KEY_PATTERN.exec(file.key)?.[1];
    if (documentId) {
      return (await this.canReadDocument(documentId, orgId, userId)) ? file : null;
    }
    // Any other orphan (no parent issue/project) — treat as inaccessible.
    return null;
  }
}
