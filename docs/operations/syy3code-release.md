# syy3code releases

Pushing a version tag to `syyisan/syy3-code` runs the **Desktop release** workflow
([windows-release.yml](../../.github/workflows/windows-release.yml)). It builds an unsigned Windows
x64 installer, a Linux x64 AppImage and a Linux x64 CLI archive and publishes them as
[one GitHub Release](#what-a-release-holds). Final releases and release candidates also publish
signed manifests to the [update feed](#update-feed-github-releases) for installed apps.

- [First-time setup](#first-time-setup): repository settings, update feed, build runner.
- [Every release](#every-release): milestone, CI, tag, verify, close.
- [Deprecating a release](#deprecating-a-release): warn its users and stop updates to it.
- [Troubleshooting and reference](#troubleshooting-and-reference).

`syy` in the commands below is the git remote for `syyisan/syy3-code`. What may be pushed there is
limited by [CONTRIBUTING.md](../../CONTRIBUTING.md#2-ブランチと-push).

## First-time setup

### GitHub repository settings

1. Set `main` as the default branch under **Settings → General → Default branch**. Scheduled runs
   and the default selection in **Run workflow** use this branch.
2. Enable Actions under **Settings → Actions → General** ("Allow all actions and reusable
   workflows").
3. Ensure **Issues** is checked under **Settings → General → Features** so the weekly **Upstream
   watch** workflow can maintain its tracking issue.

### Update feed (GitHub Releases)

Installed Windows apps and AppImages update from
`https://github.com/syyisan/syy3-code/releases/download/update-feed/`: the files of the
`update-feed` Release, a fixed prerelease the workflows create on first use and overwrite on every
publish. The URL and the signing key's public half are compiled into every build
(`APP_UPDATE_FEED_URL` and `APP_UPDATE_PUBLIC_KEYS` in
[appIdentity.ts](../../packages/shared/src/appIdentity.ts)), so keep both, and never delete or
rename the `update-feed` Release. `releases/latest/download` is not used because it skips
prereleases. Leave **Immutable releases** off under **Settings → General → Releases**: it would
refuse the overwrites the feed depends on.

Create the `release` environment under **Settings → Environments** in `syyisan/syy3-code` and store
the signing key there for the **Update feed upload** and **Deprecation list** jobs:

| Name                 | Kind   | Value                                               |
| -------------------- | ------ | --------------------------------------------------- |
| `UPDATE_SIGNING_KEY` | secret | The Ed25519 private key (PEM) that signs feed files |

The key signs `latest.yml`, `nightly.yml`, their `-linux` counterparts, and the
[deprecation list](#deprecating-a-release). Keep an offline copy of it. Without it no installed app
can be updated.

### Build runners

The Windows installer job runs on `windows-latest`. The AppImage, the other Linux builds,
publishing, and feed checks run on `ubuntu-24.04`, which sets the oldest glibc the AppImage starts
on ([linux-glibc.ts](../../scripts/linux-glibc.ts) fails a build above 2.39). The Windows build needs
roughly 10–15 GB of free disk space.

### macOS builds

[macos-build.yml](../../.github/workflows/macos-build.yml) builds the Apple silicon DMG and CLI
archive on GitHub's `macos-26` runner and checks that both start. It publishes nothing, so use it to
try any branch:

```bash
gh workflow run macos-build.yml -R syyisan/syy3-code --ref <BRANCH> -f version=1.2.0-test.1
gh run download <RUN_ID> -R syyisan/syy3-code -n macos-files  # kept for a day
```

Two repository variables under **Settings → Secrets and variables → Actions → Variables** change what
a release does. Both are off until they are set to `true`:

| Variable        | Effect                                                                                |
| --------------- | ------------------------------------------------------------------------------------- |
| `MACOS_RELEASE` | The Desktop release workflow also builds the macOS files and adds them to the Release |
| `MACOS_SIGNING` | macOS builds are [signed and notarized](#macos-signing); without it they are ad hoc   |

Before the first release with `MACOS_RELEASE`, update what the user docs say about supported systems.

### macOS signing

An ad hoc build works, but macOS blocks its first launch until the user allows it, may ask for
privacy permissions again after each update, and cannot update inside the app. To sign:

1. Join the Apple Developer Program, create a **Developer ID Application** certificate, and export it
   with its private key as a password-protected `.p12`.
2. In App Store Connect, create a team API key that may notarize, and download its `.p8` file.
3. Create the `macos-signing` environment under **Settings → Environments**, limited to `main` and
   `v*` tags, with these secrets:

   | Name               | Value                                       |
   | ------------------ | ------------------------------------------- |
   | `CSC_LINK`         | The `.p12` file, base64-encoded             |
   | `CSC_KEY_PASSWORD` | The password of the `.p12`                  |
   | `APPLE_API_KEY`    | The contents of the `.p8` file              |
   | `APPLE_API_KEY_ID` | The key's ID                                |
   | `APPLE_API_ISSUER` | The issuer ID of the App Store Connect team |

4. Set `MACOS_SIGNING` to `true` and make a test build from `main`. It fails if a secret is missing,
   if Apple refuses the notarization, or if Gatekeeper would refuse the app.

The environment has no required reviewer: a build waiting for approval would leave the macOS files
out of the release. Signing alone does not turn on in-app updates, which also need a macOS manifest
in the [update feed](#update-feed-github-releases).

## Every release

Run the commands in Git Bash or PowerShell, inside your checkout.

### Version naming

Tags are plain semver: `vX.Y.Z-rc.N` for release candidates and `vX.Y.Z` for final releases. For
example, `v1.2.0` follows its rc builds, and the rc after it is `v1.2.1-rc.1`.

| Version suffix                                        | Result                                                                                                |
| ----------------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| none                                                  | Final release                                                                                         |
| `-rc.1`, `-test.1`, or any other `-`                  | Marked **Pre-release** on GitHub; use for test builds                                                 |
| `-nightly.YYYYMMDD.N`, `-preview.YYYYMMDD.N`, `-pr.*` | Rejected: `scripts/build-desktop-artifact.ts` reserves them for nightly and PR-preview build channels |

The examples below release `v1.2.0-rc.2`.

### 1. Check the milestone

Every rc has a [milestone](syy3code-issues.md#マイルストーン) named after its tag. Before tagging,
move its unfinished issues and unmerged pull requests to the next one (create that first if needed):

```bash
gh api "repos/syyisan/syy3-code/milestones" --jq '.[] | [.number, .title, .open_issues] | @tsv'
gh issue list -R syyisan/syy3-code --milestone v1.2.0-rc.2
gh api -X POST repos/syyisan/syy3-code/milestones -f title=v1.2.0-rc.3
gh issue edit <ISSUE_NUMBER> -R syyisan/syy3-code --milestone v1.2.0-rc.3
gh pr list -R syyisan/syy3-code --search "milestone:v1.2.0-rc.2"
gh pr edit <PR_NUMBER> -R syyisan/syy3-code --milestone v1.2.0-rc.3
```

### 2. Run CI and the Windows tests

The public repository runs [CI](../../CONTRIBUTING.md#ci-cd) automatically for code changes. Windows
tests are not a required check on pull requests; they are required for releases. Before tagging,
run both by hand on `main` to verify the exact commit you are about to tag. A manual
`windows-pr-tests.yml` run tests every package.

The Desktop release workflow enforces this: it stops before building unless a manually started CI
run and a manually started Windows test run both succeeded on the exact commit it releases (see
[No successful CI run](#no-successful-ci-run)).

```bash
gh workflow run ci.yml -R syyisan/syy3-code --ref main
gh workflow run windows-pr-tests.yml -R syyisan/syy3-code --ref main
gh run list -R syyisan/syy3-code --branch main --event workflow_dispatch --json databaseId,workflowName,headSha,status,conclusion
gh run watch <RUN_ID> -R syyisan/syy3-code --exit-status
```

The new runs can take a few seconds to appear in the list. Each run's `headSha` is the commit it
tests, and its `conclusion` must end as `success`. Both runs must succeed on the same `headSha`.
That is the commit to tag.

### 3. Tag

Tag exactly the `headSha` of the successful runs, even if `main` has moved since, and push only
that tag (never `git push --tags`: your local clone also holds upstream tags).

```bash
git fetch --no-tags syy main
git tag v1.2.0-rc.2 <HEAD_SHA>
git push syy v1.2.0-rc.2
```

**Without local tagging:** open **Actions → Desktop release → Run workflow** on GitHub, keep branch
`main`, enter `1.2.0-rc.2`, and click **Run workflow**. That builds the current `main`
commit and creates the tag when publishing the GitHub Release, so use it only while that commit is
still the `headSha` of the successful CI and Windows test runs. If it cannot create the tag, see
[Tag creation fails](#tag-creation-fails-403).

### 4. Verify the release

```bash
gh run watch -R syyisan/syy3-code
gh release view v1.2.0-rc.2 -R syyisan/syy3-code
```

- The GitHub Release lists every file in [What a release holds](#what-a-release-holds), and its
  **Pre-release** mark matches the version.
- The CLI archive matches `SHA256SUMS`. In Git Bash or a Linux shell, in an empty folder:

  ```bash
  gh release download v1.2.0-rc.2 -R syyisan/syy3-code -p SHA256SUMS -p 't3-*-linux-x64.tar.gz'
  sha256sum --check --strict --ignore-missing SHA256SUMS  # t3-1.2.0-rc.2-linux-x64.tar.gz: OK
  ```

- For an rc, `nightly.yml` and `nightly-linux.yml` in the `update-feed` Release name the new
  version. For a final release, those and `latest.yml` and `latest-linux.yml` name it, except where
  a manifest already points to a newer version. See [Verify the update feed](#verify-the-update-feed)
  for the signature check.
- Use an install of an earlier release that reads this feed, on Windows and on Linux, to verify that
  Nightly offers the new rc and Stable continues to offer only final releases.
- On Windows, update through two successive releases. The first update can use the full installer
  if it has no usable cached copy. After installing it, check the updater log for the next release's
  range download and compare its byte count with the full installer size. On a test feed, repeat
  with the new `.exe.blockmap` missing or the server ignoring `Range`, and verify that the full
  installer downloads and installs.
- On a Linux x64 machine with systemd user services that has an earlier release with a CLI archive,
  run `syy3code update 1.2.0-rc.2`, then `syy3code service status`. For a first install, follow
  [Install on a Linux server](../user/install.md#linux-without-the-desktop-app) and run
  `syy3code service install`.

### 5. Close the milestone

```bash
gh api -X PATCH repos/syyisan/syy3-code/milestones/<MILESTONE_NUMBER> -f state=closed
```

## Deprecating a release

Deprecate a final release or rc that has a serious problem. Installed apps then:

- warn the people running it, in the sidebar and under **Settings → About → Version**, with your
  reason;
- never offer or install it as an update, including a download that has not been installed yet.

Publish a newer release to replace a deprecated one. Each manifest keeps its current version until
a newer release for that track is published, so Nightly waits for the next rc or final release
after an rc it points to is deprecated. Versions match exactly, and apps read the list before each
update check. Builds with updates turned off or with a managed feed skip the list.

The **Deprecate release** workflow
([deprecate-release.yml](../../.github/workflows/deprecate-release.yml)) changes two things at
once, and deletes no release or installer:

| Where          | `deprecate`                                                         | `undeprecate` |
| -------------- | ------------------------------------------------------------------- | ------------- |
| Update feed    | Adds the version to the signed `deprecations.json`                  | Removes it    |
| GitHub Release | Prefixes the title with `[非推奨] ` and adds a warning to the notes | Removes both  |

### Deprecate

Open **Actions → Deprecate release → Run workflow** on branch `main`:

| Input      | Value                                                                                 |
| ---------- | ------------------------------------------------------------------------------------- |
| `version`  | The final release, for example `1.2.0`                                                |
| `action`   | `deprecate`                                                                           |
| `severity` | `critical` for data corruption or loss, failure to start, or security; else `warning` |
| `reason`   | One line in Japanese, shown to users as written: what happens to them and what to do  |
| `fixed_in` | The newer release that fixes it, if there is one; otherwise leave it empty            |

Or from a shell:

```bash
gh workflow run deprecate-release.yml -R syyisan/syy3-code \
  -f version=1.2.0 -f action=deprecate -f severity=critical \
  -f reason="起動時にスレッドの履歴が消えることがあります。更新してください。"
```

If you ask people to install an older version by hand, say in `reason` that it may not read data
the newer version already changed.

### Publish the fix

Make a [release](#every-release) as usual. Then run `deprecate` for the same version again with
`fixed_in` set to the new release; it replaces the entry. A `critical` warning gets its **Update
now** button only once `fixed_in` is set and that version, or a newer one, can be installed. An rc
offered after a final `fixed_in` does not count, because it can predate the fix.

### Take it back

Run the workflow with the same `version` and `action: undeprecate`. Apps remove the warning and
offer the version again at their next check: within the hour, after the machine wakes, or on
**Check for updates**.

### Check the result

- The run is green.
- The GitHub Release title and notes match the action.
- On a test PC running that version, **Check for updates** shows the warning (or removes it).

Re-running a release's **GitHub Release** job rewrites its title and notes. Run `deprecate` again
afterwards.

## Troubleshooting and reference

### No successful CI run

**Require a successful CI run** and **Require a successful Windows test run** in the **Resolve
version** job fail when no manually started CI run, or no manually started `windows-pr-tests.yml`
run, succeeded on the released commit; nothing has been built or published. Run the missing one on
the tag, wait for `success`, then click **Re-run failed jobs** on the release run:

```bash
gh workflow run ci.yml -R syyisan/syy3-code --ref v1.2.0-rc.2
gh workflow run windows-pr-tests.yml -R syyisan/syy3-code --ref v1.2.0-rc.2
```

If either fails because of the code, fix it on `main` and release a new version.

### One platform fails to build

The **GitHub Release** job needs the JS bundle and CLI archive, the Windows and the Linux job, so
nothing is released or announced without one of their files. It also stops before creating the
release if the archive does not match `SHA256SUMS`. Fix a passing problem and click **Re-run failed
jobs**. The other jobs' files are kept for a day; after that, use **Re-run all jobs**. If the code is
at fault, fix it on `main` and release a new version.

### The macOS files are missing

No other job waits for the **macOS** and **Add the macOS files** jobs, so the release and the update
feed are complete without them. Click **Re-run failed jobs** within a day; after that the JS bundle is
gone, and re-running everything publishes the other files again. If the code is at fault, leave the
release as it is and fix the next one.

### Install exits with code 9

`vp` keeps only the low byte of a child's exit code, so `9` with no error text is usually pnpm
crashing with `0xC0000409`. pnpm older than 12.20.0 does this at random on its first HTTPS request,
mostly on loaded Windows VMs.
The same happens to `vp i` in a terminal.

Keep `packageManager` in the root `package.json` at 12.20.0 or later, including when an upstream sync
changes that line or `pnpm-lock.yaml`. A branch that still pins an older pnpm can only be re-run
until the install succeeds.

### infra/relay is not part of the build

T3 Connect is off, so `infra/relay` (the Cloudflare relay) sits outside the pnpm workspace, knip, the
release smoke check, `typecheck-all.sh`, and the formatter and linter. Nothing in this repository
deploys it. The files stay in the tree so upstream patches to them still apply. When an upstream
sync lists a commit that only touches `infra/relay`, there is nothing to take.

### Tag creation fails (403)

This affects only untagged **Run workflow** builds. If a commit modifies `.github/workflows/` on
`main` while the build is still running, GitHub blocks `GITHUB_TOKEN` from creating a new tag at
the older commit (HTTP 403). Push the tag at the built commit manually and click **Re-run failed
jobs**.

### Update feed upload fails

The **Update feed upload** job runs after the GitHub Release is published, which stays intact.
Fix the cause and click **Re-run failed jobs**. Apps reject a manifest while its signature and
contents disagree.

- **The signature does not verify:** `UPDATE_SIGNING_KEY` is not the private half of a key in
  `APP_UPDATE_PUBLIC_KEYS` at the released commit.
- **The Update feed check job fails:** open the URL it names. The feed URLs are public only while
  the repository is public. When only this job fails, **Re-run failed jobs** checks again without
  uploading, for 7 days. Once a newer release has replaced the manifest, check that release's run
  instead.

### Deprecate release fails

Each job can be retried with **Re-run failed jobs**; the **GitHub Release mark** job follows
whatever the published list says at that moment. The **Deprecation list** job applies its run's
inputs again, so after a later run, start a new run instead of re-running it.

- **There is no GitHub Release:** `version` has a typo, or was never released.
- **The update-feed Release has only one of deprecations.json and deprecations.json.sig, or the
  signature does not verify:** the published list and its signature do not belong together, so apps
  ignore it too (running apps keep the last list they verified). A failed upload puts back what it
  had replaced, so this usually means that restore failed too (the log says so) or the key is no longer
  in `APP_UPDATE_PUBLIC_KEYS`. Delete both files from the `update-feed` Release
  (`gh release delete-asset update-feed deprecations.json -R syyisan/syy3-code`, then the same for
  `deprecations.json.sig`), then run `deprecate` again for every release whose title starts with
  `[非推奨]`. While the files are missing, running apps keep the last list they verified.
- **The Public list check job fails:** read its log as for the
  [update feed check](#update-feed-upload-fails). It does not stop the Release mark. Once a later run
  has changed the list, check that run instead.

### Actions usage

Standard GitHub-hosted runners are free for public repositories. Temporary build artifacts
are deleted after publishing the GitHub Release. Signed manifests are kept for seven days
so the feed check can be retried.

### Release notes

The notes list the commit subjects since the previous `v*` tag, grouped by conventional-commit type
([syy3code-release-notes.sh](../../scripts/syy3code-release-notes.sh)), and mark cherry-picks made
with `-x` as taken in. A final release lists only the changes since the tag just before it, which
may be an rc tag.

### Installed builds

Install steps and what syy3code shares with T3 Code / M3 Code are in the
[README](../../README.md#インストールと更新). Further details:

- **Identity:** app id `com.syyisan.syy3code`, Windows install directory `Programs\syy3code`,
  profile folder `syy3code-v2`, `syy3code://` URL scheme, and `syy3code` CLI command (T3 Code /
  M3 Code and `t3` stay untouched).
- **Data home:** `~/.syy3code` (`T3CODE_HOME` overrides). A home that leads to `~/.t3` or `~/.m3`
  is refused unless its migration history shows that syy3code already runs on it.
- **First-launch import:** on the first packaged launch while `~/.syy3code/userdata` does not exist,
  syy3code atomically copies `~/.t3/userdata` (plus `plugins` and `workflows`) via a staging
  directory and leaves `~/.t3` unchanged. To start empty instead, create `~/.syy3code/userdata`
  before launching.
- **Updates:** packaged Windows builds and AppImages check the
  [update feed](#update-feed-github-releases) 15
  seconds after launch, every hour, 15 seconds after the machine wakes, and on **Check for
  updates**. A failed automatic check keeps an offered update and retries once two minutes later.
  Stable gets newer final releases. Nightly gets newer final releases and rc builds. An rc starts
  on Nightly by default, and so does `syy3code update` run on an rc. Set the track under
  **Settings → About → Version**. If you switch from an
  rc to Stable, the app waits for a final release newer than the installed rc. Download an offered
  update from the sidebar and restart to install it. To update from a version earlier than
  `v1.2.0-rc.1`, run a newer Windows installer from GitHub Releases by hand. An AppImage takes an
  update by replacing its own file, so it must be somewhere the user can write. An extracted
  AppImage gets no update offers.
  `T3CODE_DISABLE_AUTO_UPDATE` and a managed policy that turns updates off stop the checks. A
  managed policy's feed URL replaces the feed and is read without the signature check. Before each
  check of the signed feed, the app reads the [deprecation list](#deprecating-a-release).
- **Remote environments:** SSH remote environments need a Linux x64 host, which downloads the
  release's CLI archive. WSL works out of the box because the same archive is bundled inside the
  Windows installer.

### What a release holds

| File                                                                  | For                                                               |
| --------------------------------------------------------------------- | ----------------------------------------------------------------- |
| Windows installer (`.exe`) and its `.blockmap`                        | Windows installs and app updates                                  |
| `syy3code-x86_64.AppImage`                                            | Linux desktop installs and app updates                            |
| `t3-<version>-linux-x64.tar.gz`                                       | The standalone server and `syy3code` command                      |
| `syy3code-<version>-arm64.dmg` and `t3-<version>-darwin-arm64.tar.gz` | The same for Apple silicon, with [`MACOS_RELEASE`](#macos-builds) |
| `SHA256SUMS`                                                          | The checksums of the CLI archives                                 |
| `rc.yml` or `latest.yml`, and their `-linux` files                    | What the update feed job signs                                    |
| `source-*.tar.gz` and `source-SHA256SUMS.txt`                         | LGPL and GPL sources                                              |

`syy3code update`, `syy3code service install`, **Update server** and SSH hosts download the archive
and `SHA256SUMS` from `releases/download/v<version>/`
([cliRelease.ts](../../packages/shared/src/cliRelease.ts)), so keep both names. A release without
an archive for a system, such as Windows or arm64 Linux, makes those commands fail there at the download
step.

### What the update feed holds

An rc publishes its `rc.yml` as `nightly.yml` and its `rc-linux.yml` as `nightly-linux.yml`. A
final release publishes its manifest as both `latest.yml` and `nightly.yml`, and its Linux manifest
as both `latest-linux.yml` and `nightly-linux.yml`. Other prereleases stay on GitHub Releases. The
installer, its `.blockmap`, and the AppImage (`syy3code-x86_64.AppImage`, which embeds its
blockmap) stay in the version's own Release. The feed job:

1. Points each manifest's installer (`path` and each file's `url`) at
   `https://github.com/<repository>/releases/download/v<version>/`, signs it (base64 Ed25519), and
   checks the signature, version, installer URL and sha512 with
   [syy3code-update-feed.ts](../../scripts/syy3code-update-feed.ts).
2. Creates the `update-feed` Release if it is missing.
3. Skips each manifest whose published version is already newer. Each is checked on its own.
4. Uploads the signature before its manifest, each replacing the previous file. `--clobber` deletes
   a file before uploading its replacement, so a failed upload puts back what it had replaced
   ([update-feed.sh](../../.github/scripts/update-feed.sh)).

Then the **Update feed check** job reads the public files through their download URLs, as the apps
do, and compares the manifests and signatures with the uploaded ones. It also reads the first bytes
of the installer and AppImage the manifests name, the installer's blockmap, and the size of the
AppImage's embedded one.

The `update-feed` Release also holds `deprecations.json` and `deprecations.json.sig`, which only
the [Deprecate release](#deprecating-a-release) workflow writes.

The installer is unsigned. The manifest's SHA-512 protects the download, and the app offers
an update only when the manifest signature verifies against an embedded key.

### Verify the update feed

In Git Bash or a Linux shell, use `nightly.yml` for Nightly or `latest.yml` for Stable, and
`nightly-linux.yml` or `latest-linux.yml` for the AppImage.

```bash
base=https://github.com/syyisan/syy3-code/releases/download/update-feed
manifest=nightly.yml
curl -fsSLO "$base/$manifest"
curl -fsSLO "$base/$manifest.sig"
cat > syy3code-update.pub <<'PEM'
-----BEGIN PUBLIC KEY-----
MCowBQYDK2VwAyEAIG5WLjIBXu2ftEDcFGNM2ClJArAcSmcTWgUD2ERsjwo=
-----END PUBLIC KEY-----
PEM
openssl base64 -d -A -in "$manifest.sig" -out "$manifest.sig.bin"
openssl pkeyutl -verify -rawin -pubin -inkey syy3code-update.pub \
  -in "$manifest" -sigfile "$manifest.sig.bin"  # Signature Verified Successfully
installer=$(sed -n 's/^path: //p' "$manifest" | tr -d '\r')  # the version's GitHub Release
curl -fsSL -o installer.bin "$installer"
openssl dgst -sha512 -binary installer.bin | openssl base64 -A; echo
grep '^sha512:' "$manifest"                   # the same value
```

### Replace the signing key

An installed app trusts only the keys its own version embeds. Each manifest carries one signature.
Change keys over two releases:

1. Generate a pair:
   `openssl genpkey -algorithm ed25519 -out update-signing.pem`, then
   `openssl pkey -in update-signing.pem -pubout`.
2. Add the new public key to `APP_UPDATE_PUBLIC_KEYS`, keeping the old one, and publish a final
   release while `UPDATE_SIGNING_KEY` still holds the old key.
3. After installs have taken that release, replace the secret in the `release` environment
   (`gh secret set UPDATE_SIGNING_KEY --env release -R syyisan/syy3-code < update-signing.pem`),
   store the key offline, and delete the local file.
4. If any release is deprecated, run [Deprecate release](#deprecating-a-release) once for one of
   them, which signs the list with the new key while the old public key still verifies it.
5. In that or a later release, remove the old public key.

Once a release is signed with the new key, an app that skipped the step 2 release cannot update by
itself: run the newer installer by hand.

- **Old key leaked:** follow the same steps without delay.
- **Private key lost:** put a new public key in a release, replace the secret, and install that
  release by hand on every machine.
