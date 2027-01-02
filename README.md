# Shared pipeline — ZeeCreations

One central set of reusable GitHub Actions workflows every app calls.
Fixed once here, fixed for all apps. No more copy-pasting a workflow into
each repo and re-discovering the same gaps.

## HARD RULE: no release without registration proof (Zee Dec 21 2026)

Every program setup and every release includes the **Registrar step**: manifest + Notion Projects row + Notion Apps
row + registry sync, then a **read-back gate** that FAILS when registration is missing or stale, and **Software
Manager visible proof** (the raw public registry shows the program at the released version and release). A release
without all four read-backs is not complete.

- **New program setup:** its release workflow MUST end with the Registrar step. ZeeCreations repos (no tokens):
  `await-registration.yml` (it fails the release run until manifest, Notion, registry and Software Manager all read
  back). Repos that keep their own tokens (AI-Vault): `register.yml` + `check-registration.yml` (now also waits for
  Software Manager visibility). Kami-style apps whose own repo bumps the version (`release.tag_prefix` not `v`) use
  `await-registration.yml` with their version: see "Source-versioned apps".
- **Every release pushes itself to the Registrar** (Zee Dec 21 2026; no polling). The app's public `-Releases` repo has
  `.github/workflows/notify-registrar.yml` (on `release: published`, calls `notify-registrar.yml@main` here with its app
  id; copy it from `ZeeCreations/Software-Manager-Releases`). The Registrar runs once for that release and writes
  `acks/<app>/<tag>.json` on the `registry` branch. A pushed release that can't be registered fails with its reason and
  is alerted once. Missed pushes are caught by the daily run (05:41 Phoenix).
- **Every registrar run** (`public-registry.yml`): registers new public releases, reads back with `gate.js`
  (manifest, registry, Projects row, Apps row), then the **read-back gate** checks each one in the raw
  `public-registry.json` Software Manager reads. Any miss fails the run and opens "Registrar failed".
- **Daily registration audit** (same workflow: started by the run chain once per UTC day after 12:00 UTC, i.e. 05:00 Phoenix, tracked by `last-audit.txt` on the registry branch; cron 05:41 Phoenix as backup; or Run workflow with "audit"): every program with a
  public build is read back (any age); a missing or stale registration is **backfilled** (never creating new Notion
  rows) and read back again; every program's release workflow is checked for the Registrar step. Report:
  `registration-audit.md` (run summary + artifact). Gaps fail the run and open "Registration audit found gaps"; a
  clean audit closes it. `scripts/registration-audit.js`.
- Secrets stay in GitHub Actions (org secrets, App tokens). Nobody pastes a token anywhere; nothing here prints one.

## Build once (hard rule, Zee Dec 25 2026: no program ever does the same work twice)

The build that passed on the pull request is the build the merge releases. Every program with build machine jobs:

1. **Plan** answers what can be left out. `plan-publish.yml` has two outputs: `skip` (platforms that need no machine now) and
   `reuse` (platforms whose kept build goes out with this release). Give the plan job `permissions: { contents: write }`,
   or it can't see the kept builds and leaves nothing out. A program with a workflow per platform reads only its own.
   ```yaml
   mac:
     if: ${{ !cancelled() && needs.plan.result == 'success' && !contains(needs.plan.outputs.skip, ',mac,') }}
   ```
2. **Keep**, the last step of each platform job, after every test and the packaging step. Package on a pull request too when
   `needs.plan.outputs.candidate == 'true'` (its version is not public yet), so there is something to release:
   ```yaml
   - if: github.event_name == 'pull_request'
     continue-on-error: true
     uses: ZeeCreations/shared-workflows/.github/actions/tested-build@main
     with: { mode: keep, platform: mac, dir: "${{ needs.plan.outputs.candidate == 'true' && 'out/pkg' || '' }}" }
   ```
   A pull request that runs only quick checks says `suite: core`; a release never uses that.
   When one platform's pass is several jobs (PassMaster: the Windows program on one PC, the phone app on another), each keeps
   `part: <name>` with its own files, and a small last job that needs them all says `parts: "<name>,<name>"`. Only that job makes
   the platform count as passed, and it moves no files.
3. **Use** on the merge, on any computer, so the Mac is not needed:
   ```yaml
   mac-ready:
     needs: plan
     if: ${{ !cancelled() && contains(needs.plan.outputs.reuse, ',mac,') }}
     runs-on: [self-hosted, Windows, builder]   # it moves every file down and up again, so a PC with a good connection
     permissions: { contents: write }
     steps:
       - uses: ZeeCreations/shared-workflows/.github/actions/tested-build@main
         with: { mode: use, platform: mac, tag: "v${{ needs.plan.outputs.version }}-mac" }
       - uses: ZeeCreations/shared-workflows/.github/actions/hand-over@main   # no dir: the files are staged already
         with: { platform: mac, version: "${{ needs.plan.outputs.version }}", sign: update-manifest-darwin-arm64.json }
   ```
   Windows gets the same job with `-windows`, and no job waits for both: take over "Windows never waits for the Mac" (next
   section) in the same update. When this job fails halfway, run only it again: files that are there already stay (BackupPerfect 0.1.1: 27 minutes and a lost connection on LuisV-PC, 4.5 minutes on another PC).
   Ask for `builder` (Alienware-R9 and Alienware-R9-2), not `sm-build`: this job starts no new program, and both PCs with
   `sm-build` are often busy (BurstShot 0.5.2: 58 minutes in line there, then 345 MB staged in 76 seconds on the R9).

**Which code counts as the same:** the git tree, so every byte. When something else was merged in between, or anything can't
be read, it is built and tested again. A run started by hand always does everything.
On a computer without Git (LuisV-PC) checkout leaves no Git folder, and `keep` asks GitHub for the tree of the run's own commit.
So a job that uses `keep` checks out without a `ref`.

**What a change can't affect** (`untouched` in `scripts/tested-build.js`): text only (`docs/`, `*.md`) needs no machine; files
named for Windows only leave the Mac out, and the other way round. This never applies to a release: no platform's build goes
public unless that exact code passed on that platform.

