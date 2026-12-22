import { randomUUID } from 'node:crypto';
import { createWriteStream, mkdirSync, unlink } from 'node:fs';
import { join } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { NextRequest } from 'next/server';
import { NextResponse } from 'next/server';
import { env } from '@/server/lib/env';
import { sniffFileType } from '@/server/lib/file-signature';
import { prisma } from '@/server/lib/prisma';
import { readBodyCapped } from '@/server/lib/request-security';
import { getUploadDir } from '@/server/lib/upload-dir';
import { UUID_RE } from '@/server/lib/uuid';
import { isOrgAdmin, requireAuthContext } from '@/server/middleware/auth';
import { checkFixedWindow } from '@/server/middleware/rate-limit';
import { apiScopesAllowWrite } from '@/server/services/auth.service';
import {
  AVATAR_EXTENSIONS,
  AVATAR_KEY_PREFIX,
  documentKeyPrefix,
  FileService,
  LOGO_KEY_PREFIX,
  MAX_AVATAR_SIZE,
} from '@/server/services/file.service';

const MAX_FILE_SIZE = 25 * 1024 * 1024; // 25 MB
// Multipart boundaries, part headers and the optional issueId/projectId
// fields — generous, and still three orders of magnitude below a body that
// could hurt.
const MULTIPART_SLACK = 64 * 1024;
const UPLOADS_PER_MINUTE = 60;

// Allow-list of file extensions we accept. Mirrors the SAFE_MIME map in
// /api/uploads/[...path]/route.ts so we never persist a file the
// download endpoint can't serve safely. Anything outside this set is
// rejected at write time rather than stored and silently served as
// application/octet-stream forever.
const ALLOWED_EXT = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'pdf', 'svg']);

// Ensure the directory exists once at module load rather than on every request.
const uploadDir = getUploadDir();
mkdirSync(uploadDir, { recursive: true });

function getAppUrl(): string {
  return env.APP_URL.replace(/\/$/, '');
}

/**
 * POST /api/upload
 *
 * Accepts multipart/form-data with fields:
 *   file     - the file blob (required)
 *   issueId  - UUID of the issue to attach to (optional)
 *   projectId - UUID of the project to attach to (optional)
 *   documentId - UUID of the document whose text gets the image (optional; needs
 *              the right to edit it, and is read by whoever may read it)
 *   purpose  - "avatar" for a profile picture: image types only, 2 MB cap,
 *              no parent; readable by co-members of the uploader's orgs
 *              "logo" for a workspace logo (owner/admin): same types and cap,
 *              readable by members once it is the workspace's logo
 *
 * Returns: { id, name, url, size, mimeType }
 */
