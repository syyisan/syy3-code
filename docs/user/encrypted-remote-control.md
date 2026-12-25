# Encrypted remote control

Controlling syy3code from another device sends your prompts, files and agent output over the
network. Two optional settings protect that traffic. Both are off by default, so nothing changes
until you turn them on, and the official T3 Code mobile app keeps working.

Both live in **Settings → Sharing & access**, in the section for the machine you are hosting from.

## Private transports only

Refuses remote connections that do not arrive over this machine, Tailscale or SSH. Tunnels
(Cloudflare), public proxies and plain LAN addresses get a "not allowed" answer.
Turn it on and off from the same switch. A connection that is already open stays open.

The setting applies to everything the host serves: the app's own page, pairing, live sessions,
uploads and downloads, previews, linked environments and the `/mcp` address. Apps and agents on the
host itself still connect. Two setups on the same computer count as another device and are refused,
unless they connect over Tailscale or SSH:

- An app or agent in a container with its own network, such as Docker's default bridge.
- The desktop app on Windows when the host runs inside WSL and WSL uses its default NAT network.
  Mirrored networking lets the app use `localhost` instead.

If you run a proxy or relay on the host, have it report each
client's address (`X-Forwarded-For` or `Forwarded`). The host cannot tell the visitors of a relay
that reports nothing from its own apps, whether it connects to `127.0.0.1` or to the one address the
host listens on. Use Tailscale or SSH instead of such a relay.

A device it refuses shows that the host does not accept this kind of connection, and stops trying.
Connect over Tailscale or SSH, or turn the setting off on the host, then retry the connection. A linked
environment shows the same reason in its row.

Two addresses still answer on any connection:

- **Webhook URLs of scheduled tasks.** Services such as GitHub call them from outside. Each URL
  carries its own secret token.
- **The desktop app's startup check.** The app uses it to recognize the server it just started inside
  WSL. It answers only the secret of that one start.

## End-to-end encryption

Encrypts the live session, so someone who only watches the traffic cannot read your prompts, the
agent's output, your thread list or earlier history. The app also checks that it reached your host.

It does not make an untrusted tunnel or proxy safe. Signing in happens outside the encrypted
session, so a relay that actively interferes is not kept out. Use a relay you trust, or Tailscale or
SSH. Some requests also travel outside the session; see **Not covered** below.

### Turn it on

![The End-to-end encryption switch in Settings → Sharing & access](../../pics/e2ee-sharing-access.png)

1. On the host, open **Settings → Sharing & access** and switch on **End-to-end encryption**.
   The row shows the host's fingerprint, for example `AB12-CD34-EF56-7890`.
2. Still on the host, press **Create link** and copy the link. Links made while the setting is on
   carry the host's key.
3. On each device, open the syy3code app, add an environment and paste the link there. Or open the
   link, or its QR code, in a browser. Both save the key.
4. Connect as usual. A device that saved the key encrypts the live session and refuses a host
   that presents a different key.

### Good to know

- **Devices have to pair again.** Devices paired before you turned it on stay unencrypted.
  They keep working because the setting only asks for encryption, it does not demand it.
- **App or browser.** A browser that opened the link encrypts the live session like the app does.
  The page itself still arrives outside that session, so prefer the app when you go through a relay.
- **Browsers paired earlier.** A browser that opened its link before you updated the host did not
  save the key. Open a fresh link in it.
- **Use Create link.** Links from `syy3code pair` and the headless startup URL do not carry the key
  yet, so a device paired that way is not encrypted. If a browser that saved the key opens such a
  link, the pairing page warns you first. Press **Continue** only if you want that browser to
  connect without encryption.
- **Typing a code.** A host and pairing code typed by hand keep the key this device already saved
  for that host. To replace or drop the key, use a new link.
- **It cannot fail open.** A device with a saved key either encrypts or does not connect.
- **A different key.** If you see that the host "showed a different encryption key than the saved
  one", its key changed or something else answered in its place. Pair again only if you expected
  that, for example after reinstalling the host.
- **It stopped connecting.** When a device with a saved key cannot reach the host for about a
  minute, the message also says what to do if encryption is the reason. Settings shows it right away.
  The host may have the setting off, have a new key, or run a version without it. Create a new link
  on the host. Open it in the browser, or add the environment again with it in the app. If the host
  is only restarting, wait; the device keeps retrying.
- **Turning it off.** Flip the same switch. Devices and browsers that saved the key do not connect
  again until you pair them again. That includes the one you are using, if it saved the key, so
  create a new link while you are still connected and open it on each of them.
- **Require it.** Set `"e2eeMode": "require"` in the host's `settings.json`. Devices that do not
  encrypt can then neither open a live session nor load your threads. Connections from the host
  itself, including SSH port forwarding, still work. The official T3 Code mobile app cannot
  connect. Update the app on every device too: an older one
  connects but cannot load earlier history. What is listed under **Not covered** is not refused.
- **Proxies and Require it.** Do not combine it with a proxy on the host that does not report the
  client's address (`X-Forwarded-For` or `Forwarded`). The host cannot tell such a proxy's visitors
  from itself and lets them in unencrypted.
- **New key.** Stop the host, delete the `e2ee-identity-seed-v1` secret, start it again and
  re-pair every device.
- **Keep the host up to date.** With an older host, opening earlier activity in a long thread loads
  the rest of that thread at once, and you cannot attach one of its threads as context.
- **Not covered.** These rely on the connection itself, so use **Private transports only** if they
  matter:
  - file and image uploads and downloads, including attachments and a thread you attach as context
  - linked environments, including the threads they read from this host
  - agents that connect to the host's `/mcp` address, including the threads they read
  - the list of projects: names and folders
  - pull request diffs
  - voice input: the recording, its text and any API key you save for it
  - browser and device previews, and plugins
  - pairing and sign-in, including the device's access token

## Which one do I want?

| Situation                                                      | Use                                                                        |
| -------------------------------------------------------------- | -------------------------------------------------------------------------- |
| Only your own devices over Tailscale or SSH                    | **Private transports only** is enough.                                     |
| Reaching the host through a tunnel you trust, or over your LAN | **End-to-end encryption**, with a fresh link on each device.               |
| Both                                                           | Turn both on. Tunnels are then refused, and the live session is encrypted. |