**Who watches:** the Setup check's row "work twice" refuses a new program without this, **GitHub App check** lists the ones
that still lack it (`WORKS TWICE`), and **Repeat check** reads the real job times every day and keeps one issue,
"Programs that do the same work twice".

## Windows never waits for the Mac (standard for every program, Zee Dec 26 2026)

A platform goes public as soon as its own build has passed. There is one Mac, so usually Windows is first; the Mac build
joins the same version when it is ready. Each platform still ships only after its exact code passed on that platform.
A waiting Mac never holds back anything of Windows, before the merge or after it ("rule from now on for all programs").

**The merge**

- Merge when every Windows check and every check without a platform is green, there is no conflict, and the Mac's check is
  green, in line or still running. A red Mac check is fixed first, also when it only turns red later: then in the next update.
- Merge by the checks themselves. GitHub calls such a pull request `unstable`, which here only means "the Mac isn't done".
- Right after the merge, cancel the pull request's Mac run if no Mac has taken it: main's run does the same work.
- A joint check that needs both platforms waits as the Mac does. Give each platform its own check instead. A change that is
  only for the Mac waits for the Mac's check, as nothing of Windows is held back.
- The merge bot does the same: `"platform": "windows"` and `"platform": "mac"` on the required checks in `merge-bot/config.json`.

**What a program does**

1. Each platform's release job ends with its own hand-over, and no job waits for both:
   ```yaml
   - if: needs.plan.outputs.publish == 'true'
     uses: ZeeCreations/shared-workflows/.github/actions/hand-over@main   # the job needs permissions: contents: write
     with: { platform: mac, version: "${{ needs.plan.outputs.version }}", dir: out/pkg, sign: update-manifest-darwin-arm64.json }
   ```
   It stages in the program's own repo under `v<version>-mac` or `v<version>-windows`, checks that the installer and every
   file its update list names are there, and writes `stage-ready.json` with `joins: true`. With a kept build (Build once, step
   3): `mode: use` with `tag: "v<version>-mac"`, then `hand-over` without `dir`.
2. Each platform plans for itself: a `plan-publish.yml` call with its own installer as `asset_name`.
   A public tag with the name in front (`money-grows-v1.2.3`) also needs `tag_prefix: money-grows-v` there, and `app: money-grows` with
   `public_tag` in the hand-over.
3. Each platform waits for its own registration: `await-registration.yml` with `platform: windows` or `platform: macos`.
   Without it the Mac's run passes at once, because Windows registered the same version before, and nothing starts the Registrar.
   A run without `platform` also ends when a newer version is registered first (Windows is faster than the Mac): this version's
   own release must hold the installer, and the registry's download for that platform must be that file or a newer version's.
   The platform then comes from the workflow's file name (`build-mac.yml`); if that says nothing, every platform must pass.
4. The program's updater treats a missing update list (404) at `releases/latest/download/` as "nothing new". Between the two
   builds a Mac finds no list there and stays on its version. BurstShot, KiD.17, Web AI Hub and BackupPerfect do this.
5. The web page: both hand-overs name the same zip (`web: App-1.2.3-web.zip`, `web_links: version.json`); only Windows has
   it in `dir`. The links file holds this version's link for each platform. While one isn't public, the publisher lets that
   link lead to the newest version that has it, and it puts the page online again when the other platform joins.
   A check of the published page must accept that: until the other platform joins, its button leads to an older version
   (BurstShot 0.5.1's check was red only because it expected the Mac's button on 0.5.1).
6. Each platform's files are complete by themselves: a source archive or notice that a licence asks for goes out with
   Windows too, not only with the Mac. The same file from both must have the same bytes.

**What the shared parts do**

- **Publisher:** a stage with `joins: true` is added to a version that is public already. It only adds: when a public file has
  the same name and other bytes, nothing is uploaded. Update lists are checked and signed as always and go up last. Without
  `joins` a public version is never touched, as before. When a newer version is out by then, the late build is left out.
- **Registrar:** links the late installer, as it did already.
- **Public registry** (schema 1.3.0): while a platform lags, `downloads` keeps the link to its newest build, and
  `platform_releases.macos` = `{ version, download, release }` names the release it is in. `release` stays the newest one.
- **Who watches:** Setup check's row "own pace" refuses a new program whose hand-over or publishing job waits for both, GitHub App check lists
  the others (`WINDOWS WAITS FOR THE MAC`), and the publisher warns when one stage holds both installers.

## Urgent work first on the MacBook (Zee Dec 25 2026)

Self-learning, AI and the overall systems go first, unless Zee says otherwise. GitHub does not give a free machine the
oldest job, so the Watchdog steers the MacBook with one label, **`mac-open`** (`scripts/mac-line.js`, looked at every 2 minutes):

- An **urgent** program (the list `URGENT` there) asks for `[self-hosted, macOS]`.
- **Every other** program asks for `[self-hosted, macOS, mac-open]`. While an urgent job waits, the label is off the MacBook, so
  only urgent work fits. A program that doesn't ask for it yet is not held back.

Nothing is cancelled and a running job goes on. When the Watchdog breaks, it puts the label back first. Take the label over in
a program's next change, and only once **Runner access** shows it on the MacBook. The Setup check knows that it comes and goes.

## Test steps that can't hold a machine (Zee Dec 24 2026)

Every test step in every program's workflow goes through **`.github/actions/guarded-step`**: a heartbeat each minute, a
hard limit in minutes, a limit on silence, and at most one retry for what the machine caused. A product failure is
never retried.

- **Machine-caused** means: the step ran into a limit, a test printed `MACHINE-CAUSED: reason`, or the end of its output
  matches `data/machine-signatures.json`. Keep those patterns narrow.
- **Retry on another runner:** GitHub can't move one step, so `retry: job` hands it to a second job that runs only that
  step, and **`.github/actions/checks-gate`** is the last job (`if: always()`). It shows every attempt and fails unless
  the retry passed. Everything that publishes must need that gate. The step also sets `GUARD_HANDED=true`: every later
  step of that job asks `if: env.GUARD_HANDED != 'true'`, so nothing builds or stages on after it. Example: `.github/workflows/guard-proof.yml`.
  With one runner of a kind (the Mac), use `retry: here` with a `cleanup`.
