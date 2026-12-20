import { registerDecorator, ValidationOptions } from 'class-validator';

/**
 * Snippet length unit (R4-082): user-perceived characters (extended grapheme
 * clusters), not UTF-16 code units. An emoji such as a joined astronaut emoji or a letter with
 * a combining accent counts as one character, so the 150-character limit
 * means the same thing in validation, single create and bulk import, and a
 * generated clue is never cut through the middle of a character.
 */
const segmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' });

function graphemes(text: string): string[] {
  return Array.from(segmenter.segment(text), (s) => s.segment);
}

/** Length of `text` in grapheme clusters. */
export function snippetLength(text: string): number {
  return graphemes(text).length;
}

/**
 * Cut `text` to at most `max` grapheme clusters, always on a complete
 * character boundary, then trim surrounding whitespace.
 */
export function truncateSnippet(text: string, max: number): string {
  const parts = graphemes(text.trim());
  if (parts.length <= max) return parts.join('');
  return parts.slice(0, max).join('').trim();
}

/** class-validator: at most `max` grapheme clusters. */
export function MaxGraphemes(max: number, options?: ValidationOptions) {
  return (object: object, propertyName: string) =>
    registerDecorator({
      name: 'maxGraphemes',
      target: object.constructor,
      propertyName,
      constraints: [max],
      options: {
        message: `${propertyName} must be at most ${max} characters`,
        ...options,
      },
      validator: {
        validate: (value: unknown) =>
          typeof value !== 'string' || snippetLength(value) <= max,
      },
    });
}
