# Secrets

syy3code can read credentials from a secret provider, so the credential stays in your password
manager and syy3code saves only a reference to it. Agents can also ask you for a secret in a
private card instead of in the chat.

The Secrets settings page is in preview and is not in every build yet. Secret requests from agents
work everywhere.

## Secret providers

1Password is the supported provider. syy3code reads secrets with the
[1Password CLI](https://developer.1password.com/docs/cli/) (`op`), so `op` must be installed and
signed in on the machine that runs the syy3code server. When you use syy3code on another machine or
from your phone, that is the remote machine, not the device in front of you.

A desktop sign-in asks for approval on that machine, which a remote user cannot answer. On a remote
or headless server, sign `op` in with a [service account](./secrets-1password-service-account.md) or a
[Connect server](./secrets-1password-connect.md) instead.

To add one, open **Settings → Secrets**, select **Add provider**, and enter a name and the
1Password account: the shorthand, sign-in address (without `https://`), or ID that
`op account list` shows. Secret providers belong to the environment you are connected to. Each
environment keeps its own list.

## Use a secret reference

Credential fields in Settings, such as provider environment variables and credentials, source
control tokens, usage limit keys, and device host tokens, show a source picker next to the field.
Pick **Value** to save the credential itself, or pick a secret provider and enter a reference such
as `op://vault/item/field`. Copy the reference from 1Password with **Copy Secret Reference**.
Select the check button next to a reference to read it now. If it reads, providers that use it
start using the new value.

syy3code reads the secret when it needs it, for example when a provider starts. Change the
credential in 1Password and refresh to use the new value.

## When a secret cannot be read

If 1Password is locked or signed out, the provider or feature that needs the secret shows an error
naming the secret provider. Unlock 1Password on the server's machine, then select **Refresh** in
**Settings → Providers**. syy3code never replaces a saved credential it cannot read with another
login.

## Remove a secret provider

When you remove a secret provider in **Settings → Secrets**, syy3code lists the fields that read
from it. Removing it clears those fields, so set them again before you need them. The secrets in
1Password are not touched.

## When an agent asks for a secret

An agent that needs a token or password shows a secret request card in the thread instead of asking
you to paste it into the chat. Type or paste the value and select **Save securely**, or select
**Decline**. When a card has several fields, you can leave the ones marked "(optional)" empty. You
can answer from web, desktop, or mobile.

If the environment has a secret provider, the card also lets you pick it and enter a reference
instead of the value. Answering with a reference needs permission to manage providers, as saving a
reference in Settings does; a session without it sees only the value field. syy3code reads the secret once, when you answer. If 1Password is locked, the
card says so and the request stays open: unlock it and try again, or enter the value.

The value never appears in the conversation. Most requests keep it from the agent too: syy3code
passes it to the tool that needs it. When an agent has to run a command with the value, the card
says so instead: the value goes into a private file that the agent's commands can read for about 24
hours.

## When you paste API keys

On web and desktop, paste one key per line, on its own or as `NAME=value`. Recognized keys appear as
chips instead of text. Other lines stay in the draft, so check them before sending. Common key
formats are recognized, including OpenRouter, Anthropic, OpenAI and GitHub. Unfamiliar formats and
keys inside a sentence are not, and public variables such as `VITE_*` are skipped. Typed or dropped
text is never checked, and older servers paste everything as text.

- **Secure key** or **Secure all** saves each key in a private file on the server. Your message then
  carries only the name and the file's location. Agents can read the file for about 24 hours. After
  that, a draft or stashed prompt in the same browser shows the key as expired: remove it and add
  the key again.
- Select a chip to check the value, rename it or remove it. If two keys have the same name, rename
  one or choose **Replace existing** on the duplicate.
- **Paste as is** puts the full key in your draft after you confirm. **Ctrl+Shift+V**
  (**Cmd+Shift+V** on macOS) skips detection entirely.
- For a secret in any other format, type `/secret` or choose **Secret…** from the attach menu.
  It takes several lines, such as a PEM key, up to 4096 characters. For a `NAME=value` line, a
  checkbox shows whether only the part after `NAME=` is saved.
- A secured key stays on its machine. To send the message from another machine, remove the key from
  the draft and add it again there. If you remove the project from that machine, a draft that moves
  to another machine loses the key, and a notice names it.
- A notice appears when the connection to the server is not encrypted. See
  [Encrypted remote control](./encrypted-remote-control.md).

If an agent is asking for a secret, pasting a single key fills the empty hidden field on its card
instead. You still choose whether to save it.

The file is private to the account that runs the server, not to one thread: any agent on that machine
can read it if it has the location. Agents are told not to print the key, but nothing stops a command
from doing so. Revoke a key you no longer trust.
