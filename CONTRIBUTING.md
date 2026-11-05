# Contributing

## Build and test

```bash
npm install
npm run typecheck
npm test
npm run build
```

`npm start` runs the server from source with Bun; `node dist/index.js` runs the compiled build.

The assistant has its own tests:

```bash
cd assistant/api
uv run pytest -q
```

CI runs both on every push and pull request. What each area covers is in
[docs/TEST-SCENARIOS.md](docs/TEST-SCENARIOS.md).

## Adding your own methodology

The knowledge base has four parts: platform (what the Pro Cloud Server accepts), layout (how
diagrams are laid out), the assistant's prompts, and methodologies (how to model). The first three
and the public methodologies (ArchiMate 3.1, TOGAF 10, C4 and an example) ship with this
repository. A methodology of your own is added beside them:

1. Copy `rules-seed/methodology/example/` to `rules-seed/methodology/<your-name>/`.
2. Edit `methodology.json` (workflows, steps, aliases) and `rules.json` (the rules steps point at).
   Steps reference element, connector and diagram types by key from the platform branch;
   they do not declare their own.
3. Seed it: `node scripts/seed-kb.mjs --only <your-name> --verify`.

Everything under `rules-seed/methodology/` other than `example/`, `archimate/`, `togaf/` and
`c4/` is ignored by both `.gitignore` and `.dockerignore`, so a private methodology never ends up
in a commit or an image. More in [docs/KNOWLEDGE-BASE.md](docs/KNOWLEDGE-BASE.md).

## Pull requests

- Keep the direct-SQL write path (`src/db-writes.ts`) parameterised and table-whitelisted.
- Add a test under `src/__tests__/`, `src/layout/__tests__/` or `assistant/api/tests/` for behaviour you change.
- Keep layout numbers and modelling rules in the knowledge base (`rules-seed/`), not in code.
- Do not commit credentials, model dumps or anything from a real repository.
