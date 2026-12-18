/**
 * Adds pasted status lines (one per line, a leading emoji then the text) to the French startup pack in src/slack/packs.fr.ts.
 *   pbpaste | node --experimental-strip-types scripts/add-lines.mjs            dry run: what would be added, what is skipped and why
 *   pbpaste | node --experimental-strip-types scripts/add-lines.mjs --write    appends the rows (then commit)
 * Options: --skip N and --limit N take a slice of the pasted lines (the quality of a long batch often fades near the end).
 * A line is skipped when its emoji has no known Slack shortcode, when it is too long (over 100 characters, Slack's limit, or with ! ? or parentheses),
 * when the library already holds it, or when it nearly repeats one (see nearDuplicate in src/slack/fresh.ts).
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { GLYPHS, STATUS_MAX, packTexts } from '../src/slack/packs.ts';
import { nearDuplicate, wordSet } from '../src/slack/fresh.ts';

const args = process.argv.slice(2);
const num = (flag) => { const i = args.indexOf(flag); return i < 0 ? undefined : Number(args[i + 1]); };
const write = args.includes('--write');
const skip = num('--skip') ?? 0;
const limit = num('--limit') ?? Infinity;
const FILE = fileURLToPath(new URL('../src/slack/packs.fr.ts', import.meta.url));
const END = '  ],\n  focus: [';

const vs = new RegExp(String.fromCharCode(65039), 'g');
const strip = (s) => s.replace(vs, '');
const byGlyph = {};
for (const [g, c] of Object.entries(GLYPHS)) byGlyph[strip(g)] = c;

const input = readFileSync(0, 'utf8').split('\n').map((l) => l.trim()).filter(Boolean).slice(skip, skip + limit);
const known = packTexts('startup', 'fr');
const seen = new Set(known.map((t) => t.toLowerCase()));
const words = known.map(wordSet);
const rows = [];
const skipped = [];
for (const line of input) {
  const i = line.indexOf(' ');
  const glyph = strip(line.slice(0, i));
  const text = line.slice(i + 1).trim().replace(/[.\s]+$/, '');
  const code = byGlyph[glyph];
  if (!code) { skipped.push(['no shortcode for ' + glyph, line]); continue; }
  if (text.length < 8 || text.length > STATUS_MAX || /[!?()]/.test(text)) { skipped.push(['length or punctuation', line]); continue; }
  if (seen.has(text.toLowerCase())) { skipped.push(['already in the library', line]); continue; }
  const ws = wordSet(text);
  if (words.some((w) => nearDuplicate(ws, w))) { skipped.push(['close to a line already there', line]); continue; }
  seen.add(text.toLowerCase());
  words.push(ws);
  rows.push('    [' + JSON.stringify(code) + ', ' + JSON.stringify(text) + '],');
}
console.log(input.length + ' lines read, ' + rows.length + ' to add, ' + skipped.length + ' skipped');
for (const [why, line] of skipped) console.log('  skipped (' + why + '): ' + line);
if (write && rows.length) {
  const src = readFileSync(FILE, 'utf8');
  if (src.split(END).length !== 2) throw new Error('cannot find the end of the startup pack in packs.fr.ts');
  writeFileSync(FILE, src.replace(END, () => '    // ' + new Date().toISOString().slice(0, 10) + ': ' + rows.length + ' pasted lines (scripts/add-lines.mjs)\n' + rows.join('\n') + '\n' + END));
  console.log('written to src/slack/packs.fr.ts: now ' + (known.length + rows.length) + ' startup lines');
} else if (rows.length) console.log('dry run: add --write to append them');
