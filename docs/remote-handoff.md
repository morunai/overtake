# Remote handoff (experimental)

An agent hands a Space to you when it needs a sign-in or a code. If you are away from the
computer, you can do that part from your phone: it shows the tab, you fill in the form, and press
Give back. The agent then goes on.

It is off until you turn it on. While it is off, nothing listens. It needs no extra permission.

## Setup

1. Install [Tailscale](https://tailscale.com) on the computer and the phone, on the same account.
2. In Overtake, open the Spaces page, then Details (the `i` key), and turn on **Phone**.
3. Run the command shown there once: `tailscale serve --bg 8790`. It prints an https address that
   only your own devices can open. Enter that address in the same section.
4. Press **Pair a phone**, open the address on the phone, and enter the 8 digits. Add the page to
   the phone's home screen.

The code works once, for two minutes, and five wrong tries use it up. Remove a phone in the same
place.

## Use

When an agent hands a Space to you, it appears on the phone. Open it, check the address at the top,
tap a field, type in the box below the page and press Send. **Give back** returns the Space. If a
password field, or a field you typed into, still holds text, the phone offers to clear it first.

You can switch to another app, for a code in a message say, and come back: the session waits five
minutes. Taking over at the computer ends it.

## What the agent can and cannot see

What you type goes from the phone into the page. It does not pass through the agent's tools or its
model. While you use the page:

- the agent gets no picture, console message, request or other event of the tab, and it cannot take
  the Space back;
- the tab has a new debugger session at the start and another one after the end, so scripts,
  bindings and traces the agent set up in the old one are gone.

Overtake cannot protect everything:

- **After Give back the agent has the signed-in page.** It can do there what you can, and read what
  the page shows, including text that the page still holds.
- **A page the agent prepared before the handoff can keep running script of the agent.** If you do
  not trust the agent, use Reload in the phone's menu before you type. Check the address too: the
  phone shows it from Chrome, not from the page.
- **An agent that can run any program on your computer** is not stopped by this, or by anything
  else in Overtake.

## Limits

These need the computer: passkeys, permission prompts, HTTP sign-in dialogs, Chrome's own password
fill, drop-down lists and date pickers drawn by the system, file choosers, and CAPTCHAs that need
a drag. A sign-in that opens in a separate window is not shown; one in a new tab is.

## How it works

The broker (`bridge/remote.ts`) serves one page on `127.0.0.1`. Tailscale Serve makes it reachable
from your devices, with https. The broker accepts a request only for `127.0.0.1`, `localhost`, or
the address you entered. On a `ts.net` address it also needs the user name that Tailscale adds for
devices of your tailnet, so Funnel (the open internet) is refused. Pairing gives the phone a random
key in a cookie that page script cannot read. The extension stores only its SHA-256 hash, in its
own storage. The switch lives there too: no file on disk turns the feature on.

The extension (`extension/src/background/remote.ts`) shows the tab with a screencast at the size of
the phone, and accepts taps, scrolls, text, eight keys, answers to page dialogs, and reload. It
accepts them only while the Space waits in that same handoff. The log has the start and end of
sessions, never what was shown or typed.
