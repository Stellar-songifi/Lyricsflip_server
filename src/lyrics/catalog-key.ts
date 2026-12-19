/**
 * The catalogue identity of a song (R4-079): artist and title, trimmed,
 * lower-cased and with runs of whitespace collapsed, joined by U+001F (a
 * character that can't appear in either field and that Postgres text can
 * hold). "Adele / Hello" and " adele  / HELLO " are the same song.
 *
 * Keep this in step with the SQL backfill in
 * 1795100000002-AddLyricCatalogKey.ts.
 */
export const CATALOG_KEY_SEPARATOR = '\u001f';

const normalizePart = (value: string | null | undefined): string =>
  (value ?? '').replace(/\s+/g, ' ').trim().toLowerCase();

export function catalogKey(
  artist: string | null | undefined,
  songTitle: string | null | undefined,
): string {
  return `${normalizePart(artist)}${CATALOG_KEY_SEPARATOR}${normalizePart(songTitle)}`;
}
