/**
 * Write text to the clipboard and say whether it worked. `navigator.clipboard`
 * is undefined outside a secure context (a self-hosted instance on plain HTTP),
 * and the write rejects without permission or focus; neither may throw at the
 * caller, and neither may be reported as a copy.
 */
export async function copyToClipboard(text: string): Promise<boolean> {
  try {
    if (!navigator.clipboard) {
      return false;
    }
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}