export async function POST(req: NextRequest) {
  // Routed through requireAuthContext (not a raw verifyAccessToken call) so
  // a deactivated user or a suspended/archived org can't keep uploading
  // files off a still-valid JWT — see sync/bootstrap/route.ts for the same
  // reasoning. Also picks up API-key (`bil_...`) auth for free.
  const authResult = await requireAuthContext(req, prisma);
  if ('response' in authResult) {
    return authResult.response;
  }
  const authCtx = authResult.ctx;
  // Mirror /api/graphql's mutation gate: a request authenticated via API key
  // (bil_...) rather than a user session carries `apiKeyScopes`, and uploading
  // a file is a write — a read-only key must not be able to do it. Session/JWT
  // auth leaves apiKeyScopes null, so ordinary logged-in users are unaffected.
  if (authCtx.apiKeyScopes != null && !apiScopesAllowWrite(authCtx.apiKeyScopes)) {
    return NextResponse.json({ error: 'API key lacks the "write" scope' }, { status: 403 });
  }
  const { userId, orgId } = authCtx;

  const { exceeded } = await checkFixedWindow(`rl:upload:${userId}`, UPLOADS_PER_MINUTE, 60);
  if (exceeded) {
    return NextResponse.json(
      { error: 'Too many uploads — try again in a minute' },
      { headers: { 'Retry-After': '60' }, status: 429 },
    );
  }

  // `req.formData()` materialises the whole multipart body before the
  // per-file size check below can run, and a chunked body declares no length to
  // reject on — so read it under a hard cap first. The multipart framing adds a
  // little, hence the slack.
  let formData: FormData;
  try {
    const body = await readBodyCapped(req, MAX_FILE_SIZE + MULTIPART_SLACK);
    if (!body) {
      return NextResponse.json(
        { error: `File exceeds ${MAX_FILE_SIZE / 1024 / 1024} MB limit` },
        { status: 413 },
      );
    }
    formData = await new Response(new Uint8Array(body), {
      headers: { 'Content-Type': req.headers.get('content-type') ?? '' },
    }).formData();
  } catch {
    return NextResponse.json({ error: 'Invalid form data' }, { status: 400 });
  }

  const file = formData.get('file');
  if (!(file instanceof File)) {
    return NextResponse.json({ error: 'Missing file field' }, { status: 400 });
  }

  if (file.size > MAX_FILE_SIZE) {
    return NextResponse.json(
      { error: `File exceeds ${MAX_FILE_SIZE / 1024 / 1024} MB limit` },
      { status: 413 },
    );
  }

  const purpose = formData.get('purpose');
  const isLogo = purpose === 'logo';
  if (isLogo && !isOrgAdmin(authCtx)) {
    return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
  }
  // A picture with no parent: a profile avatar or a workspace logo.
  const isAvatar = purpose === 'avatar' || isLogo;
  if (isAvatar && file.size > MAX_AVATAR_SIZE) {
    return NextResponse.json(
      { error: `Image exceeds ${MAX_AVATAR_SIZE / 1024 / 1024} MB limit` },
      { status: 413 },
    );
  }

  const issueId = isAvatar ? null : formData.get('issueId');
  const projectId = isAvatar ? null : formData.get('projectId');

  const documentId = isAvatar ? null : formData.get('documentId');

  for (const parentId of [issueId, projectId, documentId]) {
    if (parentId !== null && !(typeof parentId === 'string' && UUID_RE.test(parentId))) {
      return NextResponse.json(
        { error: 'Invalid issueId, projectId or documentId' },
        { status: 400 },
      );
    }
  }

  // A document's file has no other parent, whose readers would then get it too.
  if (documentId && (issueId || projectId)) {
    return NextResponse.json({ error: 'A file has one parent' }, { status: 400 });
  }

  // Verify the caller can attach to the given issue/project (parallel lookups).
  // Both apply the visibility rule reads apply (private team, guest narrowing).
  const fileService = new FileService(prisma);
  const [issueOk, projectOk, documentOk] = await Promise.all([
    typeof issueId === 'string' ? fileService.canAttachToIssue(issueId, orgId, userId) : true,
    typeof projectId === 'string' ? fileService.canReadProject(projectId, orgId, userId) : true,
    typeof documentId === 'string'
      ? fileService.canAttachToDocument(documentId, orgId, userId)
      : true,
  ]);

  if (!(issueOk && projectOk && documentOk)) {
    return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
  }

  // Reject path-traversal-y names and disallowed extensions BEFORE writing
  // anything to disk. Filename is user-supplied — strip directory separators
  // and pull only the lowercased final extension.
  if (file.name.includes('/') || file.name.includes('\\') || file.name.includes('\x00')) {
    return NextResponse.json({ error: 'Invalid filename' }, { status: 400 });
  }
  const rawExt = file.name.includes('.') ? (file.name.split('.').pop()?.toLowerCase() ?? '') : '';
  if (!ALLOWED_EXT.has(rawExt)) {
    return NextResponse.json(
      { error: `File type not allowed (.${rawExt || 'no extension'})` },
      { status: 400 },
    );
  }

  if (isAvatar && !(AVATAR_EXTENSIONS as readonly string[]).includes(rawExt)) {
    return NextResponse.json({ error: 'Image must be a PNG, JPEG, GIF or WebP' }, { status: 400 });
  }
  if (isAvatar && !file.type.startsWith('image/')) {
    return NextResponse.json({ error: 'File must be an image' }, { status: 400 });
  }

  // The name and the declared type are the client's word. A picture that isn't one
  // would show as a broken image to everybody who sees it.
  let storedExt = rawExt;
  let mimeType = file.type || 'application/octet-stream';
  if (rawExt !== 'svg') {
    const actual = sniffFileType(new Uint8Array(await file.slice(0, 1024).arrayBuffer()));
    if (!actual || (actual.ext === 'pdf') !== (rawExt === 'pdf')) {
      return NextResponse.json(
        {
          code: 'CONTENT_MISMATCH',
          error: `The content of this file is not ${rawExt === 'pdf' ? 'a PDF' : 'a PNG, JPEG, GIF or WebP image'}`,
        },
        { status: 400 },
      );
    }
    // A JPEG named .png is served as what it is.
    storedExt = actual.ext;
    mimeType = actual.mimeType;
  }

  const id = randomUUID();
  const prefix = isLogo
    ? LOGO_KEY_PREFIX
    : isAvatar
      ? AVATAR_KEY_PREFIX
      : typeof documentId === 'string'
        ? documentKeyPrefix(documentId)
        : '';
  const key = `${prefix}${id}.${storedExt}`;
  const filePath = join(uploadDir, key);

  try {
    // Cap the *actual* number of bytes written. `file.size` is client-
    // declared via the multipart envelope; a lying client could stream
    // gigabytes past it. The Transform aborts the pipeline as soon as
    // the cumulative byte count exceeds MAX_FILE_SIZE.
    let bytesSeen = 0;
    const sizeGuard = new Transform({
      transform(chunk: Buffer, _enc, cb) {
        bytesSeen += chunk.length;
        if (bytesSeen > MAX_FILE_SIZE) {
          cb(new Error('file_too_large'));
          return;
        }
        cb(null, chunk);
      },
    });
    const readable = Readable.fromWeb(file.stream() as Parameters<typeof Readable.fromWeb>[0]);
    const writable = createWriteStream(filePath);
    await pipeline(readable, sizeGuard, writable);
  } catch (err) {
    // Clean up the partial file before responding so the directory
    // doesn't accumulate orphans on abuse.
    unlink(filePath, () => {});
    if ((err as Error).message === 'file_too_large') {
      return NextResponse.json(
        { error: `File exceeds ${MAX_FILE_SIZE / 1024 / 1024} MB limit` },
        { status: 413 },
      );
    }
    return NextResponse.json({ error: 'Failed to save file' }, { status: 500 });
  }

  const url = `${getAppUrl()}/api/uploads/${key}`;

  const record = await fileService.createFile(userId, {
    issueId: typeof issueId === 'string' ? issueId : undefined,
    key,
    mimeType,
    name: file.name,
    projectId: typeof projectId === 'string' ? projectId : undefined,
    size: file.size,
    url,
  });

  return NextResponse.json({
    id: record.id,
    mimeType: record.mimeType,
    name: record.name,
    size: record.size,
    url: record.url,
  });
}
