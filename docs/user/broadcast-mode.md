# Broadcast mode

Broadcast mode hides private details while you share or record your screen. Turn it on in any of
these places on web and desktop:

- **Settings → Labs → Broadcast mode**
- **Turn on broadcast mode** in the command palette
- `broadcastMode.toggle`, after you assign a shortcut in **Settings → Keybindings**

**Broadcast mode on** stays at the bottom of the sidebar, and of each thread window, while details
are hidden. Select it to open the setting. The setting covers every window on this device or browser and stays on after a reload
or restart, so turn it on before you start sharing.

## What it hides

- Email addresses, IP addresses, and Tailscale and local network host names
- Names of your machines, provider accounts, workspaces, and home folder, wherever they appear,
  including the terminal
- Pairing links, codes, and QR codes, also when a command prints them in the terminal or a message;
  guest links, webhook addresses, and sign-in codes
- API keys, tokens, passwords written next to their name, and costs
- Thread and pull request titles in window titles and in desktop notifications from this app

## What stays visible

**Broadcast mode cannot hide everything. Close anything you do not want seen before you share.** It does
not hide:

- Project, repository, branch, and thread names inside the app
- Message text, except the details listed above
- Names and avatars of commit, pull request, and issue authors
- Plan names, tokens used, and how much of a usage limit is left
- Names shorter than three characters
- File pickers and other dialogs of the operating system, which can show your home folder
- Images, file previews, HTML previews, plugins, and device screens
- The built-in browser
- Notifications the server sends to webhooks and phones

You cannot revoke a client's access while its name is hidden. Turn broadcast mode off first.

Text you send or copy is not changed. A screen reader still reads most hidden details aloud, so mind
its sound if you share audio.
