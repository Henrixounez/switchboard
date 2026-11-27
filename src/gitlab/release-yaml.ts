/**
 * A tiny YAML key reader, just enough for a Helm values file's image tag. Zero dependencies, and it refuses what it does not
 * understand (returns null) instead of guessing: tab indentation, a second document, an anchor or alias on the way,
 * a duplicated key, flow collections, block scalars, a key that holds a map.
 *
 * readYamlKey(text, 'image.tag') finds the key `tag` inside the mapping `image` at the top level, and returns its scalar as a
 * string (quotes removed, trailing "# comment" dropped, not type-converted: 1.10 stays "1.10").
 */

const KEY = (name: string) => new RegExp('^' + name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + ':(?:[ \\t]+(.*)|)$');

interface Line { indent: number; body: string }

function lines(text: string): Line[] | null {
  const out: Line[] = [];
  for (const raw of text.replace(/\r\n?/g, '\n').split('\n')) {
    if (/^\s*(#.*)?$/.test(raw)) continue;
    if (/^ *\t/.test(raw)) return null; // tabs are not YAML indentation
    if (/^(---|\.\.\.)(\s|$)/.test(raw)) {
      // a leading bare "---" is fine; any later marker starts another document: which one is meant?
      if (out.length > 0 || raw.trim() !== '---') return null;
      continue;
    }
    const m = /^( *)(.*)$/.exec(raw)!;
    out.push({ indent: m[1].length, body: m[2] });
  }
  return out;
}

/** The scalar after "key:", or null when it is not a plain or quoted single-line scalar. */
export function yamlScalar(rest: string): string | null {
  const s = rest.trim();
  if (s === '' || s.startsWith('#')) return null;
  const q = s[0];
  if (q === '"' || q === "'") {
    let i = 1;
    let val = '';
    for (;;) {
      if (i >= s.length) return null; // unterminated
      const c = s[i];
      if (q === '"' && c === '\\') {
        const n = s[i + 1];
        if (n === undefined) return null;
        val += n === 'n' ? '\n' : n === 't' ? '\t' : n;
        i += 2;
      } else if (q === "'" && c === "'" && s[i + 1] === "'") {
        val += "'";
        i += 2;
      } else if (c === q) {
        i++;
        break;
      } else {
        val += c;
        i++;
      }
    }
    const tail = s.slice(i);
    return tail === '' || /^\s+#/.test(tail) ? val : null;
  }
  if (/^[|>{\[&*!%@\`]/.test(s)) return null; // block scalar, flow collection, anchor, alias, tag, directive
  const val = s.replace(/\s+#.*$/, '').trimEnd();
  if (val === '' || /:(\s|$)/.test(val)) return null; // "a: b" would be a nested map on one line
  return val;
}

export function readYamlKey(text: string, path: string): string | null {
  const segs = path.split('.');
  if (segs.some((s) => !/^[A-Za-z0-9_-]+$/.test(s))) return null;
  const ls = lines(text);
  if (!ls) return null;
  let from = 0;
  let parentIndent = -1;
  for (let depth = 0; depth < segs.length; depth++) {
    const re = KEY(segs[depth]);
    let childIndent = -1;
    let found = -1;
    let i = from;
    for (; i < ls.length; i++) {
      const l = ls[i];
      if (l.indent <= parentIndent) break; // the parent's section is over
      if (childIndent < 0) childIndent = l.indent;
      if (l.indent < childIndent) return null; // inconsistent indentation
      if (l.indent > childIndent) continue; // deeper: somebody else's child
      if (l.body.startsWith('- ') || l.body === '-') return null; // a sequence where a mapping was expected
      if (re.test(l.body)) {
        if (found >= 0) return null; // duplicate key
        found = i;
      }
    }
    if (found < 0) return null;
    const rest = re.exec(ls[found].body)![1] ?? '';
    if (depth === segs.length - 1) return yamlScalar(rest);
    if (rest.trim() !== '' && !rest.trim().startsWith('#')) return null; // "image: x" holds a value, not a mapping
    from = found + 1;
    parentIndent = ls[found].indent;
  }
  return null;
}
