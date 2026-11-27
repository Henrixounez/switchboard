import type { SectionLine, SectionRef } from '../gitlab/lot3.ts';

/** The section shows at most this many lines, and none below SECTION_MIN_ROWS terminal rows: the cursor can only reach what is drawn. */
export const SECTION_MAX_LINES = 8;
export const SECTION_MIN_ROWS = 12;

/** One GitLab line the cursor can stand on. `key` is the line's identity across frames (`kind:id`). */
export interface GlTarget { key: string; ref: SectionRef; url: string | undefined; text: string }

export const refKey = (r: SectionRef): string => r.kind + ':' + r.id;

/** The lines of the section that have an item behind them (a merge request, a pipeline, a todo), in display order. */
export function glTargets(lines: SectionLine[] | undefined, rows: number): GlTarget[] {
  if (!lines || rows < SECTION_MIN_ROWS) return [];
  return lines.slice(0, SECTION_MAX_LINES).flatMap((l) => (l.ref ? [{ key: refKey(l.ref), ref: l.ref, url: l.url, text: l.text }] : []));
}

/** What a flash calls the line: "!219", "todo !9661", "lokki-caisse master". */
export function glLabel(t: GlTarget): string {
  const short = (p: string) => p.split('/').pop() || p;
  switch (t.ref.kind) {
    case 'mr': return '!' + (t.ref.id.split('!').pop() ?? '?');
    case 'todo': return 'todo' + (/!\d+/.exec(t.text)?.[0] ? ' ' + /!\d+/.exec(t.text)![0] : '');
    case 'todos': return 'todos';
    default: return short(t.ref.id) + ' master';
  }
}

/** Not a write: open the line's url, or copy it. The url is the argv's only variable part, so anything but https:// is refused. */
export function glLink(kind: 'open' | 'copy-url', url: string | null | undefined, label: string): { argv: string[]; stdin?: string; flash: string } {
  if (!url) return { argv: [], flash: 'no link on this line' };
  if (!/^https:\/\/\S+$/.test(url)) return { argv: [], flash: 'refused: ' + label + ' has no https:// url' };
  return kind === 'open'
    ? { argv: ['open', url], flash: 'opened ' + label }
    : { argv: ['pbcopy'], stdin: url, flash: 'copied the url of ' + label };
}
