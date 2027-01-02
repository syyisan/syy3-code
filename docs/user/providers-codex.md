# Codex

syy3code runs OpenAI's Codex CLI on your environment and uses the CLI's own sign-in. It can also
connect a ChatGPT account through its own Codex runtime.

## Set up Codex

Select **Set up** next to Codex on the [Welcome page](./welcome-page.md#agents), or **Add provider → Codex →
Sign in to Codex** in **Settings → Providers**. syy3code installs the Codex CLI if it is missing,
then signs you in.

- **Same computer**: OpenAI's sign-in page opens in your browser. Sign in with your ChatGPT account
  and syy3code updates.
- **Another device**: syy3code shows a code. Open the link, enter the code, and sign in. The first
  time, turn on device code sign-in in your ChatGPT security settings.
- **API key**: pick **API key** as the sign-in method and paste your key.

## Connect with ChatGPT

syy3code can also run its own Codex runtime on a ChatGPT account connection. Open
**Settings → Providers → Add provider → Codex** and choose **Connect a ChatGPT account instead**.
For a remote machine, select that environment first. Sign in on OpenAI and allow sharing of your
ChatGPT plan. Connections you made earlier keep working.

Manage shared usage and credits in ChatGPT through **Manage usage** in syy3code.
If a request uses a feature that ChatGPT sharing does not support, use another
provider for that request.

Fast and Ultrafast speeds are unavailable with this connection. To use the speed
options your account supports, [use an existing Codex login](#use-an-existing-codex-login).

When reconnecting, choose the same account in syy3code and on OpenAI's sign-in
page. Disconnecting stops running threads but keeps their history and lets you
reconnect later.

If remote sign-in cannot return automatically, paste the full URL from the final
localhost page into the sign-in panel, even if that page could not load.

## Use an existing Codex login

syy3code can use your installed Codex and its existing login. Run `codex login`
on the environment's machine to sign in. [Provider setup](./install.md#providers)
covers installation and custom configuration.

Running `codex login` does not change a managed ChatGPT connection. In
**Settings > Providers**, add a Codex instance, choose **Configure manually**,
and complete the wizard. Then select that instance from the thread's model
picker. See [Use multiple accounts](#use-multiple-accounts).

## Allow more time for provider checks

If an authenticated Codex installation reports “Timed out while checking Codex
app-server provider status,” set `T3CODE_CODEX_PROBE_TIMEOUT_MS=60000` in the
T3 server's environment and restart it. See [Provider check timeouts](./install.md#provider-check-timeouts)
for configuration and other providers.

## Generate images

Codex can generate images directly in a syy3code thread when your Codex version,
model, and account support native image generation.

If Codex reports that its image tool is unavailable, image generation may be
disabled in its configuration. In **Settings → Providers**, edit your existing
Codex provider and add this to **Launch arguments**, keeping any other arguments:

```text
-c features.image_generation=true
```

This enables the feature for that syy3code provider without changing your shared
Codex configuration. You do not need another provider instance or a separate image
API key. The flag does not add image support to an unsupported model or account.

Launch arguments apply to Codex sessions started after you save them. Start a new
thread with the same Codex provider and ask it to generate an image. The completed
image appears in the thread.

## Use multiple accounts

Add another ChatGPT account in **Settings → Providers**, then select the account
from the thread's model picker. Compatible accounts can continue the same thread.
Connecting accounts through syy3code leaves your CLI login unchanged.

### Multiple CLI logins

A shared Codex home with a shadow home lets work and personal accounts continue
the same threads. The accounts share Codex sessions and local configuration. Each
account keeps its own login, available models, and cloud-managed settings.

Keep your first account in `~/.codex`. On the environment's machine, sign the
second account into a fresh directory:

```bash
mkdir -p ~/.codex_personal
CODEX_HOME=~/.codex_personal codex login
```

Then add a second Codex instance in **Settings > Providers**:

| Instance       | CODEX_HOME path | Shadow home path    |
| -------------- | --------------- | ------------------- |
| Codex Work     | `~/.codex`      | Leave empty         |
| Codex Personal | `~/.codex`      | `~/.codex_personal` |

Both instances must use the same **CODEX_HOME path**. The shadow home must be a
separate directory: not a link to that path, not inside it, and not a folder that
contains it. syy3code prepares the shared state in the shadow directory; do not
populate it by copying your whole Codex home. A file or folder already in the
shadow directory stays private to that account, so changes to the shared one with
the same name, such as `config.toml`, do not reach it. To share an item again,
move the shadow copy out of the directory and restart the environment's server.

On Windows without Developer Mode, the accounts share folders such as `sessions`,
but files such as `config.toml` and `AGENTS.md` stay separate, so set them up in
each directory. To share those files too, turn on Developer Mode, move the shadow
copies out of the directory, and restart the environment's server.

Each account also keeps its own Windows sandbox setup, so Codex may ask for
administrator approval again after you switch accounts.

Nothing under the **CODEX_HOME path** should link into the shadow directory. If
setting up the account would delete files such a link points to, the account does
not start and the shadow directory is left as it is. Move the files the link needs
out of the shadow directory, then restart the environment's server.

Saved threads cannot stay private. If the shadow directory has its own `sessions`
or `archived_sessions` folder with anything in it, that account does not start.
To move those threads to the shared home without losing any:

1. Stop Codex.
2. Move the files into the same subfolders under the **CODEX_HOME path**. Do not
   overwrite a file. Where one with the same name is already there, move the
   shadow copy to a backup location under another name instead.
3. Check that no files are left in the shadow directory's folder, then delete it.
4. Restart the environment's server.

The shadow account needs its own `auth.json` file. If Codex uses an OS credential
store, configure file storage for this setup. See
[OpenAI's credential storage guide](https://learn.chatgpt.com/docs/auth#credential-storage).

Use a completely separate **CODEX_HOME path**, with no shadow home, when you want
separate Codex sessions and configuration. That instance cannot continue threads
from the other home.

## Switch accounts in an existing thread

Choose the other account from the thread's model picker. syy3code offers compatible
Codex instances that share the thread's **CODEX_HOME path**. Changing accounts does
not move the conversation into a separate Codex home.

If the account is missing from the picker, compare the home paths in provider
settings. If two instances show the same unexpected account or models, check their
reported accounts, refresh provider status, and confirm the second instance has
its own shadow path and login. A shadow-home conflict usually means the directory
contains a copied Codex setup. Use a fresh shadow directory and sign in again.

## Answer questions while Codex works

Codex can ask a question and keep working. Answer it in the thread's question
panel. The answer becomes a new message: it reaches the active turn, or starts
another turn if Codex has finished. Unanswered questions survive reconnects.
If you do not want to answer, dismiss the question from its panel. Dismissing
closes it without sending anything to Codex. This requires a Codex version that
supports async questions.

## Approve app access

Codex tools can request access to another app. Respond to the named app's request
in the thread on web, desktop, or mobile. Some tools offer access for one request,
the current session, or permanently. See [Permission modes](./permission-modes.md)
for command and file approvals.

## Sign in to an MCP server

When an MCP server you added to Codex needs you to sign in, the thread shows a notice with
**Sign in**; on mobile, tap the notice. Approve access on the page it opens. Your browser then goes
to a page that may not load, especially when Codex runs on another machine: copy that page's
address, paste it into syy3code, and choose **Finish sign-in**. Codex reconnects the server in that
thread and keeps the sign-in for other threads on the same Codex instance; an instance with its own
home, such as a second account, may need to sign in separately. Signing in needs permission to
manage providers.

## Use the OpenAI Chrome extension

Connecting ChatGPT in **Settings → Providers** signs in the Codex provider.
Using your signed-in Chrome profile through the extension requires a browser
connection for the current Codex thread.

If a syy3code thread reports `The browser access host is unavailable`, its browser
host is unavailable; this does not identify an extension connection failure.
For a task that requested Chrome, follow [OpenAI's setup guide](https://learn.chatgpt.com/docs/chrome-extension),
then select Chrome in a Codex chat in the ChatGPT desktop app.
If the task runs on a remote environment, `localhost` in the desktop browser
refers to your computer. Forward the remote page's port or use a URL reachable
from your computer before repeating the task. Connecting to syy3code through a
relay or tunnel does not by itself expose that page. syy3code's built-in browser
preview uses its own browser session.

## Use Daybreak

Models with cyber access programs show a Cyber Access option in the model
options. It starts on Standard, or on Daybreak when `config.toml` in your Codex
home sets `daybreak = true` or the model only runs under Daybreak. Your choice carries
over to new threads. Custom models do not offer it. If Codex rejects a turn
because your login lacks the program, switch Cyber Access back to Standard or
sign in to Codex with an account that has it.

## Choose the default reasoning level

New threads and delegated tasks start at `model_reasoning_effort` from
`config.toml` when the model offers that level. Otherwise they use the model's
own default. A level you choose or save as a default in syy3code wins.

`service_tier` in `config.toml` does not turn on Fast or Ultrafast for a delegated
task on a different model than its parent. Those speeds need the agent to pick them,
or you to save them with your default or fallback model.

## Codex can't run commands on Windows

If commands fail with `helper_unknown_error: setup refresh had errors`, Codex could
not prepare its Windows sandbox. The thread shows a notice with the possible cause
and the steps to fix it.

Outside **Full access**, Codex changes the permissions of the project folder before
it runs a command, so your Windows account must own that folder and the `.git` and
`.agents` folders in it. A folder created from an administrator terminal can belong
to the Administrators group instead. To see the owner, run this in PowerShell:

```powershell
(Get-Acl "C:\path\to\project").Owner
```

If the owner is not you, use one of these fixes:

- Clone the project into a new folder from a normal terminal, not one opened as
  administrator, and add that folder as a project.
- Open a terminal as administrator with the same Windows account and make yourself
  the owner of the folder and everything in it:

  ```powershell
  takeown /F "C:\path\to\project" /R /SKIPSL
  ```

syy3code never changes the owner or permissions for you. If you already own the
folder, look for the failing path in the newest `sandbox.*.log` file in the
`.sandbox` folder of your Codex home.

## Codex says I hit a usage limit

When Codex stops on a usage limit, the thread names the window that ran out and
when it resets, when Codex reports them. Send the message again after the reset. On a workspace plan the
message also says whether your workspace owner needs to add credits or raise the
spend limit to continue sooner.
