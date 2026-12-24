# Broadcast mode

Broadcast mode hides private details while you share or record your screen. Turn it on in any of
these places on web and desktop:

- **Settings → Labs → Broadcast mode**
- **Turn on broadcast mode** in the command palette
- `broadcastMode.toggle`, after you assign a shortcut in **Settings → Keybindings**

**Broadcast mode on** stays at the bottom of the sidebar while details are hidden. Select it to open
the setting. The setting covers every window on this device or browser and stays on after a reload
or restart, so turn it on before you start sharing.

## What it hides

- Email addresses, IP addresses, and Tailscale and local network host names
- Names of your machines, provider accounts, workspaces, and home folder, wherever they appear,
  including the terminal
- Pairing links, codes, and QR codes, guest links, webhook addresses, and device sign-in codes
- API keys, tokens, passwords written next to their name, and costs
- Thread and pull request titles in window titles and in desktop notifications from this app

## What stays visible

- Project, repository, branch, and thread names inside the app, and message text
- Names and avatars of commit, pull request, and issue authors
- Plan names, tokens, and how much of a usage limit is left
- Images, PDFs, office documents, HTML previews, the built-in browser, device screens, and plugins
- Names shorter than three characters
- Webhook and phone notifications, which the server sends to other devices
- Dialogs of the operating system, such as the file picker

Detection can miss details, so check your screen before you share it. Text you send or copy is not
changed. A screen reader still reads most hidden details aloud, so mind its sound if you share audio.
