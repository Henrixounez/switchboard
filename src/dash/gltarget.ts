import type { SectionLine, SectionRef } from '../gitlab/lot3.ts';


/** One GitLab line the cursor can stand on. `key` is the line's identity across frames (`kind:id`). */
export interface GlTarget {
  key: string;
  ref: SectionRef;
  url: string | undefined;
  text: string;
  tone?: SectionLine['tone'];
  /** The unseen dot's signature (MR rows): the dot shows when it differs from the one the user last landed on. */
  sig?: string;
  /** An MR row of the GitLab tab: its owning agent (session id), whether its pipeline is red, its alerts snoozed, a retry allowed. */
  mr?: { agentId: string | null; red: boolean; redAt: number; snoozed: boolean; retry: boolean };
  /** A collapsed group (Reviews for me, Todos): its key; → / enter opens it. */
  group?: string;
  /** A line inside an open group: the group's key (← folds it back). */
  parent?: string;
  /** A pinned project's line whose release chain has a failed job (its name). */
  releaseFailed?: string;
}

export const refKey = (r: SectionRef): string => r.kind + ':' + r.id;

/** Every line of the GitLab tab that has an item behind it, in display order (the tab shows them all). */
export function tabTargets(lines: SectionLine[] | undefined): GlTarget[] {
  return (lines ?? []).flatMap((l) => (l.ref ? [{ key: refKey(l.ref), ref: l.ref, url: l.url, text: l.text, tone: l.tone }] : []));
}

/** What a flash calls the line: "!219", "todo !9661", "lokki-caisse master". */
export function glLabel(t: GlTarget): string {
  const short = (p: string) => p.split('/').pop() || p;
  switch (t.ref.kind) {
    case 'mr': return '!' + (t.ref.id.split('!').pop() ?? '?');
    case 'todo': return 'todo' + (/!\d+/.exec(t.text)?.[0] ? ' ' + /!\d+/.exec(t.text)![0] : '');
    case 'todos': return 'todos';
    case 'project': return short(t.ref.id);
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
