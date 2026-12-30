# Updating syy3code

The app you use and the server running your agents can be on different machines.
When a server is behind your web or desktop app, the update button at the bottom
of the sidebar and **Settings → Environments** offer to update it.

## Update everything at once

On a machine that is always on (up about 22 hours a day for two of the last three days), the desktop app and the syy3code background service download updates for their current track in advance. On other machines, such as laptops and new installs, updates download when you choose to update. So does a desktop app with **Local environment** off, because the local environment measures how long the machine stays on. Preparing an update leaves the app and server running. Choose when to install it, since restarting can interrupt work. Nightly builds can download several times a day. The desktop app also waits for you when Windows or NetworkManager marks the connection as metered.

The update button at the bottom of the sidebar updates every connected machine
in one step. On each machine it updates outdated providers, then the server if it
is behind, without waiting for the other machines. The desktop app you are using
comes last. Servers move to the
version your desktop app is installing, or to your web app's version. A
background service stays on its current release channel. A remote desktop app
installs the latest release from its own channel. Hover the button to see what
it will update.

The button shows only when there is something to update, or after a failed check
so that you can retry. To check by hand, use **Settings → About**.

While it runs, the button widens to show progress. It names a machine that is
taking longer than usual, and offers **Retry** for a server that failed. Click
it to see every machine. The desktop app restarts once each server has started
its own restart, after a short countdown. Choose **Later** to keep working and
restart from the update button when you are ready. A server still restarting
finishes on its own, and the button keeps showing it after the desktop app
restarts.

Each server checks that it can install the release before it restarts. If the
release is not available to a server yet, its update fails, the server keeps
running, and you can retry. The confirmation lists each machine it skips and
why, such as a machine that is offline or needs a manual update. Use
**Settings → Environments** for those.

If a desktop app restarts on its old version, syy3code tells you the update did
not apply. It does not install that version again on its own, even when another
device asks. Use the update button on that machine to retry.

The confirmation counts the running threads that the restarts will interrupt,
and how many can resume afterwards. See **Continue threads after restarts**
below.

## Switch between Stable and Nightly

In the Windows app and the Linux AppImage, **Settings → About → Update track** saves the
track for this app only. Connected machines keep their tracks.
Stable receives final releases. Nightly also receives release candidates (rc).
Release candidate builds use Nightly by default.

When your organization's [managed policy](./managed-policy.md#updates) sets its own update
feed, changing **Update track** also moves connected machines. syy3code shows each
connected machine it will move and each one it skips, then moves them in one
step. Remote servers install the latest release on the new track. Remote desktop
apps reinstall on the new track. This app reinstalls last. Your threads,
settings, and data stay.

A background service cannot move to an older release remotely. When Stable is
older than its Nightly, run `syy3code update --channel stable --allow-downgrade` on
that machine.

A switch is blocked for a machine when syy3code cannot confirm that the target
release supports its database. Releases do not publish that compatibility
information (the migration number) yet, so for now machines cannot be switched
between Stable and Nightly this way, and waiting for a newer release does not
change that. The dialog says why. A Mac running the desktop app must switch on
that Mac.

Each machine keeps the new track even if its switch did not finish, but it
moves to that track only through a switch. **Update track** shows how many
machines still run the other track. **Review** opens the same dialog with fresh
checks.

## Before you update

Server updates restart the connection and can interrupt active agents and
terminal commands. Saved threads, settings, and project files remain.

**Settings → Maintenance → Continue threads after restarts** is on by default.
It resumes supported active threads after an update, crash, or machine
restart. Changes are saved to connected environments that support this setting;
update older servers first. If a supported environment was offline or has a
different value, use **Apply to all** in Settings after it connects.
syy3code must start again on that machine;
the setting does not enable automatic startup. Terminal commands may still be
interrupted, and threads without saved provider resume state need a new message.
A thread that finished its turn to wait on a subagent, a background task, a Claude
monitor or `sleep` timer, or a command or other monitor the agent said it was waiting on is woken and told that this work
stopped. Other background shells and monitors, such as a dev server and its
watchdog, do not wake it; the thread learns about them with your next message.
A thread is not resumed while it waits for your approval, answer, or secret, or
while it is archived, snoozed, or settled. After three consecutive crash recoveries
of an unfinished turn, the thread waits for your next message, even when crashes
are more than five minutes apart. A completed turn or a planned shutdown resets
that limit.

Updates from the previous orchestration system preserve conversation transcripts but cannot carry
every kind of runtime history forward. Read [Threads from older syy3code versions](./thread-migration.md)
before continuing an important older thread.

## When versions don't match

A client and server must speak the same orchestration protocol. If they do not, the connection is
refused rather than running half-upgraded:

- An app newer than the server is blocked before connecting, with a notice telling you to update
  syy3code on the machine named in the notice.
- A server newer than your app refuses the connection with an update message.

Update the side the notice names, then reconnect.

## Update a connected server

The offered action depends on how the server runs:

