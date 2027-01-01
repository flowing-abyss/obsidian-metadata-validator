# Metadata Validator plugin

## Commands

Use Node 22.22.2+, 24.15+ or 26.x, matching CI.
Run `npm run lint`, `npm run format:check`, `npm run knip`, `npm run test:coverage`
and `npm run build` before committing. Use `npm test -- <file>` for focused checks.

## Layout

- Keep lifecycle wiring in `src/main.ts` and tests beside their code in `__tests__/`.
- Keep the committed demo in `test-vault/` minimal. Use `dev-vault-manifests/` for live checks.
- Keep local plans in `docs/`. Never commit this directory.

## Conventions

- Use strict TypeScript and avoid `any`. Write a failing test before fixing a bug.
- Keep coverage thresholds and Obsidian lint rules intact. The only approved exception
  is the opt-in JavaScript constructor in `src/utils/js-exec.ts`.
- Preserve rule semantics. Read from a snapshot, apply changes in order and skip unchanged writes.
- Only bump versions, tag or release when explicitly asked.
- Only write to the user's production vault when explicitly asked.

## Obsidian CLI

Open the development vault once in Obsidian. Its plugin directory points to this
repository, so the build and local settings live at the repository root.

```shell
open "obsidian://open?path=$PWD/dev-vault-manifests"
npm run build && obsidian vault="dev-vault-manifests" plugin:reload id=metadata-validator
obsidian vault="dev-vault-manifests" eval code="app.workspace.getActiveFile()?.path"
```

Check Properties, the validation panel and Bases in Obsidian after UI changes.

## References

[API](https://docs.obsidian.md) · [Plugin guidelines](https://docs.obsidian.md/plugins/releasing/guidelines) · [CLI](https://obsidian.md/help/cli)
