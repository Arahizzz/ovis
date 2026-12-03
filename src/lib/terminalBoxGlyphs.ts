/**
 * Box-drawing, block, and Powerline separator characters that the terminal renderer draws
 * directly instead of taking from a font.
 */

const POWERLINE_FIRST = 0xe0b0;
const POWERLINE_LAST = 0xe0b7;

export function isBoxGlyph(char: string): boolean {
  const code = char.codePointAt(0) ?? 0;
  if (code >= POWERLINE_FIRST && code <= POWERLINE_LAST) return true;
  if (code >= 0x2580 && code <= 0x259f) return true;
  return code >= 0x2500 && code <= 0x257f && (code < 0x2571 || code > 0x2573);
}
