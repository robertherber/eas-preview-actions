# eas-preview-actions

GitHub Actions for Expo / EAS projects: on every PR, publish EAS updates and build
dev clients for iOS, Android and the iOS simulator, all in parallel, and keep one
PR comment with QR codes and build status for every app and web preview.

- **Fingerprint reuse.** A dev client is only built when EAS has no usable build
  for the platform's current fingerprint; otherwise the existing build is reused.
- **Updates never wait for builds.** Each platform's update and each build run in
  their own job.
- **One environment per run.** The shared EAS environment is read once per update
  job and the run's own values (`api-base-url`, `env-overrides`) are applied last,
  then `expo export` and `eas update --skip-bundler` publish exactly that bundle,
  so the iOS and Android updates of one PR can't pick up different values.
- **Metro cache** keyed on the inlined `EXPO_PUBLIC_*` values, `eas.json`, `.env*`
  and any files you name, with the lockfile as a fallback segment.
- **Verbose failures.** Metro and Babel errors become inline annotations on the
  failing file; every failure names its stage and cause in the job summary, the
  PR comment and (optionally) Discord.
- **One PR comment** for all apps and web previews, written concurrently by many
  jobs without losing entries.
- **Deployments** to GitHub environments for builds on non-PR runs (optional).

## The PR comment

Rendered on GitHub it looks roughly like this (QR codes shortened):

> ## 📱 Previews
>
> Commit `3f2a9c1` · updated 2 minutes ago
>
> > [!IMPORTANT]
> > **New dev client required.** Native code changed, so these updates only open in a dev client built for the new fingerprint. Install it before scanning the QR codes:
> > - **Mobile app · 🍎 iOS**: ✅ **New build** · built 7 minutes ago
>
> ### Mobile app
>
> | | 🍎 iOS · `7d1e40aa` | 🤖 Android · `b41c09ee` |
> | --- | --- | --- |
> | **Update** | *(QR code)*<br />Open update | *(QR code)*<br />Open update |
> | **Dev client** | ✅ **New build**<br />built 7 minutes ago | ✔️ Existing build<br />built 6 days ago |
>
> ### 🌐 Web
>
> | | Preview | |
> | --- | --- | --- |
> | **Web** | ✅ pr-12.my-app.example.com | API `pr-12.api.example.com` |

The fingerprint sits in the column headers; a build cell only names its own when
it differs. Entries from an older commit say so. While the first jobs start, the
comment says previews are starting for the PR's head commit.

## Quick start: one app

Add an `EXPO_TOKEN` repository secret, then `.github/workflows/eas-preview.yml`
(also in [`examples/single-app.yml`](examples/single-app.yml)):

```yaml
name: EAS preview

on:
  pull_request:
    types: [opened, synchronize, reopened, ready_for_review]
  push:
    branches: [main]

concurrency:
  group: ${{ github.workflow }}-${{ github.event.pull_request.number || github.run_id }}
  cancel-in-progress: true

jobs:
  eas:
    if: ${{ github.event_name != 'pull_request' || github.event.pull_request.head.repo.full_name == github.repository }}
    permissions:
      contents: read
      pull-requests: write
      actions: read
      deployments: write
    uses: robertherber/eas-preview-actions/.github/workflows/eas-dev-client.yml@v1
    with:
      working-directory: .
      app-key: app
      app-name: My app
      expo-account: my-account
      eas-project-slug: my-app
      eas-project-id: <your-project-id>
      is-pr: ${{ github.event_name == 'pull_request' }}
      branch: ${{ github.event_name == 'pull_request' && format('pr-{0}', github.event.number) || github.ref_name }}
    secrets:
      EXPO_TOKEN: ${{ secrets.EXPO_TOKEN }}
```

Your `eas.json` needs the build profiles named by `device-profile` (default
`development`) and `simulator-profile` (default `development-simulator`), with
`runtimeVersion` set to the fingerprint policy and `expo-dev-client` installed.

## Quick start: monorepo with two apps

Call the workflow once per app, with a distinct `app-key`. Both apps write to the
same PR comment. See [`examples/monorepo.yml`](examples/monorepo.yml) for the full
file, including a merge gate on the `result` output.

```yaml
jobs:
  mobile:
    permissions: { contents: read, pull-requests: write, actions: read }
    uses: robertherber/eas-preview-actions/.github/workflows/eas-dev-client.yml@v1
    with:
      working-directory: apps/mobile
      app-key: mobile
      app-name: Mobile app
      app-order: mobile,admin
      expo-account: my-account
      eas-project-slug: my-app
      eas-project-id: <your-project-id>
      is-pr: ${{ github.event_name == 'pull_request' }}
      branch: ${{ github.event_name == 'pull_request' && format('pr-{0}', github.event.number) || github.ref_name }}
      install-command: bun install --frozen-lockfile --filter my-app
    secrets:
      EXPO_TOKEN: ${{ secrets.EXPO_TOKEN }}

  admin:
    permissions: { contents: read, pull-requests: write, actions: read }
    uses: robertherber/eas-preview-actions/.github/workflows/eas-dev-client.yml@v1
    with:
      working-directory: apps/admin
      app-key: admin
      app-name: Admin app
      app-order: mobile,admin
      expo-account: my-account
      eas-project-slug: my-admin-app
      eas-project-id: <your-other-project-id>
      is-pr: ${{ github.event_name == 'pull_request' }}
      branch: ${{ github.event_name == 'pull_request' && format('pr-{0}', github.event.number) || github.ref_name }}
      simulator-profile: ''  # no simulator build
    secrets:
      EXPO_TOKEN: ${{ secrets.EXPO_TOKEN }}
```

