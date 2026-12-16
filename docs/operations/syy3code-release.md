# syy3code releases

Pushing a version tag to `syyisan/syy3-code` runs the **Windows release** workflow
([windows-release.yml](../../.github/workflows/windows-release.yml)). It builds an unsigned Windows
x64 installer and publishes it as a GitHub Release. Final releases and release candidates also
publish signed manifests to the [update feed](#update-feed-github-releases) for installed Windows
apps.

- [First-time setup](#first-time-setup): repository settings, update feed, build runner.
- [Every release](#every-release): milestone, CI, tag, verify, close.
- [Deprecating a release](#deprecating-a-release): warn its users and stop updates to it.
- [Bridging installs that read R2](#bridging-installs-that-read-r2-temporary): once, after the move.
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

Installed Windows apps update from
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

The key signs `latest.yml`, `nightly.yml`, and the [deprecation list](#deprecating-a-release). Keep
an offline copy of it. Without it no installed app can be updated.

The [R2 bridge](#bridging-installs-that-read-r2-temporary) also needs, until it is removed, the
secrets `R2_ACCESS_KEY_ID` and `R2_SECRET_ACCESS_KEY` (an R2 API token with **Object Read & Write**
on the bucket only) in the `release` environment, and the repository variables `R2_ACCOUNT_ID`
(the S3 endpoint's first label) and `R2_BUCKET` (`syy3code-updates`). Leave the bucket, its custom
domain `syy3updates.syyisan.com`, and its Cloudflare rules as they are until old installs have
updated.

### Build runners

The Windows installer job runs on `windows-latest`. Linux builds, publishing, and feed checks
run on `ubuntu-24.04`. For the first release after moving repositories, use **Run workflow**
and check that the Windows job finishes with enough free disk for the roughly 10–15 GB build.

## Every release

Run the commands in Git Bash or PowerShell, inside your checkout.

### Version naming

Use `vX.Y.Z` tags where `X.Y` matches the M3 Code version `syy3code` is based on and `Z` starts at
`100` (`v1.1.100`, `v1.1.101`). Starting at `.100` tells your builds apart from upstream
`MiaAI-Lab/m3code` releases and avoids colliding with upstream release tags.

| Version suffix                                        | Result                                                                                                |
| ----------------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| none                                                  | Final release                                                                                         |
| `-rc.1`, `-test.1`, or any other `-`                  | Marked **Pre-release** on GitHub; use for test builds                                                 |
| `-nightly.YYYYMMDD.N`, `-preview.YYYYMMDD.N`, `-pr.*` | Rejected: `scripts/build-desktop-artifact.ts` reserves them for nightly and PR-preview build channels |

The examples below release `v1.1.100-rc.4`.

### 1. Check the milestone

Every rc has a [milestone](syy3code-issues.md#マイルストーン) named after its tag. Before tagging,
move its unfinished issues and unmerged pull requests to the next one (create that first if needed):

```bash
gh api "repos/syyisan/syy3-code/milestones" --jq '.[] | [.number, .title, .open_issues] | @tsv'
gh issue list -R syyisan/syy3-code --milestone v1.1.100-rc.4
gh api -X POST repos/syyisan/syy3-code/milestones -f title=v1.1.100-rc.5
gh issue edit <ISSUE_NUMBER> -R syyisan/syy3-code --milestone v1.1.100-rc.5
gh pr list -R syyisan/syy3-code --search "milestone:v1.1.100-rc.4"
gh pr edit <PR_NUMBER> -R syyisan/syy3-code --milestone v1.1.100-rc.5
```

### 2. Run CI

The public repository runs [CI](../../CONTRIBUTING.md#ci-cd) automatically for code changes.
Before tagging, run it by hand on `main` to verify the exact commit you are about to tag.

The Windows release workflow enforces this: it stops before building unless a manually started CI
run succeeded on the exact commit it releases (see
[No successful CI run](#no-successful-ci-run)).

```bash
gh workflow run ci.yml -R syyisan/syy3-code --ref main
gh run list -R syyisan/syy3-code --workflow ci.yml --branch main --event workflow_dispatch --json databaseId,headSha,status,conclusion
gh run watch <RUN_ID> -R syyisan/syy3-code --exit-status
```

The new run can take a few seconds to appear in the list. Its `headSha` is the commit it tests, and
its `conclusion` must end as `success`.

### 3. Tag

Tag exactly the `headSha` of the successful run, even if `main` has moved since, and push only
that tag (never `git push --tags`: your local clone also holds upstream tags).

```bash
git fetch --no-tags syy main
git tag v1.1.100-rc.4 <HEAD_SHA>
git push syy v1.1.100-rc.4
```

**Without local tagging:** open **Actions → Windows release → Run workflow** on GitHub, keep branch
`main`, enter `1.1.100-rc.4`, and click **Run workflow**. That builds the current `main`
commit and creates the tag when publishing the GitHub Release, so use it only while that commit is
still the `headSha` of the successful CI run. If it cannot create the tag, see
[Tag creation fails](#tag-creation-fails-403).

### 4. Verify the release

```bash
gh run watch -R syyisan/syy3-code
gh release view v1.1.100-rc.4 -R syyisan/syy3-code
```

- The GitHub Release lists the installer and its blockmap, and its **Pre-release** mark matches the
  version.
- For an rc, `nightly.yml` in the `update-feed` Release names the new version. For a final release,
  both `latest.yml` and `nightly.yml` name it, except where a manifest already points to a newer
  version. See [Verify the update feed](#verify-the-update-feed) for the signature check.
- For the first rc published to the `update-feed` Release, install that build once. With the next
  newer rc published, check that a Windows install on Nightly offers it and one on Stable does not.

### 5. Close the milestone

```bash
gh api -X PATCH repos/syyisan/syy3-code/milestones/<MILESTONE_NUMBER> -f state=closed
```

## Deprecating a release

Deprecate a final release or rc that has a serious problem. Installed Windows apps then:

- warn the people running it, in the sidebar and under **Settings → About → Version**, with your
  reason;
- never offer or install it as an update, including a download that has not been installed yet.

Publish a newer release to replace a deprecated one. Each manifest keeps its current version until
a newer release for that track is published, so Nightly waits for the next rc or final release
after an rc it points to is deprecated. Versions match exactly
and apps read the list before each update check. Windows builds through `v1.1.100-rc.5` only read
final-release deprecations. Builds with updates turned off or with a managed feed skip the list.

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
| `version`  | The final release, for example `1.1.101`                                              |
| `action`   | `deprecate`                                                                           |
| `severity` | `critical` for data corruption or loss, failure to start, or security; else `warning` |
| `reason`   | One line in Japanese, shown to users as written: what happens to them and what to do  |
| `fixed_in` | The newer release that fixes it, if there is one; otherwise leave it empty            |

Or from a shell:

```bash
gh workflow run deprecate-release.yml -R syyisan/syy3-code \
  -f version=1.1.101 -f action=deprecate -f severity=critical \
  -f reason="起動時にスレッドの履歴が消えることがあります。更新してください。"
```

If you ask people to install an older version by hand, say in `reason` that it may not read data
the newer version already changed.

### Publish the fix

Make a [release](#every-release) as usual. Then run `deprecate` for the same version again with
`fixed_in` set to the new release; it replaces the entry. A `critical` warning gets its **Update
now** button only once `fixed_in` is set and that version, or a newer one, can be installed.

### Take it back

Run the workflow with the same `version` and `action: undeprecate`. Apps remove the warning and
offer the version again at their next check: within the hour, after the machine wakes, or on
**Check for updates**.

### Check the result

- The run is green.
- The GitHub Release title and notes match the action.
- On a test PC running that version, **Check for updates** shows the warning (or removes it).

Re-running a release's **GitHub Release** job rewrites its title and notes. Run `deprecate` again
afterwards. Until the [R2 bridge](#bridging-installs-that-read-r2-temporary) is removed, installs
that still read R2 see a new list only after the bridge runs again.

## Bridging installs that read R2 (temporary)

Installs from before the move to GitHub Releases (`1.1.100-rc.11` and earlier) read
`https://syy3updates.syyisan.com/` on Cloudflare R2. The **Bridge R2 update feed** workflow
([bridge-r2-feed.yml](../../.github/workflows/bridge-r2-feed.yml)) copies the signed manifests
that announce one version, and the signed deprecation list, from the `update-feed` Release to R2.
The manifests keep naming the installer by its GitHub Release URL, so R2 receives only `.yml`,
`.json` and `.sig` files, and no signing key is involved. It is removed after the move.

1. Publish the first release from `syyisan/syy3-code` (for example `v1.2.0-rc.1`) and wait until its
   run is green, including **Update feed check**.
2. Run the bridge with that version:

   ```bash
   gh workflow run bridge-r2-feed.yml -R syyisan/syy3-code --ref main -f version=1.2.0-rc.1
   gh run watch -R syyisan/syy3-code --exit-status
   ```

   It refuses a version no manifest in `update-feed` announces. An rc updates `nightly.yml` only;
   a final release updates both manifests.

3. Check the copied files with [Verify the update feed](#verify-the-update-feed), using
   `base=https://syy3updates.syyisan.com`. The `path:` line names the GitHub Release URL.
4. On a PC running `1.1.100-rc.11`, **Check for updates** offers the version; download it and
   restart. The installer comes from GitHub.
5. Installs that start later still find this version on R2 and then switch to GitHub. Run the
   bridge again only to point R2 at a newer version or to carry a later deprecation there.

## Troubleshooting and reference

### No successful CI run

**Require a successful CI run** in the **Resolve version** job fails when no manually started CI run
succeeded on the released commit; nothing has been built or published. Run CI on the tag, wait for
`success`, then click **Re-run failed jobs** on the release run:

```bash
gh workflow run ci.yml -R syyisan/syy3-code --ref v1.1.100-rc.4
```

If CI fails because of the code, fix it on `main` and release a new version.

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
- **Data home:** `~/.syy3code` (`T3CODE_HOME` overrides).
- **First-launch import:** on the first packaged launch while `~/.syy3code/userdata` does not exist,
  syy3code atomically copies `~/.t3/userdata` (plus `plugins` and `workflows`) via a staging
  directory and leaves `~/.t3` unchanged. To start empty instead, create `~/.syy3code/userdata`
  before launching.
- **Updates:** packaged Windows builds check the [update feed](#update-feed-github-releases) 15
  seconds after launch, every hour, 15 seconds after the machine wakes, and on **Check for
  updates**. A failed automatic check keeps an offered update and retries once two minutes later.
  Stable gets newer final releases. Nightly gets newer final releases and rc builds. An rc starts
  on Nightly by default. Set the track under **Settings → About → Version**. If you switch from an
  rc to Stable, the app waits for a final release newer than the installed rc. Download an offered
  update from the sidebar and restart to install it. To receive rc updates from `v1.1.100-rc.5` or
  earlier, install the first Nightly-capable build by hand once.
  `T3CODE_DISABLE_AUTO_UPDATE` and a managed policy that turns updates off stop the checks. A
  managed policy's feed URL replaces the feed and is read without the signature check. Before each
  check of the signed feed, the app reads the [deprecation list](#deprecating-a-release).
- **Remote environments:** SSH remote environments are not supported because no remote server archive
  feed is published. WSL works out of the box because the Linux WSL server runtime is bundled inside
  the Windows installer.

### What the update feed holds

An rc publishes its `rc.yml` as `nightly.yml`. A final release publishes the same manifest as
`latest.yml` and `nightly.yml`. Other prereleases stay on GitHub Releases. The installer and its
`.blockmap` stay in the version's own Release. The feed job:

1. Points each manifest's installer (`path` and each file's `url`) at
   `https://github.com/<repository>/releases/download/v<version>/`, signs it (base64 Ed25519), and
   checks the signature, version, installer URL and sha512 with
   [syy3code-update-feed.ts](../../scripts/syy3code-update-feed.ts).
2. Creates the `update-feed` Release if it is missing.
3. Skips each manifest whose published version is already newer. The two checks are independent.
4. Uploads the signature before its manifest, each replacing the previous file. `--clobber` deletes
   a file before uploading its replacement, so a failed upload puts back what it had replaced
   ([update-feed.sh](../../.github/scripts/update-feed.sh)).

Then the **Update feed check** job reads the public files through their download URLs, as the apps
do, and compares the manifests and signatures with the uploaded ones. It also reads the first bytes
of the installer and blockmap the manifests name.

The `update-feed` Release also holds `deprecations.json` and `deprecations.json.sig`, which only
the [Deprecate release](#deprecating-a-release) workflow writes.

The installer is unsigned. The manifest's SHA-512 protects the download, and the app offers
an update only when the manifest signature verifies against an embedded key.

### Verify the update feed

In Git Bash, use `nightly.yml` for Nightly or `latest.yml` for Stable.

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
curl -fsSL -o installer.exe "$installer"
openssl dgst -sha512 -binary installer.exe | openssl base64 -A; echo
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
