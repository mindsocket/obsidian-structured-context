---
name: release
description: Cut a release of the structured-context Obsidian plugin. Use when the user asks to cut a release, publish a new version, or run /release <major|minor|patch>.
---

## Task

Cut a **$ARGUMENTS** release (major, minor, or patch). The plugin is released as a GitHub release carrying `main.js`, `manifest.json` and `styles.css`, which Obsidian installs; it is not published to npm. Releases run in GitHub Actions (`.github/workflows/release.yml`), which runs CI checks, bumps `package.json`, `manifest.json` and `versions.json`, pushes the commit and tag (no `v` prefix) to `main` atomically, attests the build, and creates the GitHub release.

1. Check whether local `main` has unpushed commits or uncommitted changes that should land first (`git status -sb`). If `minAppVersion` in `manifest.json` should change for this release, commit and push that first: the release workflow copies it into `versions.json`.

2. Trigger the Release workflow on `main`:
   ```
   gh workflow run release.yml --ref main -f bump=$ARGUMENTS
   ```

3. Watch the workflow run to completion:
   ```
   sleep 5
   id=$(gh run list --workflow release.yml --branch main --event workflow_dispatch --limit 1 --json databaseId --jq '.[0].databaseId')
   gh run watch "$id" --exit-status
   ```
   If it fails, show the user `gh run view "$id" --log-failed`. For a transient failure after the tag is pushed, offer `gh run rerun "$id" --failed`. If the code needs a fix, fix it on `main` and cut a new patch release; never move or reuse a tag.

4. Fetch the new tag and verify the GitHub release assets:
   ```
   git fetch origin main --tags
   v=$(git describe --tags --abbrev=0 origin/main)
   gh release view "$v" --json assets --jq '.assets[].name'
   ```
   The assets must be `main.js`, `manifest.json` and `styles.css`.

5. Tell the user the release is up, and that `npm run install-to-vault` installs a local build for testing.
