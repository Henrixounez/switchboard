/** Patchbay: the colours of the new interface. Every colour a view uses is named here. */

export const INK = {
  /** The ground of every screen. */
  bg: '#10211D',
  /** A raised surface (a tile), and the selected row on it. */
  up: '#1A302A',
  hi: '#24413A',
  /** Text: main, secondary, faint; and lines that are only structure. */
  ink: '#F5EDDC',
  mut: '#A9BDB2',
  dim: '#7C9489',
  line: '#35524A',
  /** Text on a bright fill. */
  dark: '#10211D',
} as const;

export const CORD = {
  coral: '#FF8066', sky: '#6CC7F5', lime: '#B5DB5A', sun: '#FFCF56', violet: '#B9A3FF', pink: '#F59CC8', sand: '#DCCBA6', red: '#FF5C5C',
} as const;

/** Red means failed and sand means "no session", so neither is ever a session's own colour. */
const SESSION_CORDS = [CORD.coral, CORD.sky, CORD.lime, CORD.sun, CORD.violet, CORD.pink];

/** A session's colour, from its `sb <n>` number: the same on every view. */
export function cordOf(n: number): string {
  return SESSION_CORDS[(((n - 1) % SESSION_CORDS.length) + SESSION_CORDS.length) % SESSION_CORDS.length];
}

/** How full a limit is: calm, watch it, nearly gone. */
export function gaugeColor(pct: number): string {
  return pct >= 90 ? CORD.red : pct >= 70 ? CORD.sun : CORD.lime;
}
