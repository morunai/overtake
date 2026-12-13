# Remote handoff (prototype)

When an agent hands a Space to you (`space_handoff`) for a sign-in, a 2FA code or a CAPTCHA and you
are away from the computer, remote handoff lets you finish it from your phone. The agent gets a
one-time link, sends it to you (for example through the chat you drive it from), and the link
opens a page that shows only the handed-off tab. You tap and type there, then press
**Give back**. Your code or password goes from your phone to the tab, and never through the
agent or the model.

It is **off by default** and a prototype: expect rough edges.

## Turn it on

1. Add this to `~/.overtake/settings.json` (create the file if needed):

   ```json
   { "remoteHandoff": { "enabled": true } }
   ```

   Options: `port` (default 8790), `timeoutMinutes` (how long a link lives, default 10, at most
   60), and `publicUrl` (the address your phone uses, see below).
2. Restart Chrome, so it starts the broker again. The broker then listens on
   `127.0.0.1:8790`, and only there.
3. Reach it from your phone through your own private network. With
   [Tailscale](https://tailscale.com) on both devices:

   ```
   tailscale serve --bg 8790
   ```

   and set `"publicUrl": "https://<your-mac>.<your-tailnet>.ts.net"` so the links the agent gets
   use that address. Never use `tailscale funnel`, which would publish the page on the internet.
   An SSH tunnel works too.

Then ask the agent to hand off with `remote: true` (Claude Code agents are told to do so when you
are away and the feature is on).

## What happens

1. The agent calls `space_handoff` with a reason and `remote: true`. The result has the reason, a
   screenshot of the tab, and `remote.url`.
2. You open the link. The first page to present it gets the session; the link then stops
   working for anyone else. If your phone locks or the page reloads, it reconnects with a key
   only that page holds.
3. While the page is open, the handed-off tab is shown at your phone's screen size (a mobile
   viewport). If you switch to another agent tab of the Space, or the sign-in opens a new tab in
   the Space window, the page follows; your own tabs are never shown. Tap
   to click, drag to scroll, type in the box at the bottom and press **Send** (sent as text, so
   any keyboard, IME or password manager works), and use Enter, Delete, Tab and Esc.
4. **Give back** is the same as the dock's Give back: the agent's `space_wait_for_control`
   returns, and the tab gets its normal size back.

While the tab is shown on the phone, the dock on the computer says so and offers **Take over**.
The session also ends, and the page says so, when someone at the computer presses Take over or
Stop, when the agent takes control back, when the Space closes, when a newer link is made for the
Space, and when the link expires.

## Security

- Off unless turned on. When on, the listener binds `127.0.0.1` only. It never listens on another
  interface; exposing it is your choice, through your own tunnel.
- Each link carries a random 256-bit token for one Space, usable once, and expiring after the
  timeout or when the handoff ends.
- The page only shows frames of that Space's active tab and sends taps, scrolls, text and a
  short list of keys to it, and only while the Space waits in the agent's handoff. There is no
  CDP passthrough, navigation, cookie, storage or file access.
- Requests must use an allowed host name (no DNS rebinding), and the WebSocket must come from the
  page's own origin. The page is served with a strict Content-Security-Policy, no caching and no
  referrer, and removes the token from the address bar once read.
- Your input is the person's input: it does not move the agent cursor, pass the agent's input
  gate, or reach the agent or the MCP server. It is checked again before every step, and runs in
  the order you sent it. Screencast frames go only to the page. While the tab is shown (and for
  three seconds after), none of its network events reach the agent, and the bodies of those
  requests (a password form, for example) cannot be fetched later.
- Browser tabs cannot open the remote page: the extension blocks its addresses in this Chrome
  (in every tab, including yours), and the broker gives out no link until that block is in
  place. So an agent cannot open its own link in a Space tab.
- The broker log records sessions opening and closing, the Space and the reason. Never frames,
  text, keys or tokens.

What it does not protect against:

- Anyone who can read your chat with the agent can use an unused link before you do (it then
  stops working for you, and you see that).
- The agent gets the link, so an agent that can run code on your computer can open it itself
  and finish its own handoff. That includes a shell and `browser_run`, which is not a sandbox.
  An agent with that much access can already act as you; see [SECURITY.md](../SECURITY.md).
  Pairing your phone once at the computer, so a link only works there, would close this; it is
  not in the prototype.

## Limits

- Passkeys and hardware security keys do not work remotely (phone-as-a-key needs Bluetooth near
  the computer).
- Only the page is shown: OS dialogs, native file pickers, extension popups and browser UI are
  not.
- The computer must stay awake and online.
- You need Tailscale or another tunnel on both ends.
- Frames nearly stop while the Space window is covered: measured on CI, a covered window sent 1
  to 6 frames in 2 s against 9 to 26 when visible. Keep the Space window visible, or use a
  headless or isolated profile.
- The Overtake dock is part of the page, so the phone shows it too. At a phone's width it can
  cover the top of the page, and tapping its Take over ends the remote session. Scroll the page
  to reach what is under it.
- A Space the agent is recording cannot be shown remotely.
- A sign-in popup in a separate window is not followed; only tabs in the Space window are.
- Text is sent with `Input.insertText`, which fires no key events: a code field split into one
  box per digit may not move to the next box by itself. Tap each box, or use Tab.
- After Give back the agent can still read the page itself, including what you typed into a
  field that is still on screen, as after a local handoff.
