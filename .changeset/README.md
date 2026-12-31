# Changesets

`@cvs/*` packages use [Changesets](https://github.com/changesets/changesets) for semantic versioning and npm publishing.

## Common Commands (run from repository root)

```bash
# Record a version bump & changelog entry for modified packages
npx changeset

# Apply pending changesets to package.json versions and CHANGELOG.md files
npx changeset version

# Verify all 9 publishable tarballs (npm pack + publint --strict + attw --profile esm-only)
npm run verify:publish

# Publish updated packages to npm (requires npm auth / provenance token)
npx changeset publish
```

`cardano-tokenized-vault-standard` (root workspace) and `@cvs/testing` (private UPLC test harness) are excluded via `ignore` in `config.json`.