| Action                     | What to do                                                                                                                                                                                      |
| -------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Update server**          | Keep the client open while it installs and reconnects. Supported background services update remotely. For a desktop-hosted server, this also closes and relaunches the desktop app on the host. |
| **Update the desktop app** | Update the desktop app on the machine running the server, then reopen it if needed.                                                                                                             |
| **Copy update command**    | Run the command on the named host to update the installed `syy3code` command, then restart the server with your usual options.                                                                  |
| **Copy relaunch command**  | Stop the command-line server on its host and relaunch with the copied command, keeping your usual subcommand and options. This does not update an installed `syy3code` command.                 |

On the host, run the following. `syy3code update` downloads the server runtime for that
version, which releases carry for x64 Linux only
([details](./background-service.md#before-you-install-the-service)). Where the host
runs the desktop app, update the app instead.

```sh
syy3code update <client-version>
```

Replace `<client-version>` with the version shown in the notice. The command
asks before restarting the background service; if you decline, run
`syy3code service restart` when you are ready. For a server you started by hand,
stop it and start it again afterwards with your usual options such as `--host`
or `--tailscale-serve`.

If you decline the restart for a background service installed by an older
release, the service can stay down after a crash or reboot until you run
`syy3code service restart`.

## If an update fails

Keep the client open until it reconnects or reports a failure. A failed service
update can roll back to the previous version. If the update still fails:

1. Retry the offered action once.
2. Check that you updated the server's machine, not only the device you are using.
3. For a command-line server, stop it and relaunch the exact version shown in the notice.

While a background service updates, commands that change its saved data, such as
`syy3code project add` or `syy3code auth pairing create`, stop with a message
instead, because a rollback would undo the change. A server started by hand on the
same home, such as `syy3code serve`, does not start either. Wait for the update to
finish, then run them again. Commands that only list data keep working. If the
service is stopped, `syy3code service restart` lets the update finish; if the
service was removed, it prints the command that finishes the update instead.

`syy3code update` waits up to two minutes when an update to the same version is already
running, then reports the result. If that update has stopped, the message says what to run.

Only one server can use a syy3code home directory at a time. If startup reports that
another server owns it, stop that server before retrying, or use a separate home
directory and pair with the running server.

### The update is refused and names a command to run

A background service last started by an older version may roll an update back when
its database upgrade takes long. After an earlier timeout, or with a large
database, the server refuses the update from the app and keeps running. Update on
the host once instead, in a terminal outside syy3code, since stopping the service
closes syy3code's terminals. This way has no time limit but makes no backup, and
the server is down until the upgrade ends. On Linux:

1. Stop the service: `systemctl --user stop syy3code`.
2. Copy the database file that the message names, with any `-wal` and `-shm` files
   beside it. For the default syy3code home:
   `mkdir -m 700 ~/syy3code-backup && cp ~/.syy3code/userdata/statev2.sqlite* ~/syy3code-backup/`.
   If the backup folder already exists, use a new name. Check that the files were
   copied before continuing.
3. Run the command from the message
   (`syy3code update <version> --yes --base-dir <syy3code home>`). It returns right away and
   the service finishes the upgrade; follow "Upgrading database (N of M)" in
   `userdata/logs/boot-service.log` in that home. If the upgrade is interrupted,
   finished steps are kept and only the interrupted one starts over.

Later updates can run from the app again, however long the database upgrade takes.

### Update refused: old service launcher

An update from the app replaces the server, but the launcher that starts it keeps
running until the service restarts. Launchers from before v1.2.0-rc.4 can damage the
database when an update rolls back. The server therefore refuses the update when the
launcher is that old, or when it cannot tell which launcher is running. Nothing is
stopped or changed.

If the message says the launcher could not be verified, try the update again once.
The check can time out temporarily.

If the message names a `syy3code service restart` command, run it on the server's
machine, wait for the server to reconnect, and update from the app again. The service
already points to a safe launcher, so you do not need the steps below.

Otherwise, update on the server's machine once. This way makes no backup, so copy the
database yourself. Replace `~/.syy3code` with your syy3code home if you changed it.

1. In every desktop app, disconnect the SSH environments that use this home, and keep
   them disconnected until the end. Otherwise one can reconnect and start a second
   server.
2. In a terminal outside syy3code, stop the service but leave it installed. If you
   started `__service-launcher` by hand, press Ctrl+C there instead.
   - Linux: `systemctl --user stop syy3code`
   - macOS: `launchctl bootout gui/$(id -u)/com.syyisan.syy3code.service`
   - Windows: in Task Scheduler, disable the `syy3code-<domain>-<user name>` task, then
     end it.
3. Wait until the server has exited.
   - Linux: `systemctl --user status syy3code` shows the service as inactive.
   - macOS: `bootout` can return before the processes exit. Run the following and
     wait until it lists neither the launcher nor the server for this home.

     ```sh
     /bin/ps -axww -o pid=,command= | grep -E '/runtime/(launcher|versions/[^/]+)/t3 (__service-launcher([[:space:]]|$)|serve$)'
     ```

   - Windows: in PowerShell, run the following and wait until it lists neither the
     launcher nor the server for this home.

     ```powershell
     Get-CimInstance Win32_Process -Filter "Name = 't3.exe'" |
       Where-Object { $_.CommandLine -match '\s"?(__service-launcher"?(\s|$)|serve"?$)' } |
       Select-Object ProcessId, ExecutablePath, CommandLine
     ```

4. Copy the database with its `-wal` and `-shm` files to a new folder. On Linux and
   macOS:
   `mkdir -m 700 ~/syy3code-backup && cp ~/.syy3code/userdata/statev2.sqlite* ~/syy3code-backup/`.
   In PowerShell:

   ```powershell
   New-Item -ItemType Directory "$HOME\syy3code-backup" -ErrorAction Stop
   Copy-Item "$HOME\.syy3code\userdata\statev2.sqlite*" "$HOME\syy3code-backup\"
   ```

   If the backup folder already exists, use a new name. Check that the files were
   copied before continuing.

5. Run the command from the message
   (`syy3code update <version> --yes --base-dir <syy3code home>`). Releases carry the
   server runtime for x64 Linux only; elsewhere the command needs
   [your own download source](./background-service.md#before-you-install-the-service).
6. Check `syy3code service status --base-dir <syy3code home>`. If the service is stopped,
   disabled, or missing, run `syy3code service install --base-dir <syy3code home>`. Then
   reconnect the SSH environments.

A server that runs inside the desktop app has no such launcher and is not refused this
way.

### macOS app does not reopen after an Alpha update

Updating an older **syy3code (Alpha)** installation can replace it with
**syy3code (Beta)** without reopening the app. Open **syy3code (Beta)** from
Applications, or run:

```sh
open "/Applications/syy3code (Beta).app"
```

If an old Dock shortcut no longer opens the app, remove it and add the Beta app
from Applications again.

## If the desktop app does not start

If the desktop app's server keeps failing at startup, syy3code shows a "syy3code
could not start" window instead of the app. If a newer version is available,
choose **Update to** that version to install it. Use **Copy details** to include
the error in a bug report. Installing an older version may not help: it cannot
open a database that a newer version has already upgraded.

## Registries and proxies

Each server checks providers installed with npm through its own npm, so the
checks use npm's configured registry, authentication, and proxy settings.
Providers installed with Homebrew or pnpm check through those tools. Configure
npm on the server's machine.

The update-track dialog reads syy3code releases from the update feed on GitHub,
not from npm.

## Update providers

**Settings → Providers** shows provider updates for the selected environment.
**Update all** updates every outdated provider on every connected environment
at once. Hover it to see which providers it will update. A provider is left out
when any of its enabled, outdated instances offers only a manual update command,
or when its instances use different update commands, such as two instances that
run different CLI installs. Update those by hand, or point every instance of the
provider at the same CLI.

After a successful provider CLI update, syy3code refreshes model discovery for
every enabled instance of that provider using its own configuration. Connected
clients receive the refreshed catalogs automatically. syy3code's own model
catalog comes with each release and is not downloaded separately. If a new model
is missing after you update the CLI, update syy3code.

Provider updates do not interrupt running chats. Before the update command runs,
syy3code closes the provider's idle sessions, and their next message reopens
them on the updated CLI. A session that is still working keeps using the previous
CLI until it ends. On Windows it can also stop the update from replacing the CLI;
update again once it finishes. If discovery fails, check the provider status and
refresh it again.

To install compatible updates without asking, turn on **Automatically update
provider CLIs** in **Settings → Providers → Advanced**. It is off by default, set
for each environment, and needs provider update checks. syy3code waits until a
release has been the latest for a day, and installs it only while no agent is
working or waiting for you in any syy3code server on that machine that also has
this version. An idle session left open on another server does not hold the
update back; on Windows it can stop the update from replacing the CLI. A failed
update is retried once, a day later. If you connect OpenCode through its own
local server, restart that server yourself to use the new version.

Leave this setting off if you installed a CLI at a version you chose. An
automatic update moves CLIs installed with npm, bun, pnpm, or Volta to the latest
release, even when you picked an older one.

## Mobile updates

To update an environment from your phone, open **Settings → Environments** and
select it. **Check for updates** finds the latest release on that environment's
current release channel. Keep the app open while the environment updates and
reconnects. Hosts that cannot update remotely show instructions for updating on
the machine instead.

The same page lets you refresh provider status and update supported providers.
These controls require a connected environment and permission to operate it.
Provider update checks and restart continuation preferences are in
**Settings → Maintenance**. If provider update checks are disabled, enable them
there before refreshing to find newer versions.

Install App Store or Google Play releases as usual. The mobile app can also
download updates in the background and apply them when you next leave the app.
It saves drafts and queued messages before restarting. If you keep the app open
for a long time, it may ask to install immediately; choosing **Later** leaves the
update queued for the next suitable moment.
