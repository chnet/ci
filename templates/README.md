# chnet/ci templates

A project copies these files once and then owns its copy. Deploy jobs stay in the project.

1. **Docs:** copy `docs/` into the project's `docs/`. Keep the four audience folders
   (`operations/`, `development/`, `product/`, `architecture/`) and all required headings;
   fill them in, delete only the "What goes here" notes.
2. **Diagrams:** follow `docs/architecture/diagrams/README.md` (draw.io with AWS icons as
   editable SVG for context, building blocks and deployment; Mermaid for flows).
3. **Go-live record:** before a release, copy `docs/.golive.json.example` to
   `docs/.golive.json`, set `reviewed_commit` to the full 40-hex commit you reviewed, list
   the doc pages you changed in `pages`, or leave `pages` empty and say why in
   `no_change_reason`.
4. **Lint:** copy `lint/eslint.config.mjs`, `lint/.prettierrc` and `lint/.prettierignore` to
   the project root. Add project-specific ignores and blocks only at the marked lines.
5. **Hooks:** copy `hooks/pre-commit` and `hooks/pre-push` to `.husky/` and make them
   executable. Copy these three files from `identity/` of chnet/ci to `scripts/chnet-ci/`, with the
   same folder `lib/`; the check does not start without the other two:
   - `check-commit-identity.mjs`
   - `lib/chnet-context.mjs`
   - `lib/dependabot-exemption.mjs`

   Keep the project's own allowlist in `config/chnet-commit-emails.txt` (or set `CHNET_EMAILS_FILE`).
6. **Scanners:** the rule sets in `../rulesets/` are used by the reusable gate workflow; a
   project does not copy them. Exceptions need a reason next to them.

Never put account numbers, ARNs, host names, e-mail addresses, person names or secrets into
a template or a filled-in page of a public repo.
