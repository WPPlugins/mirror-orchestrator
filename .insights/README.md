# WPPlugins Insights

Standalone organization-wide analytics collector and dashboard designed to live
in **`WPPlugins/.insights`**.

## Why a Separate Repo & Token?

GitHub has no bulk org-wide traffic endpoint—`/traffic/views` and
`/traffic/clones` must be fetched per repository, and GitHub only retains **14
days** of traffic history. Running this in its own repository with its **own
read-only GitHub App (or fine-grained PAT)** gives it:

1. **An isolated API rate-limit bucket** so insights polling never steals quota
   from `mirror-orchestrator`.
2. **Rolling 7-day snapshots** that preserve daily views/clones history beyond
   GitHub's 14-day window while reducing API calls by **7×–10×**.
3. **Clean git history** separate from `mirror-orchestrator`'s cursor commits.

## Setup in `WPPlugins/.insights`

1. Create an empty repository **`WPPlugins/.insights`** (dot-prefixed so it
   never collides with any WordPress.org plugin slug like `insights`) and push
   the contents of this `.insights/` directory to its `main` branch.
2. Create a dedicated read-only GitHub App on the `WPPlugins` org (recommended
   for its own rate-limit pool):
   - **Repository permissions:** `Administration: Read-only` (required for
     `/traffic/*` endpoints) and `Metadata: Read-only`.
   - Install it on **All repositories** in `WPPlugins`.
3. Add repository secrets on `WPPlugins/.insights`:
   - `INSIGHTS_APP_ID` & `INSIGHTS_APP_PRIVATE_KEY` (or a fine-grained PAT in
     `INSIGHTS_TOKEN`).
   - Optionally `TARGET_ORG` (defaults to `WPPlugins`).
4. Enable **GitHub Pages** on `WPPlugins/.insights` (Deploy from branch `main`,
   `/ (root)`) to view `index.html`, or read the auto-updated `REPORT.md`.

## Commands

```bash
deno task check
deno task collect --dry-run
deno task collect --max-traffic-repos 500 --refresh-days 7 --min-rate-remaining 1500
```