## Web previews in the same comment

Deploy your web build or Storybook however you like, then report it. Ensure the
comment first, so one push normally creates one comment:

```yaml
jobs:
  prepare-comment:
    runs-on: ubuntu-latest
    permissions: { pull-requests: write }
    steps:
      - uses: robertherber/eas-preview-actions/actions/pr-comment@v1
        continue-on-error: true
        with:
          mode: ensure

  deploy-web:
    needs: prepare-comment
    if: ${{ !cancelled() }}
    runs-on: ubuntu-latest
    permissions: { contents: read, pull-requests: write, actions: read }
    steps:
      - uses: actions/checkout@de0fac2e4500dabe0009e67214ff5f5447ce83dd # v6.0.2
      - id: deploy
        run: ./deploy-preview.sh  # writes url=... to $GITHUB_OUTPUT
      - if: ${{ !cancelled() }}
        uses: robertherber/eas-preview-actions/actions/web-preview@v1
        continue-on-error: true
        with:
          app-key: web
          app-name: Web
          status: ${{ job.status }}
          url: ${{ steps.deploy.outputs.url }}
          summary: API `pr-${{ github.event.number }}.api.example.com`
```

A failed deploy keeps showing the last successful URL. On PR close, report
`status: removed`. `details` (markdown) is shown collapsed below the web table.

## Reusable workflow reference

`robertherber/eas-preview-actions/.github/workflows/eas-dev-client.yml@v1`

### Inputs

| Input | Default | Description |
| --- | --- | --- |
| `working-directory` | required | App directory (where `app.config` and `eas.json` live) |
| `app-name` | required | Display name in the PR comment and notifications |
| `app-key` | required | Unique id of this app in the PR comment |
| `app-icon-url` | `''` | Icon next to the app's heading |
| `eas-project-id` | required | EAS project ID, for update links and QR codes |
| `eas-project-slug` | required | Expo project slug, for links and the QR code |
| `expo-account` | required | Expo account that owns the project, for build links |
| `eas-environment` | `development` | EAS environment for variables, fingerprints and updates |
| `device-profile` | `development` | Build profile of the device dev clients |
| `simulator-profile` | `development-simulator` | Build profile of the iOS simulator dev client; empty disables it |
| `branch` | required | EAS Update branch, e.g. `pr-123` |
| `is-pr` | `false` | PR run: PR comment on, no deployments, builds expiring within a day are not reused |
| `ios`, `android`, `ios-simulator` | `true` | Platform toggles (the simulator build also publishes the iOS update) |
| `publish-updates` | `true` | Publish the updates (off for native-only runs) |
| `force-build` | `false` | Build even when a build for the fingerprint exists |
| `api-base-url` | `''` | `EXPO_PUBLIC_API_BASE_URL` for this run: applied to the updates and written to the EAS environment before builds |
| `env-overrides` | `''` | Extra variables for the updates, one `NAME=value` per line, applied last; empty values are ignored |
| `metro-cache-key-files` | `.env*` | Extra files (globs, one per line) whose changes invalidate the Metro cache; the app's `eas.json` and `.env*` are always included |
| `runs-on` | `ubuntu-latest` | Runner label for every job |
| `install-command` | `bun install --frozen-lockfile` | Install command, run from the repository root (add `--filter`, or `&& bun run codegen`) |
| `eas-cli-version` | `21.8.0` | EAS CLI version |
| `bun-version` | `1.4.5` | Bun version, when bun is not already on the runner |
| `bun-version-file` | `''` | File with the Bun version (`.bun-version`, `package.json`); wins over `bun-version`. Set one of the two to match your lockfile |
| `ios-environment`, `android-environment`, `ios-simulator-environment` | `''` | GitHub environments for non-PR build deployments; empty means none |
| `sentry-org`, `sentry-project` | `''` | Upload the updates' sourcemaps to Sentry; skipped when either is empty |
| `comment-marker` | `<!-- eas-preview -->` | Hidden marker of the PR comment; use the same one everywhere that writes it |
| `app-order` | `''` | Comma-separated app keys listed first in the comment; others follow in order of first appearance |

### Secrets

| Secret | Required | Description |
| --- | --- | --- |
| `EXPO_TOKEN` | yes | Expo access token with access to the project |
| `SENTRY_AUTH_TOKEN` | no | For the sourcemap upload |
| `DISCORD_WEBHOOK` | no | Notifications: on PRs only failures (with stage, cause and job link); on other runs also published updates and new builds |

