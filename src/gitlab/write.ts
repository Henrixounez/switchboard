import { sanitize } from './sanitize.ts';
import { glabWrite, type GlabDeps } from './glab.ts';
import type { Mr } from './types.ts';

export type WriteKind = 'draft' | 'reviewer' | 'label-add' | 'label-remove' | 'resolve';

export const WRITES_OFF = 'write actions are off — set gitlab.writeActions';

type Target = Pick<Mr, 'iid' | 'projectPath' | 'title' | 'draft'>;
type Request = { method: 'PUT' | 'POST'; path: string; fields: Record<string, string> };

const DRAFT_PREFIX = /^\s*(draft:|\[draft\]|\(draft\))\s*/i;

export function writeRequest(kind: WriteKind, mr: Target, arg: string | null): Request | { error: string } {
  const mrPath = 'projects/' + encodeURIComponent(mr.projectPath) + '/merge_requests/' + mr.iid;
  switch (kind) {
    case 'draft':
      return { method: 'PUT', path: mrPath, fields: { title: mr.draft ? mr.title.replace(DRAFT_PREFIX, '') : 'Draft: ' + mr.title } };
    case 'reviewer': {
      const user = (arg ?? '').replace(/^@/, '');
      if (!/^[A-Za-z0-9_.-]{1,255}$/.test(user)) return { error: 'not a GitLab username' };
      return { method: 'POST', path: mrPath + '/notes', fields: { body: '/assign_reviewer @' + user } };
    }
    case 'label-add':
    case 'label-remove': {
      const label = (arg ?? '').trim();
      if (!label) return { error: 'no label given' };
      if (/[,\r\n\0]/.test(label)) return { error: 'a label has no comma or newline' };
      return { method: 'PUT', path: mrPath, fields: { [kind === 'label-add' ? 'add_labels' : 'remove_labels']: label } };
    }
    case 'resolve': {
      if (!/^[0-9a-f]{8,64}$/i.test(arg ?? '')) return { error: 'not a discussion id' };
      return { method: 'PUT', path: mrPath + '/discussions/' + arg, fields: { resolved: 'true' } };
    }
  }
}

function describe(kind: WriteKind, mr: Target, arg: string | null): { done: string; failed: string } {
  const bang = '!' + mr.iid;
  const label = (arg ?? '').trim();
  const user = (arg ?? '').replace(/^@/, '');
  switch (kind) {
    case 'draft': return mr.draft
      ? { done: bang + ' marked ready', failed: 'mark ' + bang + ' ready' }
      : { done: bang + ' marked as draft', failed: 'mark ' + bang + ' as draft' };
    case 'reviewer': return { done: 'asked @' + user + ' to review ' + bang, failed: 'ask @' + user + ' to review ' + bang };
    case 'label-add': return { done: 'added label ' + label + ' to ' + bang, failed: 'add label ' + label + ' to ' + bang };
    case 'label-remove': return { done: 'removed label ' + label + ' from ' + bang, failed: 'remove label ' + label + ' from ' + bang };
    case 'resolve': return { done: 'resolved thread on ' + bang, failed: 'resolve thread on ' + bang };
  }
}

export async function writeAction(kind: WriteKind, mr: Target, arg: string | null, deps: { glab: GlabDeps; writeActions: boolean }): Promise<{ ok: boolean; flash: string }> {
  if (!deps.writeActions) return { ok: false, flash: WRITES_OFF };
  const say = describe(kind, mr, arg);
  const req = writeRequest(kind, mr, arg);
  if ('error' in req) return { ok: false, flash: 'could not ' + say.failed + ': ' + req.error };
  const r = await glabWrite(req.method, req.path, req.fields, { ...deps.glab, writeActions: true });
  if (r.status === 'ok') return { ok: true, flash: say.done };
  // No retry on any failure: a rejected token or a refused write does not get better by repeating it.
  const why = r.status === 'auth' ? 'not signed in to GitLab (auth)' : (r.error ?? r.status);
  return { ok: false, flash: sanitize('could not ' + say.failed + ': ' + why).replace(/\n/g, ' ') }; // server text: never raw to the terminal
}

/** Not writes: allowed whatever gitlab.writeActions says. The URL is the argv's only variable part, so anything but https:// is refused. */
export function openOrCopy(kind: 'open' | 'copy-url', mr: Pick<Mr, 'iid' | 'webUrl'>): { argv: string[]; stdin?: string; flash: string } {
  if (!/^https:\/\/\S+$/.test(mr.webUrl)) return { argv: [], flash: 'refused: !' + mr.iid + ' has no https:// url' };
  return kind === 'open'
    ? { argv: ['open', mr.webUrl], flash: 'opened !' + mr.iid }
    : { argv: ['pbcopy'], stdin: mr.webUrl, flash: 'copied the url of !' + mr.iid };
}
