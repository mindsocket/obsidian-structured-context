---
name: release
description: Cut a release of the structured-context Obsidian plugin. Use when the user asks to cut a release, publish a new version, or run /release <major|minor|patch>.
---

## Task

Cut a **$ARGUMENTS** release (major, minor, or patch). `.github/workflows/release.yml` handles all pre-release checks, version/manifest updates, tagging, and GitHub release publishing.

1. Check `git status -sb` for unpushed commits or uncommitted changes intended for this release (including any `minAppVersion` update in `manifest.json`); if any exist, stop and check with the user.

2. Trigger and watch the Release workflow on `main`:
   ```
   gh workflow run release.yml --ref main -f bump=$ARGUMENTS
   sleep 5
   id=$(gh run list --workflow release.yml --branch main --event workflow_dispatch --limit 1 --json databaseId --jq '.[0].databaseId')
   gh run watch "$id" --exit-status
   ```
   On failure, show `gh run view "$id" --log-failed` (offer `gh run rerun "$id" --failed` for transient failures; never move or reuse a tag).

3. Pull the release commit onto `main` and report the released version:
   ```
   git pull --ff-only origin main --tags
   git describe --tags --abbrev=0 origin/main
   ```

4. If `install.json` exists, install the released build into the configured local vaults:
   ```
   npm run install-to-vault
   ```
