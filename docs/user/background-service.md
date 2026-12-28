# Running syy3code in the background

On Linux, macOS, and Windows, syy3code can run as a service for your user so you
do not need to keep a terminal open.

## Before you install the service

`syy3code service install` and `syy3code update` download a standalone server
runtime for the version you run from its GitHub Release, and check it against the
release's `SHA256SUMS` file. Releases from v1.2.0-rc.4 carry it for x64 Linux only
(`t3-<version>-linux-x64.tar.gz`), so on Windows, macOS, and arm64 Linux both
commands fail at the download step. To use your own download source, lay the files
out like GitHub release downloads (under `v<version>/`) and set
`T3CODE_RELEASE_BASE_URL` to the folder that holds them. Updating a service from
another device (**Update server**) uses the same download.

The desktop app does not need any of this: to keep it current, update the app
([Updating syy3code](./updating.md)). With the `syy3code` command that comes with
the app, `syy3code update` moves only the background service; the command itself
changes when you update the app.

## Manage the service

Install the `syy3code` command first ([with the desktop app](./install.md#the-syy3code-command),
or [on a Linux server without it](./install.md#linux-without-the-desktop-app)), then
run these commands on the machine that will host syy3code:

| Task                                  | Command                      |
| ------------------------------------- | ---------------------------- |
| Set up access from your other devices | `syy3code up`                |
| See how your other devices reach it   | `syy3code status`            |
| Install and start                     | `syy3code service install`   |
| Inspect status and log location       | `syy3code service status`    |
| Move to a newer release               | `syy3code update`            |
| Restart                               | `syy3code service restart`   |
| Stop and remove from startup          | `syy3code service uninstall` |

The service never writes a pairing code to its log. To connect a device, run
`syy3code pair` on the host.

Uninstalling the service leaves your projects, threads, and settings intact.
Running `syy3code service install` again repairs a service that `syy3code service status`
reports as broken.

`syy3code update` downloads the newest release on your channel and switches `syy3code`
and the service to it. Restarting interrupts running agent turns, terminals,
and remote clients, so it asks first; answer no and the service keeps running
the old version until you run `syy3code service restart`. Pass `--yes` from a
script. A server you started by hand is left running; stop and start it again
to pick up the new version. Wait for any remote update already in progress
before updating; to match a remote client's version, follow
[Updating syy3code](./updating.md).

Pass an exact version (`syy3code update 0.0.42`) to pin one, `--channel nightly` to
switch trains, or `--allow-downgrade` to move backwards. `preview` is a
maintainers' test train: its builds can be broken and are never offered as
updates, so the installer and `syy3code update` ask for confirmation before
installing one.

`syy3code uninstall` removes the background service, the `syy3code` launcher, and the
downloaded versions after showing you the list and asking once. Your projects,
threads, and settings under `~/.syy3code/userdata` are kept, along with `service.env`
under syy3code home. Pass `--yes` from a script. `syy3code uninstall --all` deletes
those too; read [Remove syy3code and all its data](./install.md#remove-syy3code-and-all-its-data)
first.

## Use the desktop app on the same computer

Only one server can use a syy3code home at a time. If the service is already
running when you open the desktop app, choose **Turn off and open**. This turns off
**Settings → Environments → Local environment** and leaves the service running.

If your projects don't appear, run `syy3code pair` and add the link in
**Settings → Environments**. To go back to the app's own server, run
`syy3code service uninstall`, then turn **Local environment** back on.

## Local network access

A new service answers only on this machine. Other devices reach it once you choose the local network in `syy3code up` (or run
`syy3code up --lan`, which sets `T3CODE_LAN=true` in `service.env`). It then listens on
your local network and Tailscale addresses, so the desktop and mobile apps on
the same network connect directly. It still does
not answer on public addresses. Anyone on the same network can reach the port,
so a pairing code is all that keeps them out.

A service installed before `T3CODE_LAN` existed keeps listening on the local
network. `syy3code status` says so, and `syy3code up --no-lan` turns it off. Any
`T3CODE_HOST` value replaces this setting.

## Configure the service environment

Put custom environment variables in `service.env` under the service's syy3code home
directory, normally `~/.syy3code/service.env` (`$T3CODE_HOME/service.env` when you set
`T3CODE_HOME` before running `syy3code service install`). This file survives service installation
and updates. For example:

```dotenv
T3CODE_PORT=3773
T3CODE_HOST=127.0.0.1
```

Without `T3CODE_PORT`, the service uses port 3773. If another program has it, the
service picks a free port and keeps using that one while 3773 is taken.

Use `KEY=VALUE` entries, quoting values that contain spaces or `#`. Values are
literal: shell commands and variable expansion are not evaluated. Entries
override the inherited service environment, except for `PATH`, `T3CODE_HOME`,
`T3_BOOT_SERVICE_UNIT`, and `T3_SERVICE_LAUNCHER_CONTEXT` (including case variants).

Run `syy3code service restart` after changing the file. Changes apply when the service
starts again; switching the server version alone keeps the current values.
For a service installed before env-file support, run `syy3code service install` once
with an up-to-date CLI.
A missing file is ignored; other read failures stop service startup.
If the file contains credentials, restrict access to that file with `chmod 600`
(for the default syy3code home, `chmod 600 ~/.syy3code/service.env`).

## Platform support

Linux needs systemd user services. Setup enables lingering so syy3code starts at
boot and keeps running after logout. If this needs administrator permission,
setup prints a recovery command before changing the service.

macOS starts the service when you log in and stops it when you log out. Keep the
Mac logged in and awake for unattended remote access. Installing over SSH while
nobody is logged in at the Mac's screen can fail at the final start step; the
service is still installed and will start at the next login.

Windows starts the service when you log in and stops it when you sign out. It
runs without a window as the `syy3code-<domain>-<user name>` task in Task Scheduler, and Task
Scheduler starts it again within a minute if it exits. Lock the screen instead
of signing out, and keep the PC awake, for unattended remote access. Installing
over SSH while nobody is signed in at the PC can fail at the final start step;
the service is still installed and will start at the next sign-in.
A service installed from an administrator terminal, or over SSH as an administrator, may refuse
changes from a normal desktop session. Update, restart, or uninstall it the way you installed it.

`syy3code up` installs the service, but the two are managed separately. Stopping local
network access does not stop or uninstall the service.

## Keep the server responsive when agents use all memory

On Linux, agents already run with lower priority than the server. When they
fill the machine's memory, though, the kernel may still slow down or stop the
server, because only an administrator can reserve memory for it. Run, as your
normal user:

```sh
syy3code service protect
```

It shows the system settings it will change, asks before applying them, and
then asks for your sudo password. If the machine runs Tailscale or SSH, it
also offers to protect them, so you can still reach the machine. Memory
protection takes effect at once. The server's protection from the kernel's
out-of-memory killer takes effect after `syy3code service restart`. `syy3code service status` reports whether
the protection is in place, and `syy3code service protect --undo` removes it.

When the host is in trouble, the sidebar (or a pill at the bottom of the thread
list on mobile) says so: **Low on memory** (this can happen before
memory runs out), **Almost out of disk space** (where syy3code keeps its data and
worktrees), **Machine overloaded** (work waiting for a CPU), or **Disk I/O waits**
(some tasks are waiting for disk reads or writes).
A machine that is merely busy shows nothing. With several machines in trouble,
one notice covers them all. On Linux the warning names the agents using the most
memory or CPU, and you can force stop one there to free the machine for the
rest. If the machine is linked to another one and the thread is idle, **Move**
lets you pick a machine to continue it on. Nothing moves until you confirm. Their threads also show a warning icon in the thread list.

You can hide the notice until the problem clears, for an hour, or until tomorrow
(on mobile, swipe the pill away to hide it until the problem clears). Hiding
lasts only on that device, and a different problem always shows. A notice hidden
until the problem clears also shows again if the problem comes back later, or if
no device was connected to that machine for a while. The thread warning icons
stay. A machine running an older syy3code
can't tell when a problem clears, so there only the timed choices are
offered and a swipe hides the pill for an hour.

## Troubleshooting

Start with `syy3code service status` on the host. It prints the log path and, on Linux,
checks whether the installed service is running, enabled, and allowed to survive
logout.

If it stops when your SSH session closes, check for `linger-disabled`. An
administrator can enable lingering with:

```sh
sudo loginctl enable-linger "$(id -un)"
```

Over SSH, allow sudo to prompt:

```sh
ssh -t your-server 'sudo loginctl enable-linger "$(id -un)"'
```

Then retry service setup as your normal user. Run only the `loginctl` command
with sudo; running syy3code as root creates a separate installation and Connect
identity. Without administrator access, run `syy3code serve` in a terminal and keep
that session open.

| Status problem                          | Next step                                                                                                                      |
| --------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| `linger-unavailable`                    | Run `loginctl show-user "$(id -un)" --property=Linger` and check that systemd-logind is available.                             |
| `user-manager-unavailable`              | Run `systemctl --user status` in a login session for the service user; check your distribution's systemd user-session support. |
| `service-disabled` or `service-stopped` | Read the log and, on Linux, `systemctl --user status syy3code.service`, then use the repair command printed by syy3code.       |
| `restart-pending`                       | A newer version is installed but the service still runs the previous one. Run `syy3code service restart`.                      |

On macOS, check **System Settings → General → Login Items** if the service no
longer starts at login. If agent work cannot access Desktop, Documents, or
Downloads, it may need Full Disk Access for the `syy3code` executable listed in
`ProgramArguments` in
`~/Library/LaunchAgents/com.syyisan.syy3code.service.plist`.

## Reclaim database space

syy3code removes internal history older than a day on its own while it runs;
your conversations are kept. Databases created before this shrank automatically
still hold the freed space on disk until a one-time offline repair returns it
and turns on automatic shrinking. Settings > Maintenance (web and desktop) or
Settings > Maintenance (mobile) suggests the repair when at least 1 GiB can be
reclaimed.

When the desktop app or the background service runs syy3code on that machine,
select **Reclaim** in Settings on web or desktop. syy3code checks for free disk
space, then stops, repairs the database, and starts again. It is offline while
the repair runs, and running agents stop. If the repair fails, Settings shows
why.

In other cases, such as a server you started by hand, run `syy3code doctor` on the
machine that hosts the environment. It reports the database size and the
space it can reclaim, then asks which repairs to run;
pass `--fix` to run the recommended ones without a prompt (for scripts), or
`--dry-run` to only report. An installed background service for the same data
directory is stopped for the repair and started again afterwards, also when
the repair fails. Quit a server you started by hand, or the desktop app, first:
the repair refuses to touch a database that is in use, and names the server
process that holds it when it can tell. While the repair runs, a server started
for the same data directory, for example by a desktop app connecting over SSH,
is refused until the repair ends. Use `--base-dir` for a different data
directory. If no server has run with that data directory yet, there is no database: `syy3code doctor`
says so and checks only the settings file.

The repair's time grows with the size of the whole database, not only the
space it reclaims, and can exceed an hour on a large database or a slow disk;
`syy3code doctor` shows each step as it runs. It rebuilds the database through a
temporary copy, so it needs free space of about twice the data still in use
(the database size minus the reclaimable space): once in the system temporary
directory (on Linux and macOS, `TMPDIR`, or `/var/tmp` when it is not set) and
once next to the database for its write-ahead log.

If you upgraded from a version before 0.1.0, its database (`state.sqlite`) is
still kept next to the current one so you can roll back. `syy3code doctor` offers to
delete it, but never selects that repair for you and `--fix` skips it: once it
is gone, a version before 0.1.0 starts with no threads or settings. It does
not offer to delete it while any project or thread you have not deleted is
missing from the current database, so the old file stays available for
recovery.