### Outputs

| Output | Description |
| --- | --- |
| `result` | `success` or `failure` of the update and build jobs only (not the PR comment), for merge gates |

### Caller permissions

The reusable workflow sets none; its jobs get the calling job's:

| Permission | Why |
| --- | --- |
| `contents: read` | Check out the repository |
| `pull-requests: write` | The PR comment |
| `actions: read` | Link a failed entry to its job's log (falls back to the run) |
| `deployments: write` | Recommended when you set the `*-environment` inputs (for the build jobs' deployments) |

## Composite actions

Each can be used on its own (`robertherber/eas-preview-actions/actions/<name>@v1`);
see each `action.yml` for its inputs and outputs.

| Action | What it does |
| --- | --- |
| [`setup`](actions/setup/action.yml) | Checks out the PR head commit, sets up bun (if missing), runs the install command, sets up EAS CLI, optionally writes `EXPO_PUBLIC_API_BASE_URL` to the EAS environment |
| [`fingerprint-build`](actions/fingerprint-build/action.yml) | Computes the platform fingerprint and reuses or starts a build for it, without waiting |
| [`wait-for-build`](actions/wait-for-build/action.yml) | Waits for a build; on failure reports its status, error and link |
| [`platform-update`](actions/platform-update/action.yml) | Resolves the environment, exports the bundle (with Metro cache), publishes with `eas update --skip-bundler`, uploads sourcemaps |
| [`pr-comment`](actions/pr-comment/action.yml) | The shared PR comment: `ensure`, `write` an entry, or read an entry's `status` |
| [`web-preview`](actions/web-preview/action.yml) | Writes a web preview row (url, status, summary, collapsed details) |
| [`failure-info`](actions/failure-info/action.yml) | The recorded failure stage, cause and job link, for notifications |

## How fingerprint reuse works

For each platform the build job runs `npx expo-updates fingerprint:generate` inside
`eas env:exec <eas-environment>` (so `app.config` sees the EAS variables), then
`eas build:list --runtimeVersion <fingerprint> --buildProfile <profile>`. A build
that is queued, running or finished is reused; on PRs it must also stay
installable for at least another day. Only when none qualifies does it start
`eas build --no-wait`. The job then waits for a new or still-running build, so
the comment ends on ready or failed. This mirrors expo/expo-github-action's
`continuous-deploy-fingerprint`. If you used that action before, its old
comments for the same EAS project (`eas-project-id`) are deleted whenever the
comment is ensured or created; other projects' comments are left alone.

Updates publish with `eas update --auto`, whose runtime version is the same
fingerprint, so an update opens in any dev client built for its fingerprint.
A build started or still running for this PR is listed under "New dev client
required".

## How the PR comment stays consistent

Each job writes only its own entry (app × kind × platform) into a hidden JSON
state in the comment. GitHub has no compare-and-swap for comments, so after each
final write the job waits a jittered moment, re-reads, and writes again if a
concurrent writer dropped its entry. Writes from older runs never replace newer
ones. Rate limits are waited out and the merge is redone from a fresh read. Only
comments written by `github-actions[bot]` are edited or deleted, so the actions
always write with the workflow's own `GITHUB_TOKEN` (there is no token input).

The `prepare-comment` job ensures the comment before the other jobs start. When
several workflows ensure at once and each creates a comment, every ensure
re-lists afterwards and keeps the oldest (lowest id), the same one every writer
picks, merging and deleting the rest. A job that gives up waiting for the
comment and creates one itself does the same. No job waits for another
workflow.

## Versioning

Pin `@v1` to get compatible fixes, or a full commit SHA for an immutable
reference. The reusable workflow references this repo's actions at `@v1`, so
those follow the `v1` tag even when you pin the workflow to a SHA or patch tag.
Breaking changes get a new major tag.

## Limitations

- Needs an `EXPO_TOKEN` secret. Fork PRs get no secrets and their token cannot
  comment, so skip them (as in the examples); the comment action itself skips
  quietly when it cannot write.
- The comment is always written with the workflow's `GITHUB_TOKEN`, as
  `github-actions[bot]`; a PAT or GitHub App token is not supported.
- Tested on Linux runners (`ubuntu-latest`) only.
- Set `bun-version` or `bun-version-file` to the Bun version your lockfile was
  made with; the default is a fixed version.
- Bun runs the scripts and is the default package manager; other package
  managers work through `install-command`, but the EAS CLI is set up with bun.
- `api-base-url` is written to the shared EAS environment before builds, so
  concurrent runs race there; updates are unaffected (they apply their values
  locally).
- `runs-on` takes a single label.
- `prepare-comment` jobs are not serialized with a concurrency group (such as
  one with a `queue: max` key): concurrent ensures converge on one comment
  instead, so no job waits for another workflow's runner. If you add your own
  group, don't include `github.workflow` in it, or workflows won't share it.

## License

[MIT](LICENSE)
