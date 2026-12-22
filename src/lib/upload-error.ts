type Translate = (key: string) => string;

/** What to tell someone whose upload `/api/upload` refused, from its answer. */
export function uploadErrorMessage(
  t: Translate,
  body: { code?: string; error?: string } | null,
  fallback: string,
): string {
  return body?.code === 'CONTENT_MISMATCH'
    ? t('errors.uploadContentMismatch')
    : (body?.error ?? fallback);
}
