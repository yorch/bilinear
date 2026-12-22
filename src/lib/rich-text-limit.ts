/**
 * Character-length cap for rich text (issue description, comment, document). The
 * server refuses more; the editor says so before the text gets there.
 */
export const MAX_RICH_TEXT_LENGTH = 100_000;
