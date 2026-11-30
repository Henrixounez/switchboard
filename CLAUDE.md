# switchboard

## Workflow

- Commit and push straight to `main` (no PR flow).
- Before pushing: `npm test` and `npm run typecheck` (run `npm ci` first on a fresh checkout).

## Commit messages

Match the existing history (`git log`):

- One line: `type(scope): subject`. Type is `feat`, `fix`, `chore`, `test` or `docs`; scope is the area (`dash`, `notify`, `train`, `insights`, `state`, `rename`, `install`, `update`, `channel`, `restore`), dropped for repo-wide chores.
- The subject is lowercase and says what changed for the user, not which files moved. Details, flags and config keys go in parentheses at the end: `feat(train): ... JAM alert (gitlab.train.slowFactor / jamCount)`.
- A body is optional: one plain paragraph of prose, no bullet list, no headings. Add it when the why or the behaviour needs more than the subject.
- No trailers: no `Co-Authored-By`, no "Generated with" line.
