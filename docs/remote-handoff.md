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
3. While the page is open, the tab is shown at your phone's screen size (a mobile viewport). Tap
   to click, drag to scroll, type in the box at the bottom and press **Send** (sent as text, so
   any keyboard, IME or password manager works), and use Enter, Delete, Tab and Esc.
4. **Give back** is the same as the dock's Give back: the agent's `space_wait_for_control`
   returns, and the tab gets its normal size back.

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
  gate, or reach the agent or the MCP server. Screencast frames go only to the page, and request
  bodies the tab sends while it is shown (a password form, for example) are left out of what
  the agent receives.
- Agent Space tabs cannot open the remote page: the extension blocks its addresses in the
  browser, so an agent cannot use its own link to finish its own handoff.
- The broker log records sessions opening and closing, the Space and the reason. Never frames,
  text, keys or tokens.

What it does not protect against: anyone who can read your chat with the agent can use an unused
link before you do (it then stops working for you, and you see that). An agent with a shell on
your computer can reach the link directly; that is outside what Overtake can prevent (see
[SECURITY.md](../SECURITY.md)).

## Limits

- Passkeys and hardware security keys do not work remotely (phone-as-a-key needs Bluetooth near
  the computer).
- Only the page is shown: OS dialogs, native file pickers, extension popups and browser UI are
  not.
- The computer must stay awake and online.
- You need Tailscale or another tunnel on both ends.
- Frames may stop while the Space window is minimized or covered on some systems; headless or
  isolated profiles should not have this problem. Not measured yet.
- A Space the agent is recording cannot be shown remotely.
- Network events other than request bodies (URLs, responses) still reach the agent while you
  work, as with a local handoff.
