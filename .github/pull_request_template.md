<!-- Thanks for contributing! Keep PRs focused; most features are a single new recipe. -->

## What & why

<!-- What does this change, and what problem does it solve? -->

## Type

- [ ] New feature (a `src/recipes/*.yaml` recipe)
- [ ] New/changed op (`src/ops.ts` / `src/custom-ops.ts`)
- [ ] Surface / SDK / integration change
- [ ] Docs only
- [ ] Other:

## Checklist

- [ ] Uses only Drime's **published API** (`spec/drime.openapi.yaml`) — no undocumented endpoints
- [ ] `npm test` passes (parity + grammar + viewer tests)
- [ ] `npm run build` passes
- [ ] No stubs — the feature actually runs on the hosts it declares
- [ ] Docs updated (`README.md` / `docs/recipes.md`) if behavior or features changed
- [ ] `CHANGELOG.md` updated for user-visible changes

## Notes for reviewers

<!-- Anything non-obvious: trade-offs, follow-ups, screenshots. -->