- **Apps and screens:** `scripts/test-machine.js` has `waitReady` (waits for the app itself, with a generous ceiling) and
  `screenWatch` (a screen that changes in the middle of a test is named as the cause).
- **Learning gate:** `learning-gate.yml` says whether a pull request labelled `learning-auto` (a small fix from BurstShot's
  Learning Loop) may merge without a person's yes. Whoever wants to merge it starts the workflow with the repo and the
  number, and merges only when it is green for the newest commit. An app takes part only with a `learning-paths.json`
  on its main branch: `{ "app": "<id>", "paths": ["src/screens/"] }`. Rules: `scripts/learning-gate.js`.
- **Watchdog:** `watchdog.yml` looks at every repo every 10 minutes from GitHub's own machine. A step past twice its usual
  time, or a job no runner takes for 20 minutes, goes into one issue here with the step and the runner. It also
  lists what each test machine is doing. Each run starts the next one, because GitHub skips frequent schedules; the hourly
  schedule only restarts a broken chain. The guard flags its own step from inside without waiting for it.

## Central registrar: no tokens in app repos (Zee Dec 13 2026)

ZeeCreations is on GitHub Free, where **organization secrets never reach private repos**. So app repos hold no Vault or
Notion token at all. `VAULT_TOKEN` + `NOTION_TOKEN` are ZeeCreations **org secrets**, used only by this public repo:

- **Registrar + public registry** (`public-registry.yml`, on a release push + once a day, GitHub-hosted): `scripts/registrar.js`
  registers every app whose newest public release (`v<version>` or `<name>-v<version>` tag) is newer than its manifest, with the same
  `register.js`, then **reads it back** with the same `gate.js`; Vault changes are pushed and the pushed commit is checked.
  Then it rebuilds the public registry. Any failure opens/updates the issue **"Registrar failed"** (assigned to Zee);
  the next clean run closes it. Manual run: Actions → Registrar + public registry → Run workflow (dry run / one app).
