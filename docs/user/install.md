# Install syy3code

syy3code runs coding agents on your computer and lets you control them from its
desktop, web, or mobile app. Set up the machine where the agents will work first.

## Requirements

You need an installed, authenticated provider before starting a thread. You can
launch syy3code and configure providers afterwards.

## Desktop app

syy3code is a personal fork for Windows (x64) and Linux. It is not published to
winget, Scoop, Homebrew, apt, the AUR, nixpkgs, or npm, and there is no install
script. Packages and commands with those names install a different product
(T3 Code or M3 Code).

On Windows, download the x64 installer (`.exe`) from
[GitHub Releases](https://github.com/syyisan/syy3-code/releases) and run it. The
build is unsigned, so Windows SmartScreen may warn on the first run: choose
**More info → Run anyway**. The app updates itself afterwards; see
[Updating syy3code](./updating.md).

On x64 Linux, download `syy3code-x86_64.AppImage` from the same page, make it
executable (`chmod +x syy3code-x86_64.AppImage`), and run it. It needs glibc 2.39 or
later, as in Ubuntu 24.04. For a server without a desktop, see [Linux without the desktop app](#linux-without-the-desktop-app).

To put the AppImage in your app launcher, move it to a folder where it will stay,
such as `~/Applications`, start it, and choose **Settings → About → App launcher →
Add**. **Remove** takes it off again. If you move or rename the AppImage later, start
it once from its new place and the launcher opens it there. If you delete the AppImage,
remove the entry first, or delete
`~/.local/share/applications/syy3code-launcher.desktop` afterwards.

If the app is already listed by an entry you made yourself or by a tool such as Gear
Lever, Settings shows that file instead of **Add**, so that the app is not listed twice.
Remove that entry first if you want to manage it from Settings. An entry made with an
earlier version of this guide is `~/.local/share/applications/syy3code.desktop`.

syy3code keeps its data in `~/.syy3code`, separate from T3 Code and M3 Code, so
it can be installed next to either. On first launch it copies settings and
compatible history from `~/.t3` if `~/.syy3code/userdata` does not exist. If this
version cannot use the copied database’s migration history, syy3code
copies settings and starts without the history and attachments. You can still
access the original data in T3 Code or M3 Code. Copied scheduled tasks keep their
gate scripts, which run only for tasks in Full access. A custom `T3CODE_HOME` disables automatic import. If the copy cannot be read, the app reports the error and
retries the import the next time you open it.

If a previous import prevents startup, syy3code can move aside a database whose
migration history shows it came from T3 Code or M3 Code without having been
migrated by syy3code. The startup notice gives the backup path in
`~/.syy3code/userdata`. Settings and attachments stay in place. If syy3code
cannot verify the database or another server is using it, it leaves the database
in place and reports the startup error.

If `T3CODE_HOME`, `--base-dir`, or a link leads to the folder where T3 Code or M3 Code keeps its
own data (`~/.t3` or `~/.m3`), syy3code refuses to start, because opening that database would stop
the other app from using it. T3 Code reads the same `T3CODE_HOME` variable, so one you set for T3
Code applies to syy3code too. Unset it for syy3code, or give syy3code a folder of its own. A `~/.t3`
that syy3code has already been running on keeps working.

This protects only `~/.t3` and `~/.m3`. If T3 Code or M3 Code keeps its data in another folder, never
point syy3code at that folder: while the other app is stopped, syy3code opens and changes its database.

### Behind a proxy

On macOS and Linux, syy3code reads `HTTP_PROXY`, `HTTPS_PROXY`, `ALL_PROXY`, and `NO_PROXY`, in upper
or lower case, from your shell's startup files and passes them to the agent CLIs it installs, signs
in, and runs. A variable already set where syy3code starts wins. When it takes a proxy from your
shell, it also adds this computer (`127.0.0.1`, `localhost`, `::1`) to `NO_PROXY`. Restart syy3code
after changing them.
The desktop app remembers the values in `~/.syy3code/userdata/shell-environment-cache.json`, which
only your account can read, including any password in a proxy address.

### On a Mac

There is no Mac release yet. If you have a test build for Apple silicon (M1 or later), this is how to
open it:

1. Open the `.dmg` and drag syy3code into **Applications**.
2. Open syy3code. The build is not signed by an identified developer, so macOS says it could not verify
   the app. Choose **Done**, not **Move to Trash**.
3. Open **System Settings → Privacy & Security**, scroll down to **Security**, and choose
   **Open Anyway** next to syy3code. Confirm with your password or Touch ID, then choose
   **Open Anyway** once more.

macOS asks this once for each version you install. Only allow a file you got from this repository. If
macOS says instead that the app is damaged, the download is incomplete: delete it and download it again.

These builds do not update themselves. To move to a newer one, quit syy3code and replace it in
**Applications**; your threads and settings stay. macOS may then ask again for permissions you had
already given, such as the microphone or screen recording. If a permission looks on but does not work,
remove syy3code from its list in **System Settings → Privacy & Security** and allow it again.

### The `syy3code` command

The desktop app includes the `syy3code` command-line tool. A new install sets it
up on first launch; after an update, or any time, choose **Install** next to
**syy3code command** in **Settings → About**. On Linux it adds a `syy3code` link
in `~/.local/bin` (or `~/bin`); on Windows it adds the app's command folder to
your `PATH`. Open a new terminal afterwards. If the folder is not on your
`PATH`, **Add to PATH** on the Welcome page or in **Settings → About** adds one
line to your shell's startup file. **Remove** takes it off, and the app does not
add it again. If you already have another `syy3code`, it stays as it is.

| Task                                  | Command                                                                       |
| ------------------------------------- | ----------------------------------------------------------------------------- |
| Start the server and open the web app | `syy3code`                                                                    |
| Start the server without a browser    | `syy3code serve`                                                              |
| Use it from your other devices        | `syy3code up` ([details](./remote-access.md))                                 |
| Keep it running in the background     | `syy3code service install` ([details](./background-service.md))               |
| Reclaim database space                | `syy3code doctor` ([details](./background-service.md#reclaim-database-space)) |

`syy3code service install` and `syy3code update` also download a server runtime,
which releases carry for x64 Linux only; see
[Running syy3code in the background](./background-service.md#before-you-install-the-service).

Run `syy3code help` or `syy3code --help` for the full reference. To start in a new
working directory, use an explicit path such as `syy3code ./my-project`. A bare
directory name is accepted only if it already exists.

If `syy3code` or `syy3code start` reports an already running server, run the
`syy3code pair` command it names and open the pairing URL to connect to that
server. Stop it before starting a replacement, or use a different `--base-dir`
for an independent server.

With the desktop app, the command comes with it: update the app to update it, and
uninstall the app to remove it.

### Linux without the desktop app

On an x64 Linux server, install the `syy3code` command from a release's standalone
runtime. Set `VERSION` to a release from
[GitHub Releases](https://github.com/syyisan/syy3-code/releases) (v1.2.0-rc.4 or
later), without the `v`:

```bash
VERSION=1.2.1
BASE=https://github.com/syyisan/syy3-code/releases/download/v$VERSION
ARCHIVE=t3-$VERSION-linux-x64.tar.gz
RUNTIME=$HOME/.syy3code/runtime/versions/$VERSION
curl -fLO "$BASE/$ARCHIVE" && curl -fLO "$BASE/SHA256SUMS" &&
  sha256sum --check --ignore-missing SHA256SUMS &&
  mkdir -p "$RUNTIME" &&
  tar -xzf "$ARCHIVE" -C "$RUNTIME" --strip-components=1 &&
  echo "$VERSION" > "$RUNTIME/.install-complete" &&
  "$RUNTIME/t3" install
```

This adds `~/.local/bin/syy3code` and says how to put that folder on your `PATH` if
it is not there. Then [run it in the background](./background-service.md). Update it
with `syy3code update` and remove it with `syy3code uninstall`, which keeps your data. Adding
`--all` [deletes the data too](#remove-syy3code-and-all-its-data).

### Windows Subsystem for Linux

Choose a WSL distro in **Settings → Sharing & access** to run agents and projects
there. Install the provider CLIs inside that distro. syy3code installs its own
server runtime there automatically; the first launch after an app update can
take longer. With **WSL only** on, the `syy3code` command installs inside that
distro, where it uses the same server and data as the app.

### Open a project from a terminal

With the desktop app already running on the same machine:

```bash
syy3code app
```

This opens a new thread for the current directory, adding the project if needed.
Pass a path, such as `syy3code app ../my-project`, to open another directory. It requires
the desktop app, so a standalone server or an SSH session is not enough. If the
command cannot reach the app, start or update the desktop app and try again.

### Drop a folder on the sidebar

Drag one or more folders from Finder, Explorer, or your file manager onto the
sidebar. Each one opens as a project on this computer, the same as `syy3code app`.
Files dropped on a thread still attach to that thread. Browsers do not share
folder paths, so in the web app use **Add project** instead.

## Mobile app

syy3code has no mobile app of its own, and this repository does not include the mobile app's
source. Install the official T3 Code mobile app from the
[App Store](https://apps.apple.com/us/app/t3-code-remote-claude-more/id6787819824) or
[Google Play](https://play.google.com/store/apps/details?id=com.t3tools.t3code);
it pairs with a syy3code server because syy3code keeps the `t3code://` pairing link and stays
compatible with the official app's pairing, sign-in, and protocol.
Push notifications and Live Activities are not available.
The phone connects to a server on another machine. Follow
[remote access](./remote-access.md) to pair it with a pairing URL.

The store apps work with both stable and Nightly servers. Test builds are optional:

- **iPhone and iPad:** TestFlight is invite-only.
- **Android:** download an APK from the T3 Code
  [Android beta releases](https://github.com/pingdotgg/t3code/releases?q=android-beta-).

If the app crashes during launch, open Settings → Diagnostics on the next launch
that succeeds. It lists startup crashes from the last 7 days with the error and
component stack that store crash reports leave out. Copy the report and paste it
into a GitHub issue. Error messages can quote values from the app, so read it over
before sharing.

## Providers

Open **Settings → Providers** in the web or desktop app, select the environment,
and enable the provider you want. Installation, login, and configuration belong
to that environment's machine, even when you connect from a phone or another
computer.

| Provider            | Install and authenticate                                                                                                                                                                                                                          |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Local model         | Point Pi, OpenCode, Claude, or Codex at your inference server, then mark the instance as local. See [Local models](./local-models.md).                                                                                                            |
| Codex               | **Set up** on the [Welcome page](./welcome-page.md#agents) installs [Codex CLI](https://developers.openai.com/codex/cli) and signs in, or run `codex login`. You can also [connect a ChatGPT account](./providers-codex.md#connect-with-chatgpt). |
| Claude              | **Set up** on the [Welcome page](./welcome-page.md#agents) installs [Claude Code](https://claude.com/product/claude-code) and signs in, or run `claude auth login`.                                                                               |
| Cursor              | Install [Cursor CLI](https://cursor.com/cli), then run `agent login`.                                                                                                                                                                             |
| Grok Build          | Install [Grok Build CLI](https://x.ai/cli), then run `grok login`.                                                                                                                                                                                |
| Kiro                | Install [Kiro CLI](https://kiro.dev/docs/cli/), then run `kiro-cli login`.                                                                                                                                                                        |
| OpenCode            | Install [OpenCode](https://opencode.ai), then run `opencode auth login`.                                                                                                                                                                          |
| Antigravity         | **Set up** on the [Welcome page](./welcome-page.md#agents) installs Google's CLI (or the managed runtime) and signs in with Google.                                                                                                               |
| Pi                  | Install [Pi](./providers-pi.md#set-up-pi) with Node.js 22.19 or newer, then run `pi` and `/login`.                                                                                                                                                |
| Muse Code           | Install [Muse Code](https://dev.meta.ai/docs/muse-code) on the server, run `muse login`, then enable it in Settings → Providers.                                                                                                                  |
| fx                  | Install [fx](https://fx.sh) with `curl -fsSL https://fx.sh/setup.sh \| bash`, then run `fx login`.                                                                                                                                                |
| ACP Registry agents | Add GitHub Copilot and other [ACP agents](./providers-acp.md#add-an-agent) from **Settings → Providers → Add provider → Show more**.                                                                                                              |

Provider CLIs must be on the server's `PATH`. If syy3code cannot find one, set its
**Binary path** in provider settings, especially when using a version manager.
Cursor's executable is `cursor-agent`, although its login command is
`agent login`. Codex connected through ChatGPT and Antigravity can use their
managed runtimes without a `PATH` entry.

syy3code warns when a provider version has known compatibility problems with your
release. Check **Settings → Providers** on that environment for the recommended
version or range. When its package manager supports installing a specific version,
you can install the recommendation there. Otherwise use the provider's installer
on the environment's machine. An unlisted version is unverified.

When a provider CLI is behind its latest release, its provider card shows the
available version. **Update now** runs the installer that owns the CLI
(Homebrew, mise, or a global npm, pnpm, Yarn, Bun, Volta, or Vite+ install), or
the CLI's own update command when syy3code cannot tell. Claude, Codex, and
OpenCode installs syy3code cannot identify stay manual: update them through the
installer you used. syy3code runs `mise upgrade`
only for a tool your mise config requests as `latest` when the provider's binary
path is a mise shim or under the tool's `installs/<tool>/latest` link; update a
pinned version, or a path into one version's directory, through mise yourself.
Update a CLI installed with Nix through Nix.
Cursor and Antigravity update with syy3code. Homebrew and Chocolatey installs
compare against the version their package manager offers, which can trail the
npm release; update Claude installed with Chocolatey through Chocolatey.

If an update was cut off and the CLI no longer starts, its provider card offers
**Reinstall** when a package manager such as npm can put it back.

The managed runtimes for Antigravity and for Codex connected through ChatGPT
first install the release syy3code tested. When syy3code finds a newer compatible
release, their setup in **Settings → Providers** offers an update.

Add another provider instance for a separate account or configuration. Each
instance can have its own environment variables, such as API keys or a custom
base URL. Mark secret values as sensitive; after saving, syy3code does not display
their original values.

For provider-specific setup and accounts, see [Local models](./local-models.md), [Codex](./providers-codex.md),
[Claude](./providers-claude.md), [OpenCode](./providers-opencode.md),
[Antigravity](./providers-antigravity.md), [Kiro](./providers-kiro.md),
[Pi](./providers-pi.md), [Muse Code](./providers-muse.md), [fx](./providers-fx.md), and
[NoName](./providers-noname.md), and [ACP Registry agents](./providers-acp.md).

### Provider check timeouts

If a provider works in its CLI but syy3code reports a timeout while checking it,
allow more time in the T3 server's environment. For example, give Codex and
Claude readiness checks 60 seconds:

```bash
T3CODE_CODEX_PROBE_TIMEOUT_MS=60000 T3CODE_CLAUDE_PROBE_TIMEOUT_MS=60000 syy3code serve
```

For a remote environment, set these on the machine running the T3 server.
Keep them in your launcher or service configuration to retain them across
updates, then restart the server. For systemd, add
`Environment=T3CODE_CODEX_PROBE_TIMEOUT_MS=60000` under `[Service]` in a service
override, reload systemd, and restart the service. Provider instances can also
set their own overrides in Settings → Providers.

Each variable extends that provider's readiness-probe deadlines; a phase whose
default is already longer keeps its default. Providers with several phases can
take longer than one deadline in total. Values must be whole milliseconds no
greater than 2147483647; unset or invalid values keep the defaults.

| Provider            | Environment variable                   |
| ------------------- | -------------------------------------- |
| Codex               | `T3CODE_CODEX_PROBE_TIMEOUT_MS`        |
| Claude              | `T3CODE_CLAUDE_PROBE_TIMEOUT_MS`       |
| Cursor              | `T3CODE_CURSOR_PROBE_TIMEOUT_MS`       |
| Antigravity         | `T3CODE_ANTIGRAVITY_PROBE_TIMEOUT_MS`  |
| Grok                | `T3CODE_GROK_PROBE_TIMEOUT_MS`         |
| Kiro                | `T3CODE_KIRO_PROBE_TIMEOUT_MS`         |
| fx                  | `T3CODE_FX_PROBE_TIMEOUT_MS`           |
| Pi                  | `T3CODE_PI_PROBE_TIMEOUT_MS`           |
| Muse Code           | `T3CODE_MUSE_PROBE_TIMEOUT_MS`         |
| OpenCode            | `T3CODE_OPENCODE_PROBE_TIMEOUT_MS`     |
| ACP Registry agents | `T3CODE_ACP_REGISTRY_PROBE_TIMEOUT_MS` |

Longer deadlines also take longer to report a stalled check. These overrides
cover readiness and discovery, including OpenCode server startup. Usage and
config enrichment retain their own shorter limits. Turn execution, package
installation, update checks, and shutdown limits keep their existing behavior.

## Remove syy3code and all its data

**Settings → About → Uninstall syy3code** in the desktop app, and
`syy3code uninstall --all` in a terminal, delete the app and the whole
`~/.syy3code` folder. There is no way to undo this. Besides threads, settings,
workflows, and database backups, that folder holds work of yours:

- `~/.syy3code/projects`: projects you created by typing a name. Without a remote, this
  is the only copy.
- `~/.syy3code/scratch`: the files of threads without a project.
- `~/.syy3code/worktrees`: worktrees, with every change you have not committed.
  Commits on a worktree's branch stay in the project's own repository, unless that
  project is in one of the folders above.

On Linux, both also remove syy3code from the app launcher. An entry that opens another AppImage,
or that you edited, stays.

Both ways show what they will delete before you confirm. First:

1. Commit your work in worktrees, and push the projects you created in syy3code.
2. Copy anything without a remote out of `~/.syy3code`, such as `projects`, `scratch`,
   and `workflows`.
3. To keep your threads and settings, quit syy3code and stop its background service, then
   copy `~/.syy3code/userdata`.

Project folders you added from elsewhere, and worktrees in a location you chose in
**Settings → Worktrees**, are not deleted. To remove only the program and keep all of
this, run `syy3code uninstall` without `--all`.

## Next steps

- [Working with threads](./thread-sidebar.md): start tasks and organize parallel work.
- [Permission modes](./permission-modes.md): choose when agents ask before acting.
- [Remote access](./remote-access.md): connect from another device.
- [Running in the background](./background-service.md): keep a host available.
- [Updating syy3code](./updating.md): update the app and connected servers.
- [Managed policy](./managed-policy.md): configure syy3code for everyone on a machine.
