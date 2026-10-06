# Contributing

## Build and test

```bash
npm install
npm run typecheck
npm test
npm run build
```

`npm start` runs the server from source with Bun; `node dist/index.js` runs the compiled build.

## Adding your own methodology

The knowledge base has three branches: platform (what the Pro Cloud Server accepts),
layout (how diagrams are laid out) and methodology (how your organisation models).
Platform and layout ship with this repository. A methodology is yours:

1. Copy `rules-seed/methodology/example/` to `rules-seed/methodology/<your-name>/`.
2. Edit `methodology.json` (workflows, steps, aliases) and `rules.json` (the rules steps point at).
   Steps reference element, connector and diagram types by key from the platform branch;
   they do not declare their own.
3. Seed it: `node scripts/seed-kb.mjs --only <your-name> --verify`.

Everything under `rules-seed/methodology/` other than `example/` and `archimate/` is
ignored by both `.gitignore` and `.dockerignore`, so a private methodology never ends up
in a commit or an image.

## Pull requests

- Keep the direct-SQL write path (`src/db-writes.ts`) parameterised and table-whitelisted.
- Add a test under `src/__tests__/` or `src/layout/__tests__/` for behaviour you change.
- Do not commit credentials, model dumps or anything from a real repository.