- **The one library is a release gate** (`scripts/library-gate.js`, Zee Dec 31 2026, CharacterPerfect#6): a manifest says how the program works with
  the one library, `"one_library": { "format": "shared-library/1", "access": "read-write", "since": "<version>" }`. CharacterPerfect, Kami
  Garden and its editors must; a new version of theirs that doesn't, or from before `since`, is not registered. The others get a note until they
  are named there.
- **Await registration** (`await-registration.yml`, reusable, no Vault or Notion token): an app's release run calls it after its
  installers are public, instead of `register.yml` + `check-registration.yml`. It waits (default 40 min) until the public
  registry shows the app at this version with this release, and fails the release run otherwise.
  ```yaml
  register:
    needs: [plan, publish]
    if: always() && needs.plan.outputs.publish == 'true' && needs.publish.result == 'success'
    uses: ZeeCreations/shared-workflows/.github/workflows/await-registration.yml@main
    with: { app_slug: my-app }
  ```
  It needs no key: the Watchdog starts the Registrar for the waiting app, in ZeeCreations repos and in AI-Vault.
- **Embedded engines** (kind `embedded-engine`, App Library Protocol §0.1 exception, e.g. Sound Engine Suite, Dec 25 2026):
  no `-Releases` repo, no release. Every Registrar run reads back the Vault registration (registry entry, manifest kind,
  `hosts`, `version` = its `VERSION` file) and sends the program's Master Board card once per version with the central
  `MASTER_BOARD_TOKEN`. Nobody pushes a card by hand. One program now: Actions → Run workflow with "only" = its id.
- **Notion list "ZeeCreations Software"** (`scripts/software-list.js`): every Registrar run sets the Version of the app it
  is for, a full run checks every row and adds a missing program. Nobody edits a version there by hand. When it can't, the
  run stays green and the issue "Notion software list is not updated" says why; the next good full run closes it.
- **Lane times** (`lane-times.yml`, twice a day): the last releases of the lanes in `data/lanes.json`, measured from
  GitHub's own job times and written into the optimization record (issue #107). No lane fills in a number by hand.
- **Daily drift audit** (`drift-check.yml`): gaps open/update the issue **"Drift audit found gaps"**; a clean audit closes it.
- **Prefixed tags of Vault-versioned apps** (Dec 21 2026 audit: `song-sense-v1.0.1`, `tab-garden-v1.0.0`,
  `utility-suite-v0.1.1`, `money-grows-v0.1.1`, `homebrew-catalog-v1.4.2`): a `<name>-v<version>` tag on an app whose
  manifest has NO `release.tag_prefix` takes the normal path (manifest `version`, downloads, checksums rewritten) with
  the release's own tag in every link (`TAG`); `gate.js` reads it back the same way and `await-registration` accepts
  `<name>-v<version>` at the manifest version. They are not source-versioned: the Vault owns their version, so the
  manifest must move with the release (the source-versioned path only records `registered` and leaves `version`).
- **Apps built inside AI-Vault** (the Kami Garden editors, Dec 14 2026): the release run stages its files in a DRAFT
  release of `ZeeCreations/AI-Vault` with its own `GITHUB_TOKEN` (tag `<app id>-v<version>`), uploading
  `stage-ready.json` last with `{ app, tag, public_tag: "v<version>", files, last }`. The manifest names
  `stage_repo: "arpeggi5150/AI-Vault"` (its name before Dec 26 2026; both work). The publisher reads that shared repo with an App
  token limited to it (`VAULT_APP_TOKEN`), publishes a draft only for the app it names, under `public_tag`, then removes the draft.
- **Files the public repo itself holds** (its `README.md`, Kami Garden's `latest.txt`): `stage-ready.json`
  `repo_files: [{ path, text }]`, up to 5 top-level `.md`, `.txt` or `.json` files. They are written just before the release
  is published, and the release points at that commit.
- **Test versions:** `prerelease: true` publishes `v<major>.<minor>.<patch>-test.<n>` as a pre-release and never as "Latest"
  (Command Center). The tag and `prerelease` must agree.
- **Files only for the check:** a file marked `check_only: true` in `files` is staged so its signed feed can be checked, and is
  not published (the files inside Kami Garden's zip, which are public in the zip already).
- **A public repo that moved to ZeeCreations:** a signed feed may still name the old `arpeggi5150/<same repo>` address as its
  `base`. GitHub sends that address on, and programs installed before the move only accept it. Never make a new repo under
  an old name: that ends GitHub's redirect.
- `register.yml` / `check-registration.yml` stay only for callers that keep their own tokens (AI-Vault's Kami Garden
  editor workflows). App repos in ZeeCreations must not hold `VAULT_TOKEN` / `NOTION_TOKEN`.

## Source-versioned apps: Kami Garden (Dec 21 2026, Kami 1.2.3554 registration blocker)

Kami Garden's merge train bumps `games/ProjectChaos/app-manifest.json` `version` when a lane merges, hours before
that build is public, and its public builds are tagged `kami-garden-v<version>` with `-windows.zip` / `-mac.zip`
files. The registrar used to skip it ("prefixed tag: register it by hand") and read "manifest ahead = still
building", so Kami was never registered (Projects row stuck at 1.2.164, Apps row at 1.2.187).

**`built_on`** (optional, manifest): the registrar asks that a self-hosted runner is there for every platform a release has
files for. A Mac file that a Windows computer makes says so with `"built_on": { "macos": "windows" }`; then the Windows
runner is the one that is checked. Without it, a Mac file needs a Mac runner, unless
the app's own release workflow has no Mac job and names its Mac files in a job on another system (`scripts/build-platforms.js`).
When that can't be told, the check fails.

An app is **source-versioned** when its manifest's `release.tag_prefix` is set and is not plain `v`. For those:

- The registrar decides from the **registration record**, not `manifest.version`: the registry entry's
  `registered: { version, tag }` (else the manifest's copy). Newest public release newer → register; equal and under
  6 h old → read back again; otherwise nothing.
- `register.js` (`SOURCE_VERSIONED=true`, `TAG=<release tag>`) does not rewrite the app's manifest. It adds only
  `registered: { version, tag, release_page, downloads, at }`, keeps key order, and never moves `version` backwards.
  The Projects row, Apps row (link with the real tag) and registry are written as for every app.
- `gate.js` reads back `manifest.registered`, its download link, `manifest.version` not behind the release, the
  registry's `registered`, and the Projects + Apps rows.
- **Read-back gate (Software Manager's view)**: after the public registry is pushed, every app the run registered must
  show its new version and release in the raw `public-registry.json` (no sign-in), else the run fails and opens
  "Registrar failed". `manifest.registered` is a public field there.
- `await-registration.js` accepts the record + `kami-garden-v<version>` tag, so Kami's release workflow can wait on it.

## Central update signing + web deploy (Zee Dec 20 2026, PeopleDex v0.1.0)

Two more jobs for the central publisher, so an app repo still holds no secret. Both are opt-in per release, through the
app's `stage-ready.json`, and both run BEFORE the release is made public (a failure publishes nothing):

- **Signed update feeds** — `sign: ["<app>-feed-<platform>.json", ...]`. The app stages its delta feed unsigned. The
  publisher checks it (`scripts/feed-sign.js` `checkFeed`: names this app and version, `base` is exactly this app's
  public download folder for this tag, every file is an `f-<sha256>` blob staged in this release, or one that an earlier public release of the same repo holds
  with the same SHA-256 and size (the entry then has its `url`), or empty; safe paths), signs
  the exact bytes with Ed25519, and publishes `<feed>.sig` (base64) just before the feed. A `.sig` in the stage is
  refused. Every publisher run prints the public key; apps compile it in. Org secret **`UPDATE_SIGNING_KEY`** =
  base64 of a 32-byte seed, made once with `openssl rand -base64 32` and never shown again.
- **Signature only** — `sign_only: true` next to `sign`, for an app whose public repo the App can't write to (Web AI
  Hub: `arpeggi5150/Web-AI-Hub-Releases`). The same checks and the same key, but each `<feed>.sig` goes back onto the
  staged draft and nothing is published: the app's own workflow does that once the signatures are there.
- **Android apps** — `sign_apk: ["<App>-<version>-android.apk"]` (hand-over input `sign_apk`; PassMaster, Dec 29 2026). The app stages
  the file unsigned under its public name, and the publisher puts the signed one in its place (`scripts/apk-sign.js`). The key is made
  from `UPDATE_SIGNING_KEY` and the app's id, so there is no second secret. Android takes an update only with the certificate the
  installed app has, so `data/apk-certs/<app>.pem` (public) never changes once a version is out. New app: add it to
  `data/apk-certs/apps.json`, merge, and copy the certificate that "Provision update signing key" prints. Signing without it fails.
- **Proven source** — an app in `data/proven-source.json` (PassMaster, from its security audit of Dec 30 2026) is only signed and
  published when GitHub confirms where the draft comes from: its commit is on the default branch, the version file there holds this
  version and it is not before `from`, and the run it names is the app's release workflow on that commit (`scripts/proven-source.js`).
  `hand-over` writes `commit` and `run_id` into the stage for every app. Such an app gives its pull requests no write token, so it
  can't use "Build once" for its release files: the release run builds them again from the merged code.
- **Signed for a private delivery** — `data/signed-private.json` names what is only ever signed (`id`, its `stage_repo`,
  and `with`: the app in the same repo whose Registrar run also serves it). It needs no manifest. Its list has the stage
  repo's own download folder as `base` and the tag `<id>-v<version>`. A stage of it without `sign_only` is an error, so
  nothing of it can become public. A waiting job named `await-registration (<with>)` starts the signing at once.
- **SolPlugs plugin list** — not a release: `.github/workflows/plugin-index.yml` runs every hour (and by hand after a
  plugin release), reads `index.json` from arpeggi5150/SolPlugs, checks it (`scripts/plugin-index.js`: only files of our
  own public releases, with the size and SHA-256 GitHub reports, and never an older version than last time), signs it
  with the same key and puts `solplugs/index.json` and `solplugs/index.json.sig` on the `registry` branch, where Solara
  reads them. Solara updates plugins by itself only from a signed list.
- **Web deploy to Firebase Hosting** — `web: { zip: "<App>-<version>-web.zip", headers: [<firebase.json hosting.headers>] }`.
  The site comes from the app's Vault manifest only (`web.firebase_site`, `web.firebase_project`; the service account
  must belong to that project). `scripts/web-deploy.js` makes the site on the first deploy (one site per app in the
  shared StarNet project), uploads the files through the Hosting REST API, releases, then reads every file back live
  and fails on any byte difference. A re-run whose files are already live skips the deploy. Rollback: Firebase
  console → Hosting → release history. Org secret **`FIREBASE_SERVICE_ACCOUNT`** = the JSON key of a service account
  with the **Firebase Hosting Admin** role in the shared project.

Both org secrets need Repository access that includes this repo (public repositories, or this repo by name).
`UPDATE_SIGNING_KEY` provisions itself: `.github/workflows/provision-update-key.yml` runs when it lands on main (or by
hand), makes the seed on the runner, writes it straight into Actions secrets with the release App's token (org secret
for this repo, else a repo secret here), reads the name back and prints only the public key. It never replaces an
existing key (installed apps trust it). `FIREBASE_SERVICE_ACCOUNT` cannot be made here: no Google credential exists in
the pipeline, so a person enters the service-account JSON directly in the org-secrets UI (never in chat).
Tests: `node --test tests/feed-sign-web.test.js`.

## What it does

A merge now publishes, and a publish does registration by itself:

0. **Plan** (`plan-publish.yml`) — first job of each build workflow. A push to main (a merge) publishes when this
   platform's installer for the app's version is not in its public Releases repo yet; a manual run with "publish"
   ticked publishes too (recovery). Pull requests never publish. No workflow_dispatch, no checkbox needed for a normal
   release: bump the version, merge, and it ships (Dec 6 rule "built means released", Software Manager v0.9.0 §2).
1. **Build + publish** — the app's own workflow, its publish step gated on `needs.plan.outputs.publish == 'true'`.
2. **Register** (`register.yml`) — writes the app manifest into AI-Vault,
   updates the Notion Projects row, updates the Notion Apps row, and re-runs
   the registry sync (same rules as AI-Vault
   `app-library/sync-registry-from-notion.py`, reimplemented in Node because
   that script needs `notion-cli` + the GitHub CLI, which do not exist on
   runners). Pushes the vault changes.
3. **Gate** (`check-registration.yml`) — verifies manifest + registry +
   Projects row + Apps row all reflect the new version. Fails the publish run
   when registration did not land, so an app can never again ship with no
   manifest and nobody noticing.
4. **Runner gate** (`check-runners.yml`) — first job of a publish workflow.
   Fails fast with a clear message when the runner a build needs is offline,
   instead of a 10-minute build dying mid-run.

And on a schedule, in this repo:

- **Drift check** (`drift-check.yml`, daily 07:00 Phoenix) — compares
  registry vs Projects rows vs Apps rows (+ download links vs the public
  release) and fails with a report when they disagree. Read-only.
- **Runner health** (`runner-health.yml`, every 6 hours) — checks R7-WIN11
  and Zees-MacBook-Neo are online. Fails visibly when one is down.

## Fast releases on the self-hosted runners (Software Manager v0.9.1 §2, Dec 8)

Shared actions, used the same way by every app (`uses: ZeeCreations/shared-workflows/.github/actions/<name>@main`):

- **`runner-cache`** — the build cache (node_modules, toolchains) lives on the runner's own disk, in
  `<runner work folder>/runner-cache/<key>`, not in GitHub's cache service. Restore and save are a folder rename
  (seconds), nothing is uploaded or downloaded, and entries unused for 14 days (or past the newest 6) are pruned.
  Replaces `actions/cache`, which uploaded ~190-206 MB from the runner to GitHub on every miss (5-7 minutes at
  0.0-0.2 MB/s in the v0.9.0 release run, Dec 8). Call `mode: restore` after checkout and `mode: save` with
  `if: always()` at the end of the job (see `.github/actions/runner-cache/action.yml`).
- **`job-temp`** — a job's temp files go in the runner's own job folder, emptied before every job, so a stopped test
  leaves nothing behind (Dec 24 2026: 106.8 GB of leftovers had filled R7's disk). One line right after checkout. On the
  Mac use it only where the tests open no sockets in the temp folder (socket paths there have a 104-letter limit).
- **`fresh-results`** — a program that keeps its workspace between builds (`clean: false`) starts each build with an
  empty `test-results`, so no test reads an earlier build's result as its own (Web AI Hub, Dec 25 2026: "all passed"
  with an app that only crashed). Caches and committed files stay. `job-temp` runs it; a Mac job without `job-temp`
  uses it right after checkout. The Setup check fails without either, and **GitHub App check** lists every repo that
  still lacks it. It can't see a runner that takes "the app exited with 0" for a pass: a test runner must also require
  the result file.
- **`full-tree`** — restores the checkout when an earlier job left a partial one (`sparse-checkout`) in the workspace, which
  `actions/checkout` does not undo. `job-temp` starts it. A partial checkout belongs in its own folder (`path:`).
- **A cancel must free the line** (Dec 25 2026): a job with `always()` in its own `if` ignores a cancel. If it waits for a
  machine it keeps waiting, and the run that replaces it stays "pending" (Web AI Hub run 51753963684, hours). Write
  `!cancelled()` instead: it also runs after a skipped or failed job. The Setup check fails on it; **GitHub App check**
  lists such jobs and the runs that are held up right now. Clear one with
  `gh api -X POST repos/<repo>/actions/runs/<id>/force-cancel`, only for your own program's superseded run.
- **Full artifact storage must stop nothing** (Dec 26 2026): GitHub gives all private repos together one small pot for
  Actions artifacts, and says "Artifact storage quota has been hit" when it is full. Hand a build to the next job through
  the staged draft release (`release-upload`), never `download-artifact`, and give each `upload-artifact` step
  `continue-on-error: true`. The Setup check refuses anything else; **GitHub App check** lists such jobs and what fills
  the pot, by repo. It deletes nothing.
- **Known false red: R7's graphics process** crashed twice under load during window tests (Web AI Hub run 51776727890,
  Dec 25 2026), and that run's updater test failed. The log says "The GPU process has crashed". Run the failed job again
  when R7 is quieter. The gate stays: without a green run nothing is released.
- **`machine-care`** — nobody clears a build machine's disk by hand (Zee, Dec 24 2026). `job-temp` starts it: it removes
  the folders of known tests from the system temp folder (name and contents must match `rules.js`, and nothing in them
  changed for 7 hours) and warns when less than 15 GB is free. Below 100 GB it also removes other programs' day-old built files, below 60 GB everything git ignores in checkouts no job used for 7 hours, on every runner of that PC. `machine-care.yml` in Batcave-Security-AI also runs it
  every 6 hours, because this public repo may not use the build machines. `disk-alert.yml` here reads those reports and
  keeps one issue, "Build machines: low disk space". That issue is work for Claude, never a Needs You item.
- **`windows-tools`** — Git Bash and the GitHub CLI on any Windows runner, so a job can run on whichever PC is free
  instead of waiting for R7. An installed copy is used first; otherwise one pinned, hash-checked portable copy per PC,
  shared by all its runners. Nothing is installed. After setup-node, before the first bash step. It does not lift
  Smart App Control: installer builds still need a PC that starts new, unsigned programs (label `sm-build`).
- **`electron-signing-tools`** — electron-builder's winCodeSign tools (rcedit) for a Windows runner whose service
  account may not make symlinks (NetworkService). electron-builder's own unpack of that archive fails there with "A
  required privilege is not held by the client" (Money Grows, R7-WIN11, Dec 25 2026). Unpacks the pinned, hash-checked
  archive once per account without its macOS folder, into electron-builder's cache. Before electron-builder runs.
- **Windows shell** — Windows jobs use `shell: powershell` (Windows PowerShell, always there), never `shell: pwsh`:
  PowerShell 7 is not on every build PC (Money Grows, R7-WIN11, Dec 22 2026: "pwsh: command not found"). The Setup
  check's "Windows shell" row fails on any Windows job that asks for pwsh.
- **`release-upload`** — `scripts/release-upload.js`: a build's files into its draft release, 4 at a time, biggest
  first, every attempt time-limited by size, slow or failed attempts retried with backoff (10/20/40/80 s). The Dec 7
  rule stands: `f-<sha256>` files go up only when the draft lacks them and never with `--clobber`; named files keep
  `--clobber`. Tests: `node --test tests/release-upload.test.js` (a stand-in gh, no network).
- **`link-earlier`** — only changed update files are uploaded; see the next section. Off unless an app has the step.

Same assets, same delta feed, same registration chain, same publish-on-merge trigger: only the speed changes.

## Only changed update files (Zee, Dec 28 2026)

A switch per app, off by default. With it, an update file (`f-<sha256>`) that an earlier public release already holds is
not uploaded again: its entry in the update list gets a `url` to that release. An app turns it on with one step in its own
release workflow, on the finished release folder, before `release-upload`, `hand-over` or `tested-build` (`keep`), and
before anything that lists the folder's files:

```yaml
- uses: ZeeCreations/shared-workflows/.github/actions/link-earlier@main
  with: { dir: out/pkg, feeds: "my-app-feed-win-x64.json", since: "1.4.0" }
```

**The order, for each app:**

1. Release an updater that downloads an entry from its `url` when it has one, and otherwise from `base` + `f-<sha256>`. It
   must accept addresses of other releases of its own public repo, and ranged requests must use the `url` too.
2. Then add the step, with that version as `since`. Until that version is public with this same list, nothing is linked and
   everything is uploaded, so the step can't take effect too early.
3. A computer that still has a version older than `since` can't take a linked update by itself: it needs the installer once.

**The list that Software Manager reads.** Besides the signed list, many apps publish
`update-manifest-<platform>-<arch>.json` (`sm-feed/1`), which Software Manager reads. Such a list gets links only when `feeds`
names it, next to the signed list of the same version (it has no address of its own). While it is not named it is not
changed, every file it names is still uploaded, and the app saves little or nothing. It must be in `dir` when the step
runs: a list that is made or uploaded elsewhere can't protect its files.

**The limit: Software Manager before 0.9.47 can't follow links.** It looks only in the newest release. On a PC that still
has one, an app whose `update-manifest` list has links does not update through Software Manager: the update fails and the
installed app stays as it was, until Software Manager itself is 0.9.47 or later. Software Manager normally gets there by
itself: it gets its own update ready while it is open and installs it when it is closed. It does not when "Update
immediately" is off, when it is never closed, or when it is installed in a protected folder such as Program Files, which
needs a yes to Windows' administrator prompt. So, before naming this list in `feeds`:

- `since` can't check this. It is a version of the app, not of Software Manager.
- Older versions of the app itself may read this list too. `since` must be the first version that follows links in it.
- Never do it for Software Manager's own lists while a PC may still have one before 0.9.47: it could no longer update itself.

Packed files (`gz`) and a file's `parts` are never linked.

**Old releases must stay.** A linked update needs the earlier release it points at. Nothing in this repo deletes a public
release or its finished files. Don't delete one by hand either while a newer list links to it.

Every link is checked against GitHub's own name, SHA-256 and size, here and, in a list that it signs, again by the publisher. When
something can't be read, that list is left as it is and everything in it is uploaded. Tests: `node --test tests/link-earlier.test.js`.

## Never generic names in Task Manager (Hard Rule, Zee Dec 9 2026; Software Manager v0.9.2 §2)

`name-check` — one line in any app's workflow, after the build:

```yaml
- uses: ZeeCreations/shared-workflows/.github/actions/name-check@main
  with: { exe: "dist/win-unpacked/My App.exe", enforce: "true" }   # both optional
```

`scripts/name-check.js` reads the app's `package.json` (and `electron-builder.json`): `productName` must be the app's
real name, never "Electron", and `description` must equal `productName`, because electron-builder writes the
description into the exe's FileDescription, which is the name Task Manager's Processes list shows (a tagline there
becomes the process name). With `exe` it also reads the built Windows program's FileDescription / ProductName. It warns
on every run; `enforce: "true"` makes a wrong name fail the job. Tests: `node --test tests/name-check.test.js`.

## Download links + checksums in the manifest (Batcave v0.5.0, Dec 13 2026)

`register.js` used to set `version` and leave `downloads` on the old release, so a manifest could say the new version
and hand out the old installer. Now, for every asset it is given (`asset_name` + optional `extra_assets`, e.g. the
Intel `.dmg` next to the Apple silicon one), it writes `downloads.<key>` and `downloads.release_page` for this version
and, when the manifest keeps a `checksums` object, downloads each installer once and writes its size + SHA-256
(`checksums.<key> = { bytes, sha256, file }`). `gate.js` FAILS the run when a link or a checksum file name is not this
version's. Keys: `.exe` = `windows`, `arm64 .dmg` = `mac_arm64`, `x64 .dmg` = `mac_x64`, other `.dmg` = `mac`.
Apps whose manifest has no `downloads` / `checksums` object are not touched. Tests:
`node --test tests/manifest-downloads.test.js`.

## Scripts stay CommonJS inside "type": "module" apps

`register.yml` and `check-registration.yml` check this repo out at `pipeline/` INSIDE the calling app's workspace. When
the app's own `package.json` says `"type": "module"` (Software Manager, Legal Case Manager), Node used to load
`pipeline/scripts/*.js` as ES modules and they stopped at `require` (Software Manager v0.9.1 release run 48312267065,
register-windows, Dec 9 2026). This repo's own `package.json` (`"type": "commonjs"`) is the nearest one to the scripts,
so they always load as CommonJS.

## Secrets

App repos hold **no secret**. On GitHub Free, organization secrets reach public repos only, so every secret lives here,
once, for every program, and the work that needs one runs here. The **Setup check** lists them by name, set or missing.

| Secret | Used for |
| --- | --- |
| `RELEASE_APP_ID`, `RELEASE_APP_PRIVATE_KEY` | The Publisher App: staged drafts, public releases, AI-Vault, reading runs |
| `NOTION_TOKEN` | Projects and Apps rows |
| `RUNNERS_TOKEN` | Reads the org's self-hosted runners |
| `RUNNER_LABELS_TOKEN` | The Watchdog only: puts `mac-open` on and off the MacBook, and keeps `sm-build` on the Alienware R9 (org, Self-hosted runners: read and write) |
| `MASTER_BOARD_TOKEN` | Master Board cards |
| `UPDATE_SIGNING_KEY`, `FIREBASE_SERVICE_ACCOUNT` | Signed update feeds, web deploys |
| `CODEC_NOTION_TOKEN` | **Hub key** (`hub-key.yml`) only: the Notion key of our own hub, sealed for the hubs in `data/hub-keys.json` before it leaves here. Not sent while it can reach a Notion database that is closed to it (`data/hub-key-reach.json`) |
| `NOTION_TEST_TOKEN` | **Sandbox check** only: a test Notion workspace, never the real one |

Muse sets a missing one here by the approved route: never in a chat, never in an app repo, never Zee.

**Sandbox check** (`sandbox-check.yml`): runs an app's `acceptance/sandbox.test.ts` from its `main` against the test Notion
workspace, on a GitHub-hosted machine. The log shows only counts, because app repos are private and this log is public.
It first says whether Notion accepts the token and how many databases named as a sandbox it reaches.

## Runner scope and Master Board push (hard rule, Dec 24 2026)

No program asks Zee to register a runner, push a card, add or make a secret or signing key, publish or delete a release,
or choose a web host. Setup, the central publisher and the Registrar do it:

- **Card by hand**: the **Board note** workflow puts what a release waits for, or its evidence links, on the program's
  Master Board card. Muse or Claude runs it; its inputs are public. The Registrar still pushes its own card at registration.
  **Board status card** does the same for a card with another id (say `save-manager` next to `sof-app-save-manager`).
  A push counts only when the board says it changed the card, it drops an old question unless the lane is `waiting_zee`,
  and both workflows print the program's live cards, or why the token could not read them.
- **Setup**: run the **Setup check** workflow here (`app`, `name`, `repo`, `platforms`). It fails unless a self-hosted
  runner serves that exact repo for each platform, the release route below is complete, and the program's card landed on
  the Master Board.
- **Release route** (`scripts/setup-route.js`, part of the Setup check): the program is in the AI-Vault library, with a
  name, a kind, a version and a genre from `data/genres.json` (the release read-back refuses any other); its public repo
  exists and the publisher's App reaches it; its manifest names a web site in the shared Firebase project
  (`web.firebase_site`, `web.firebase_project`) or says `web.kind: "self-hosted"`; and its workflows hold no secret that
  this repo already has (board, Firebase, signing, publishing, Vault, Notion, runners). It also fails when the build repo
  does not exist (Muse makes it, never Zee), and when a job asks for a runner label that no online runner has. A library
  (`kind: "library"`) needs no web site.
- **Labels**: `sm-build` is only for a job that starts a new, unsigned program (the installer build and its tests). Web,
  plan and staging jobs ask for `[self-hosted, Windows]`, so any free PC takes them. LuisV-PC has no Git, so a shared
  job there must not check out: `await-registration` and `check-runners` are actions that need none. One exception: the job that stages a kept
  build (Build once, step 3) asks for `builder`, for the connection.
- **Release**: the Registrar checks the same two things. Org repos use the org's runners. A personal-account repo
  (`arpeggi5150/AI-Vault`) needs its own, one per platform; any online machine with the label counts.
- **Board**: the token (`MASTER_BOARD_TOKEN`) lives in this repo only, the address in `merge-bot/config.json`. Program
  workflows never push and hold no board secret. The last push of each program is `board/<app>.json` on `registry`.
  A release from before this rule gets its card with **Registrar + public registry**: `only=<app>` and `audit` on.
- **Daily audit**: both columns for every program, in the issue "Registration audit found gaps".

A program thread that shows one of these as Needs You is a setup defect: fix it here or on the runner machine.

## Onboarding a new app

0. In this repo (`ZeeCreations/shared-workflows`), Settings → Actions →
   General → Access must be **"Accessible from repositories in the
   'ZeeCreations' organization"**. The default is "Not accessible" — with
   that, any caller fails at startup with `workflow was not found` and no
   job ever runs. (Set Dec 1, 2026 after run #11 of Web AI Hub died this
   way.)

1. Run the **Setup check** workflow for the program. It must pass before the build starts. Add no secret to the app repo.
   Each build machine job that checks code out has `job-temp@main` right after checkout; the check fails without it.
2. Give the release workflow a plan job first, `needs: plan` on the build jobs, and publish steps gated on
   `needs.plan.outputs.publish == 'true'`. Each platform's build ends with the `hand-over` action ("Windows never waits for the
   Mac"), which stages its files in a draft release of the app repo and uploads `stage-ready.json` last. Keep `cancel-in-progress` off for main, so a second merge never cancels a release half-way.

```yaml
  plan:
    uses: ZeeCreations/shared-workflows/.github/workflows/plan-publish.yml@main
    with:
      asset_name: My-App-{version}-win-x64.exe
      manual_publish: ${{ inputs.publish == true }}
```

3. End it with the Registrar step. Nobody starts the Registrar by hand: the Watchdog sees this job, also while it waits
   for a runner, and starts the Registrar for the app within a few minutes. It does the same for a job in a step named
   "Wait for the central publisher", and for a caller pinned to an older version of this workflow. The job passes only when
   every installer in the public release is linked in the registry, so a Mac build that joins later is registered too.

```yaml
  register:
    needs: [plan, macos]   # one such job per platform, after the job that hands that platform over
    if: needs.plan.outputs.publish == 'true'
    uses: ZeeCreations/shared-workflows/.github/workflows/await-registration.yml@main
    with: { app_slug: my-app, platform: macos }
```

4. Hard rule (Dec 21 2026): the release workflow is not done until it has the Registrar step (`await-registration.yml`,
   or `register.yml` + `check-registration.yml` here). The daily registration audit fails on any program without it.
5. The first publish registers the app automatically. Nothing to paste to
   Claude, no manual manifest, no manual sync.

## How the pieces read the app

The register/gate scripts read `./package.json` (version) and
`./host.config.json` (`appName`, `releasesRepo`, `privateRepo`, and optional
`vaultPath` for an app that lives deeper than `programs/<slug>/`, e.g.
`programs/utilities/legal-case-manager/`) from the caller repo checkout.
Without `vaultPath`, register uses the Projects row's Vault Path, then the
registry entry, then `programs/<slug>/`. The registry sync never drops an app
whose manifest is still in the vault unless its Projects row says
"Past — do not register". The gate checks the manifest the registry points at. `asset_name` may contain `{version}` and it is replaced
with the package version. The download URL is built as
`https://github.com/<releasesRepo>/releases/download/v<version>/<asset>`.

The register step never overwrites Notion Notes, never changes an existing
row's Visibility, and never touches a row it did not match by Registry ID
(Projects) or Name (Apps). A brand-new app gets a Projects row (Visibility
Hybrid, Sync Trigger "On stable release only") and an Apps row (Type
Software, Level Demo — correct them in Notion if wrong).

## Recovery

- **Register failed, publish succeeded:** re-run the failed jobs of the merge's
  run, or run the workflow by hand with publish ticked. The publish script skips assets that already exist, and
  register converges (it merges, never duplicates).
- **Gate failed after register:** read the failing check in the log. Usually
  a Notion write did not land — re-run the publish workflow.
- **Drift check red:** read `drift-report.md` in the run's artifacts. Each
  gap names the exact fix. Most gaps are fixed by the next publish; a missing
  Apps row or a stale Version is fixed in Notion by hand.
- **Runner health red:** wake the machine, log in, start the runner service
  (Mac: `./svc.sh start` in `~/actions-runner-zeecreations-org`).

## Conventions (hard rules, from the app builds)

- Every job runs on `[self-hosted, Windows]` (R7-WIN11). Never GitHub-hosted
  runners. The Mac runner only builds and tests Mac apps.
- Node 22, no npm dependencies in these scripts — plain Node with global
  `fetch`, so nothing needs installing on the runners.
- Workflows are called `@main` for now. Tag releases (`v1`, `v1.1`) when the
  pipeline stabilises and pin callers to a tag.

## Which apps publish on merge (Dec 8, 2026)

- Web AI Hub: `plan-publish.yml` in both build workflows.
- Legal Case Manager: its own plan job (same rule: a push to main whose version has no release yet).
- Software Manager: `release.yml` runs on every push to main that changes `VERSION`, and calls `register.yml` +
  `check-registration.yml` after publishing.

## Scripts

- `scripts/register.js` — manifest + Projects row + Apps row + registry sync.
- `scripts/gate.js` — post-register verification (read-only).
- `scripts/drift-check.js` — registry vs Projects vs Apps comparison.
- `scripts/runner-check.js` — org runner status via the GitHub API.

Test a change to `register.js` without writing anything: call
`register.yml` with `dry_run: true` (workflow_dispatch on a caller, or the
manual test below). `node --check scripts/*.js` for syntax.

## Public registry, no sign-in (org-secrets + public-registry brief, Zee Dec 12 2026)

`public-registry.yml` (every 10 minutes, on demand, and when its script changes) builds **one public file** from
AI-Vault `programs/software-registry.json`, every app's manifest and each app's newest public release, and commits it
with the app icons to this repo's `registry` branch:

```
https://raw.githubusercontent.com/ZeeCreations/shared-workflows/registry/public-registry.json
```

Software Manager reads that one file with no token and no GitHub API call (raw.githubusercontent.com and release
downloads are not the API, so the 60-an-hour limit never applies). Each app entry: `manifest` (public fields only:
`scripts/public-registry.js` PUBLIC_FIELDS; no vault paths, private repo names or notes), `release` (`tag_name`,
`html_url`, `download_base`, `assets[]` with `browser_download_url`, `size`, `digest`; delta `f-<sha256>` blobs are
not listed: their URL is `download_base` + name) and `icon_url`. `manifest.overseer` (schema 1.2) says how a program is wired to
the overseer: which client it is, where its address and key go, and which part Software Manager runs on Unraid
(`scripts/overseer-wiring.js`; a block with an unknown field is left out, with `wiring_problem`). Apps whose builds are not public (no `public_repo`)
appear as `{ id, public: false, manifest_path, vault_path }` (paths only; a signed-in Software Manager reads those apps from the Vault). A build that lost more than a fifth of the apps is refused, never published.
Runs on GitHub-hosted ubuntu (this repo is public); needs only `VAULT_TOKEN`. Tests: `node --test tests/public-registry.test.js`.
