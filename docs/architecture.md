# Overtake architecture

Overtake runs an agent browser inside stock Google Chrome. The **extension service worker** is
the authority: it validates Space, ownership and control state before any agent CDP message
reaches a tab. The **MCP server (Node)** is the engine that turns tool calls into CDP commands.

```
Claude Code session ──stdio MCP──▶ mcp/server.ts + engine.ts           (one per agent; stable agentKey;
                                                                        an installed release puts mcp/launcher.ts in between)
Claude Code session ──stdio MCP──▶ mcp/server.ts + engine.ts
                                        │  unix socket ~/.overtake/run/broker.sock (0600, dir 0700)
                                        │  first message must carry the 256-bit token (~/.overtake/token, 0600)
                                        ▼
                                 bridge/broker.ts  (Chrome native-messaging host; launched by Chrome only
                                        │            for the extension id in allowed_origins; no TCP)
                                        │  native messaging (stdin/stdout, length-prefixed JSON)
                                        ▼
                      extension service worker (authority)
                        Spaces = dedicated windows + tab group
                        control state machine per Space        shared/control.ts
                        FIFO executor per Space (gated)        shared/executor.ts
                        CDP policy (deny-list, validation)     cdp-policy.ts
                        input gate (browser + page level)      main.ts runInputBurst
                        chrome.debugger: the only CDP client   debugger.ts
                                        │ chrome.tabs.sendMessage (acknowledged)
                                        ▼
                      overlay content script (every frame)     content/overlay.ts
                        closed Shadow DOM in the top layer: glow, cursor, ripples, dock, input shield
```

| Concern | Where it lives |
|---|---|
| Agent transport | MCP stdio → token-authenticated unix socket → native messaging |
| High-level automation (snapshot, click, wait, files) | MCP server process, `mcp/engine.ts` |
| CDP dispatch with ownership and control checks | `cdp` op in the service worker, before `chrome.debugger.sendCommand` |
| Command ordering | per-Space `SpaceExecutor` in the extension, plus a per-Space mutex in the engine |
| Human input shield and dock | Shadow-DOM overlay with a hit-test blocker, capture-phase filters and a dock |
| Agent cursor | derived by the service worker from every agent `Input.dispatchMouseEvent` |
| Action labels / status | `label` on input bursts → dock status + cursor label; `space_status` |
| Control states | `AGENT_CONTROL`, `USER_CONTROL` (takeover / handoff), `AGENT_PAUSED`, `STOPPED` |
| Spaces overview | `overview.html` extension page with live previews |

## Transport decision: Option A (extension-owned `chrome.debugger`)

| Criterion | A: `chrome.debugger` in the extension | B: external CDP (chrome-devtools-mcp `--autoConnect`, remote debugging) |
|---|---|---|
| Works in the everyday Chrome without relaunching or flags | **yes** | needs remote debugging enabled and a per-connection approval |
| One authority for ownership and gating | **yes**: the same process owns tabs, windows, UI and CDP | no: any client holding the endpoint can drive every tab, so gating would be advisory |
| Competing debugger attachments | none (single client per tab) | an extension for the UI plus an external client would mean two clients per target |
| Exposes a local control surface | no (native messaging plus a 0600 socket) | a browser-wide DevTools endpoint |
| Page-level CDP coverage | measured: Page, Runtime, DOM, DOMSnapshot, Accessibility, Network, Fetch, Emulation, Input, Log, Audits, Performance, Tracing, Debugger, Storage (per-origin) all **ok** | full |
| Gaps | `Profiler.*`, `HeapProfiler.*` "wasn't found"; `Target.getTargets` "Not allowed"; `Browser.*` and `SystemInfo.*` unavailable; Chrome's "is debugging this browser" infobar | none, but no ownership model |

These gaps are reported by `browser_capabilities`; the exact output is in the README. A,
plus a raw `browser_cdp` passthrough, covers every capability in the brief. Performance
work uses `Tracing`, which is available, instead of `Profiler`. Chrome DevTools MCP is not
bundled, to avoid a second debugger attached to agent tabs. Its high-level tools
(snapshot, click, network, console, emulation, trace) have equivalents here, and anything
else is reachable through `browser_cdp`.

## Control state machine (`shared/control.ts`)

| From \ event | agent claim | agent handoff | agent resume | human Take over | human Give back | human Pause / Resume | human Stop | owner disconnects |
|---|---|---|---|---|---|---|---|---|
| AGENT_CONTROL | – | USER(handoff) | – | USER(takeover) | – | → PAUSED | STOPPED, owner cleared | USER(agent-disconnected) |
| AGENT_PAUSED | – | **refused** | **refused** | USER(takeover) | – | → AGENT | STOPPED | USER(takeover) |
| USER(takeover) | **refused**, for every agent | – | **refused** | – | → AGENT; free to claim if no agent is connected | – | STOPPED | flag only |
| USER(handoff) | → AGENT | – | → AGENT (owner) | – | → AGENT | – | STOPPED | flag only |
| USER(unclaimed/released/disconnected) | → AGENT | – | – | – | if owner is connected | – | STOPPED | – |
| STOPPED | → AGENT (explicit) | – | – | – | – | – | – | – |

A take-over and a pause are the person's, and nothing an agent does ends them (`humanHolds()`): only
Give back, Resume, Stop or assigning an agent in the overview does. `space_release` during either, and
a lost connection during a pause (its agent went away, or the broker restarted), leave the Space in
USER(takeover), with no owner after a release. When the owner reconnects with its key it is the one
that Give back returns the Space to. With no agent connected, Give back (in the dock, the popup, the
side panel and the overview) ends the take-over and leaves the Space with the person, without an
owner and free for any agent to claim, a restored Space included. The old owner is told to claim it
too when it comes back, and `space_wait_for_control` ends at once with that advice. It goes on
waiting for a Space that is `reserved` after a restart, which the person can still assign. An agent also cannot close a Space during a take-over or a
pause; during its own hand-off it can.

Gate (`gate()`), evaluated *when a command reaches the head of the Space's queue*:
- owner and AGENT_CONTROL: run
- owner and AGENT_PAUSED: wait (default 120 s, then `AGENT_PAUSED_TIMEOUT`)
- anything else: refuse (`USER_IN_CONTROL`, `NOT_OWNER`, `STOPPED`)

The page is the human's at the moment of the transition. `freeTabs` sends, at once and without
waiting for a burst, a capture or a detach, what gives it to them on every attached tab: native
input on, and file chooser interception off. When the human took it (take over, stop),
`Page.stopLoading` also goes to a tab with a navigation that began while the agent had control, by a
command, a click or script, and has not committed yet (`webNavigation.onBeforeNavigate`; a page that
did commit goes on loading). A CDP command that leaves the page counts from when it is sent, since
that event waits for the page's `beforeunload` handler. A navigation that begins within 300 ms after
the human took the page is stopped too: Stop detaches the debugger after 100 ms, and from then on the
page is told to stop by itself (`window.stop()`). After a
hand-off or a disconnect such a navigation goes on: it may lead to the page the human is asked to act
on. A command's navigation in a tab without a debugger session is not stopped, nor is a `tabs.navigate` still waiting for that
handler, and one the human started from the address bar while the agent had control cannot be told
apart, so it is.
The gate is never closed again while the human has the page, a burst from before the transition ends
at its next check (a step's delay is cut into 50 ms parts for that) even if the agent gets control
back meanwhile, and a command that was waiting for the debugger to attach is refused.

Take over, hand-off, stop and disconnect also reject every queued command and lift
agent request interception (`Fetch.disable` on the tab and on each of its cross-site iframe
sessions), so no request hangs while the human drives. Each cross-site iframe or worker
attaches waiting to start (`waitForDebuggerOnStart`). The extension first puts the tab's
interception patterns on an iframe (only while the agent drives) and enables auto-attach for
its children, then always lets it run (after 2 s at most), so a frame's first requests are
intercepted too. A `Fetch.disable` on the tab lifts them from the frames that got them this way
first: the MCP server may not know of a frame that started while it cleared its rules.
Take over, hand-off and disconnect also lift device emulation (size, touch,
user agent, media, location, time zone, locale, script and CPU settings, network conditions) and the
agent's extra headers and blocked URLs, also in cross-site iframes (`shared/emulation.ts` lists what is
lifted), so the human gets the real page. The lift waits for
a capture in flight (any `Page.captureScreenshot` on the tab's own session, up to 5 s), and a
capture that ends with the human in control is followed by another lift: Chrome puts back the
view size and the emulation a capture started with, and a clear made in between leaves the page
at the device's size in its window. Pause lifts neither:
the human's input stays blocked, and the agent's action in flight goes on at Resume on the
page it started on. The engine remembers what `browser_emulate` (or `browser_cdp`, for the same
commands, a clear and `Network.setUserAgentOverride` included) set and applies it again when the
agent gets control back, and after a new debugger session (when that session starts during a
pause or a hand-off, once the agent has control again). A lift
that waited checks before each command that the human still has the page: when control came back
meanwhile, the engine's re-apply must not be undone. An emulation command checks again once the
debugger is attached: the human may have got the page meanwhile, with nothing yet to lift. A debugger detach waits for a capture in flight (up to 5 s): Chrome
resizes the page's view for a capture and only puts it back if the session is still there.
While a tab is recorded, the engine also sends the device size again when a screencast frame shows
the view at another size: Chrome gives the view the window's size back with a new document or a new
window layout, without telling the page. It holds that frame back and tries every 120 ms, at most
12 times, one command at a time, starting the screencast again so that a still page sends a frame.
It stops when a frame fits, when the recording ends, when the tab, its debugger session or the
browser connection goes, and when the agent no longer has control (a pause included). It waits while
a change of the emulation is on its way, and stops after a reset. The held frame is recorded if no
better one comes, and no frame is held for more than 1.5 s: the commands can wait behind a long one
(a script of several seconds), and what the page does meanwhile is recorded as it is.
In a live recording a page that has not shown the agent's cursor yet (at the start, or a new
document) shows it where the pointer last was in that tab, or in the middle: the service worker keeps
that point and sends it with the overlay state.
The extension keeps which tabs are recorded (`record.state`, sent before the screencast starts), per
tab, and sends frames of those tabs only; a frame of any other tab ends its screencast. While the
human has the page it acknowledges frames and drops them, so the recording goes on after a give back
or a resume; the recorder drops what it still held. When the owner changes or goes away (Stop,
release, assignment, disconnect) the extension ends the recording and the screencast itself, and the
recorder keeps the frames so far. A pause leaves the page to the agent, so frames go on. Stopping a
recording needs no control: it does not wait for the end of a pause. A screenshot checks the
control again when Chrome has taken it, and is not handed out if the human has the page by then.
Commands that resolve work the
queue head is waiting on bypass the FIFO but are still ownership-gated. These are
`Fetch.continue*/fulfill/fail`, `Debugger.resume/step*/evaluateOnCallFrame`,
`Page.handleJavaScriptDialog`, `Runtime.getProperties` and `Runtime.terminateExecution`; without the bypass, a breakpoint
or a paused request would deadlock the queue. During a pause only those that let held work go on as
it is run at once: `Debugger.resume`, `Runtime.terminateExecution`, `Fetch.failRequest`, and
`Fetch.continueRequest` and `continueResponse` without changes. The others wait for Resume beside the
queue, for 50 s at most, then `AGENT_PAUSED_TIMEOUT` (an answer to a request the page made waits as
long as the pause, since nothing would send it again). An answer to a dialog that waited is not given
when another dialog, or none, is open by then. Every queued command has a 45 s deadline
(callers can raise it to 300 s), so a hung CDP call fails with `TIMEOUT` instead of wedging
a Space. A real Claude Code session hit exactly this before it was fixed.

For input, `TIMEOUT` means that nothing was dispatched, since an agent retries on it. The
deadline's timer and the input burst share one deadline object: the timer marks it expired
before it answers, so the burst starts no step afterwards, even when `Date.now()` still lags the
timer. A step counts as dispatched from the moment its command goes to Chrome. Once one has,
an input that runs out of time, or whose debugger session ends, fails with `INPUT_INTERRUPTED`
and says how many steps went out. Other errors keep their code and add the same count. Steps
are counted on the path a drag takes: its pointer moves and release, or the native drag events
when the page started an HTML5 drag, never both. The input is complete only when every step on
that path went out, Chrome confirmed it, and none was refused or failed. A drag's path is
settled only after the short wait for a late native drag, or once its debugger session ended,
and is then frozen: a native drag intercepted later changes neither the path nor the result,
and is cancelled before the shield returns. A cancelled native drag counts as ended only once
Chrome confirmed the cancel. Once the
input is complete, a passed deadline or an ended session no longer fails it, and if the timer
fires while only the gate is being restored, it answers with the input's result. Otherwise the
timer answers `TIMEOUT` when nothing was sent and `INPUT_INTERRUPTED` when something was.

A JavaScript dialog (`alert`, `confirm`, `prompt`, `beforeunload`) holds the page until it is
answered, and Chrome holds back its reply to the input that opened it. The extension keeps the open
dialog of each tab (`Page.javascriptDialogOpening` and `javascriptDialogClosed`). While one is open,
a queued command that needs the page is refused with `DIALOG_OPEN`, which quotes the dialog;
`Page.handleJavaScriptDialog` still bypasses the queue, and `Page.navigate`, `Page.reload` and
`Page.navigateToHistoryEntry` still run, since leaving the page closes the dialog (not an open
`beforeunload`, which holds them too). Settings the engine sends only once (request interception,
emulation, file chooser interception, the end of a screencast, the domains of a cross-site frame)
are still sent: Chrome answers some at once and applies the others when the dialog is answered, and
the queue waits for one 300 ms at most, then answers `DIALOG_OPEN`. A dialog that
opens while a command runs ends it the way the deadline's timer does, at once: no further input
step goes out, not after the dialog is answered either, and a mouse button the burst holds is not
released (a person's release would go to the dialog too, and a late one could complete a click). The
open dialog proves nothing about the step in flight, since a timer of the page can open one, so the
answer rests on the same count as above: `DIALOG_OPEN` when nothing was sent, `INPUT_INTERRUPTED`
with the count when something was, and the input's result only when Chrome had confirmed all of it.
`browser_click` turns the case where every step was sent into a receipt with `dialog` and
`unconfirmed`, which says that Chrome had not answered for the last step. A take-over or a pause
is reported before the dialog.

A dialog outlives the debugger session that saw it open (Stop, a detach): Chrome does not dismiss
it, a new session cannot answer it, and most commands get no reply until it is gone. So the
extension keeps it, marked as lost, and goes on refusing commands with `DIALOG_OPEN`,
`Page.handleJavaScriptDialog` included, saying that only the user can answer it. Before each refusal
it asks the page: once the content script of every frame answers (a dialog of a cross-site frame
does not hold the top document), or another document commits, the dialog is over. `browser_navigate`
leaves such a page through the tabs API. An attach waits at most 5 s for the page.

## Input gate

A native browser could block human input with a view above the page that CDP input bypasses.
An extension cannot draw there. Measured facts in Chrome 158:

1. `Input.setIgnoreInputEvents(true)` drops all input for the page, from every source,
   **including CDP input** (tested from the same and from another DevTools session).
2. It resets automatically when the session that set it detaches, so a crash fails open.
3. Toggling it off and on takes about 0.5 ms.

Two layers follow from that:

* **Between agent actions** the overlay's hit-test blocker covers the page, iframes
  included, and capture-phase listeners in every frame cancel trusted pointer, keyboard,
  wheel, touch, clipboard and `beforeinput` events. The dock is exempt, so Take over is
  always clickable.
* **During an agent burst** (`input.batch`), Chrome's native gate closes and the top document
  acknowledges making its hit-test blocker inert. Each input step then works as follows.

  1. For pointer input, the content script hit-tests the current document, including shadow
     roots, and translates viewport coordinates through each iframe's content box. Keyboard and
     text input follow focus through the same frame hierarchy. Captured pointer releases and
     ongoing touches follow their original document even if their coordinates leave it.
     Synthesized touch scrolls and pinches admit touch events along their translated paths.
     The worker renews a synthetic gesture's short-lived permit while the gesture is running,
     the agent has control, and the command's deadline has not passed.
     Chrome runs a synthesized gesture to its end by itself, even without the debugger, so none
     is let run for long (`gestureSteps`): a tap is sent as its presses and releases, each repeat of
     a scroll is a step with its own control check, and a scroll or pinch gets at least the speed
     that ends it in about 0.3 s.
  2. CDP identifies the iframe by its owner element in the extension's isolated world. The
     destination content script supplies Chrome's document ID through extension messaging. The
     worker uses that ID for routing and caches the mapping for the current burst and execution
     context. Sibling frames can load identical URLs, and a replacement document has a new ID.
  3. Only the destination installs and acknowledges a short-lived **permit** for the step's
     event types and local coordinates or key. The other documents keep filtering trusted input.
  4. The worker rechecks Space control, opens the native gate for the dispatch, closes it and
     revokes the permit. Chrome finds the frame for mouse input by what it last drew, so before a
     press into an iframe the worker asks its document whether the pointer move just before came
     there, and sends the move again until it does (for up to 1 s). When only other documents get
     the move, the press is not sent and the step fails with `ELEMENT_NOT_ACTIONABLE`. At the end of the burst, the worker restores the top hit-test blocker
     and reopens native input. When an interrupted burst must release a pressed button,
     its cleanup permit allows the release events and shields against click activation at
     the release point even after Take over lowers the ordinary shield. It is not sent once the
     human pressed the button themselves: it would end their press. The worker asks the frames
     that before it makes the cleanup permit, so that a busy one does not use up its life.
  5. A burst belongs to the top document it began in. When another one replaced it, only steps that
     end what an earlier one began (a release, a key up) and plain moves still go out; a press, a
     key, text, a wheel step or a gesture fails with `PAGE_NAVIGATED`. The worker asks for the
     current document with the gate open, right before it sends the step. The engine sends the
     document it picked the target in with the batch (`loaderId`), so a page that was replaced
     before the burst began is refused too.

Top-document steps use the same acknowledgement path without CDP frame lookups
(a burst with a `loaderId` asks Chrome once for the current one). A request the
destination has not answered within 400 ms is sent again with a fresh permit lifetime, after the
control check, for up to about 3 s and never past the command's deadline: Chrome can stall for
over a second while the frame itself is fine. Each wait gets only the time left, so no answer is
taken after the bound. Native input stays ignored while the worker waits, and a destination that
does not acknowledge within that bound leaves the step undispatched. The CDP lookups that find a
child frame (step 2) are reads: each is sent once, and together they get up to 3 s per frame. A
request that was not answered may still have installed its permit, so every document asked during a step is revoked at
its end. When a repeated request is routed on into a child frame, the permit the late one may
have installed above it is revoked right away, while native input is still ignored; if that
document does not confirm, the step fails before the gate opens. An answer the
worker handles only after the bound, or for a permit about to run out, counts as none. Right
before each step is sent, with the gate open, the worker checks that the permits the step needs
still have 100 ms left (a cleanup permit lives 500 ms, the others 1.5 s), or the step fails
undispatched, and no permit is asked for once the command's deadline is less than that away; for a drag that crosses documents this
covers the destination's permit while the press document answers its `dragstart` request. A burst
that no longer owns the tab's gate asks for no permit, its first one included, and does not re-arm
the top document, also when it releases an interrupted press.

Chrome never answers `Input.dispatchMouseEvent` for a move when the frame it sent the move to goes
away, or moves to another process, before that frame answered; later input works. So a move with
no button held that more steps follow does not wait for its reply until the command's deadline.
After 3 s without one, the worker asks the destination document whether the element that was at the
move's point when the permit came is still there. A document that does not answer is busy, and the
reply is still waited for. When the element is still there, the reply is taken for lost: the move is
not sent again, and the next step goes on after the usual checks. When another element is there, or
the document is gone, the burst fails without a press, unless the move only passed over it: hovers,
scrolls and humanlike clicks move in several steps. The top document notes, when it routes such a
move, which element is at the point the action is for. If that is another element than the one the
move was at, and it is still there, the action goes on. A move inside the iframe that holds the
target is not passing, so losing that iframe still fails the action. An `<embed>` or `<object>` has no route of
its own: the document it is in answers for it, so one that was removed or covered fails the burst,
and one that only loaded another document or changed process (a PDF viewer, say) does not. Presses,
releases, keys and moves with a button held wait for their reply as before.

While the native gate is open for a step, human input gets as far as the shield's listeners. They
keep it from the page, but Chrome has one mouse per page and pairs button events whoever sent
them, so two more rules keep it from changing the agent's click:

* The shield cancels a human `mousedown` but not its `pointerdown` (it only stops that one from
  reaching the page). A cancelled `pointerdown` makes Chrome hold back the mouse events that
  follow, the agent's `mousedown` included.
* A human press or release between the agent's press and release leaves Chrome without a click,
  or with one (and a `dblclick`) on whatever element contains both points. The shield blocks such
  a mouse activation; a keyboard click (detail 0), and a click a label passes on to its control
  after the agent's own click, are left alone. When the worker revokes the permit after the
  release, the document reports what the page saw, and nothing is repeated: when the press and
  release hit the same element and the page saw no click at all, the agent gets
  `INPUT_INTERRUPTED` saying no click event reached the page; when they hit different elements,
  or a live document does not answer after the page reported a human button event during the
  burst, it says the click could not be confirmed (a slow answer alone does not fail a click). Each time it adds
  that the page did get the press and release and may have reacted, to check the page before
  retrying, and the dispatched step count; for a double click it says the earlier click went
  through. A pointer drag's release is not reported (it needs no click), and a pause or a
  take-over at the same moment is reported as such.
  The document forgets the agent's press once it has reported on it, and when the press becomes
  a native drag. `browser_type` clicks a field only to focus it, and the focus moves on the press:
  when no click event reached the page but the target field itself has the focus, it types on.
  After the click the engine checks that a text field target holds the focus, and the burst that
  types checks it again right before the clearing key and the first text go out
  (`InputStep.focus`, the same page-side check, `shared/focus.ts`), and that the focus is still
  on the element that had it after the click, not on another field inside the target. A page
  that moved the focus in between (on a timer, after a re-render, in a select handler) gets nothing typed:
  `ELEMENT_NOT_ACTIONABLE` naming what has the focus, or `INPUT_INTERRUPTED` once the field was
  cleared.
* The page can still move the focus between that check and the input, or between two characters. So
  the document that gets a typing step (`InputStep.typing`) has the last word
  (`content/typing-guard.ts`): in the shield's capture listeners, before any listener of the page,
  a `keydown` or `beforeinput` is turned away when the focus is not on the field the text belongs
  in, and the burst stops. The text goes on in another field only where the page reacts to the
  typing: the field is full (`maxlength`, or a box for one character), the page moved the focus
  while it handled the character (its key's release included), the last key was Enter, or the page
  replaced the field by a copy of itself. A copy is a new element that looks the same and holds the
  old one's text, or stands exactly where that stood with some text of its own if the old one had
  any; an existing field that only looks the same is another field. Text never goes on between a
  password field and another kind of field, in either direction. "While it handled the character"
  ends with a task that Chrome runs before the page's timers, so a timer that was already due on a
  busy page takes no text; a user-blocking task or a frame callback of the page that runs even
  before it cannot be told from the handling. Enter after the text (`submit`) goes to the field
  that has the text, or to the submit button of its form. Once the page got that key, the rest of
  it is not turned away, wherever the page's handler put the focus: it submits the form as it does
  for a person. Text that began where no text field had the focus (a canvas, a grid) follows the
  focus as the page moves it, but not into a password field, and not into another document: when
  the focus goes into or out of a frame, the rest is not typed. Chrome puts a text that comes at once
  where the caret is, which stays in its field when a canvas, a dialog around the field or nothing
  takes the focus: such a caret is taken away before the text goes out, so the text lands nowhere, as
  keys would. When the page moves the focus in its own `beforeinput` handler, Chrome puts a text that
  comes at once in the newly focused field, and nothing can stop it there: an `input` event of another field than the text belongs in ends the
  burst with `INPUT_INTERRUPTED`, and the value is not returned.
* With the revocation of its permit, each typing step says what it led to: an `input` event
  (landed), a key or text the page cancelled (handled), a `beforeinput` with no `input` (refused:
  read-only, full, a letter in a number field), a key with no text field to take it, nothing, or
  not known (a document that did not answer, or one where a listener of the page hid the event). An
  element with an `EditContext`, which newer code editors use, counts as a text field: its text
  comes as `textupdate` events, with no `input` event, and a text that comes at once has no
  `beforeinput` there either, so the guard cannot turn it away. The guard listens to the
  `textupdate`, and when it sees none it says not known, or that the text may be in another field
  when the page moved the focus to such an editor as the text came. The
  burst stops when a whole text was refused or reached no text field, and before Enter when none of
  the text was taken. The error or the result of `browser_type` says how much went in.
* `clear` selects the field's text, then presses Backspace. Chrome runs the page's `select`
  handlers with the next frame it draws, not at once, so before the Backspace the worker waits for
  a frame, at most a second, with the control check between its questions. The wait is not in the
  page: a take-over ends it. If a handler dropped the selection, the destination document selects the
  text again inside the agent's own admitted `keydown`, and once more at the `beforeinput` of the
  delete, where no input of a person can come between. The text and Enter are sent only once the
  field was seen empty (at the `input` event, before the page's handlers can put something back), or
  the page handled the key itself and left something else there, or no more than a mask (`__/__`,
  `$`). One character less is no clear otherwise.
* A page may put something in the cleared field: a "0" or a mask that gives way to the new text, or
  the old text. The text is typed either way, but Enter (as `submit`, or in the text) is turned away
  while the field holds letters or digits from before the text beside it: it would send both. The
  error says so. Without Enter the result has a note. The document compares and answers yes or no,
  so this works for a password field too. A fixed prefix ("+1") that the page puts back cannot be
  told from old text: the text is in, and Enter is left to a separate step.
* Opening Chrome's gate can stall for longer than a permit lives. The step is then made ready
  again, at most three times, with the gate closed in between: nothing had been dispatched. The
  first typing step takes the focus as it is only once: made ready again, it needs the focus to be
  where it was the first time.

Chrome drops all input to a tab while one of its tab-modal dialogs covers it (the HTTP sign-in
prompt, the warning that a submitted password appeared in a data breach), and still answers
`Input.dispatchMouseEvent` and `Input.dispatchKeyEvent` as if the event went through. Such a
dialog stays open across same-site navigations. A mouse press, and a key down that types one
printable character with no modifier but Shift, always produce an event in their destination
(`pointerdown`, `keydown`) when the tab takes input, and Chrome answers them only once the page has
handled them. That holds for a page that has not rendered yet (a render-blocking stylesheet still
loading): Chrome holds the press for it and delivers it, rather than answering and dropping it. Other keys are not judged: Chrome's autofill and password suggestions take arrows,
Enter, Tab and Escape before the page, its shortcuts take keys with Control, Alt or Meta, and it
answers for them all the same. When the worker revokes the permit of such a step it asks the
destination whether any trusted input reached it while that permit was current, let through or not
(an event handled late, after a long task, still shows that the tab takes input). A document whose
shield is up and that saw nothing answers `blocked`; the worker then asks every document of the tab
whether it saw any input since the step was armed (`overtake:input-seen`), since input that went to
another document than the one armed is not held back. Only when none did does the agent get
`INPUT_BLOCKED` instead of a click or key that silently did nothing; a press is released as after
any interrupted burst. The message never names the key (it may be a character of a password typed
slowly), and when earlier input of the same action went out first (earlier in the batch, or the
click `browser_type` sends in a batch before its text) it says so and asks the agent to check the
page rather than repeat the action. The extension knows only its own batch, so its message asks to
check the page before retrying; the MCP server, which knows whether an earlier batch of the action
went out, turns that into a plain retry when none did. An MCP server from before `INPUT_BLOCKED`
passes the extension's message on unchanged, and it stays safe. This relies on the overlay's
capture listeners on `window` running before the page's, which holds for an overlay injected at
`document_start`. One injected into a loaded page after an extension reload or update
(`reinjectOverlay`, which marks the document first) may come after the page's own listeners, which
can stop an event before it sees it. Such a document also compares Chrome's own count of the input
events it got (`performance.eventCounts`, which no listener can hide an event from) with the count
when the permit came: it answers `blocked` only when that did not change either. Asked whether it saw
any input since the step was armed, it says yes until a new document replaces it.
`document.open()` keeps the document and the script in it but erases every listener, the shield's and the dock's included. A mutation observer on the
document, which stays, puts them back in every frame as soon as the script that rewrote the
document is done, before any input. That script may have added listeners of its own first, so the
document checks the count too from then on; what it says about input it saw is still used, since
many pages hold such a frame. Some points and focuses are not judged by the
destination: an `<iframe>`, `<frame>`, `<embed>`, `<object>`, `<fencedframe>` or `<portal>` (its
input goes past the document, into the embedded one), a scrollbar or border (a press there need not
cause a `pointerdown`; that includes the body's own scrollbars when it scrolls on its own; on an element that it or an ancestor scales, rotates or zooms, the scrollbars
are not where its layout size puts them, so a press anywhere on such an element with a scrollbar),
and keys with the focus on a `<select>` or on an input that opens a page
popup (date, time, color, or with a `list`), whose popup takes the keys while it is open.

Native HTML5 drags (`browser_drag`): a drag burst turns on `Input.setInterceptDrags` for its
own duration only (agents cannot call it through `browser_cdp`, since left on it would
swallow the human's drags). If the page starts a native drag during the pointer moves, Chrome
reports `Input.dragIntercepted` with the page's drag data; the burst skips its remaining
pointer steps and runs `Input.dispatchDragEvent` steps (enter, over, drop) with that data
instead. The permit admits `dragstart` at the press origin rather than the move's point.
If a held-button move crosses into another document, the press document acknowledges a
separate `dragstart`-only permit. The worker revokes both after dispatch before restoring
ordinary native input; unrelated input in the source document stays shielded.
Native drag events reach the page even while Chrome ignores input, so the agent's drag events
carry an extra `application/x-overtake-drag` item with a fresh secret per burst, and the
shield admits a `drop`, in any frame, only while the agent's drop is dispatched, once, and
carrying that secret. The worker still sends native drop permits to every frame. A human's drop during the burst is cancelled, even with the same data. A burst aborted mid-drag sends `dragCancel`, so
the page gets `dragend` and no drop. Drag events go to the top page's process and cannot
reach a cross-site (out-of-process) iframe, so a native drag with either end in one is
cancelled the same way and reported as `ELEMENT_NOT_ACTIONABLE`. The extension hit-tests
the press origin and, immediately before dispatching the drop, the drop point (while the shield
is inert, so the hit is the page's real element): a frame element there is a cross-site iframe,
since same-process frames are hit-tested through to their content.

Measured in `tests/e2e/acceptance.test.ts`: **10,104–10,483 trusted human clicks during
a 120-event agent typing burst; none landed; all 60 agent keystrokes landed.**

Escape routes outside the page: the toolbar icon (opens the Spaces overview tab), the
`Alt+Shift+E` command (take over / give back), and the overview page.
Dismissing Chrome's debugging infobar ("Cancel") is treated as a Take over.

Limits (stated, not hidden):
* The overlay lives inside the page. It cannot cover browser chrome, and DevTools or the
  omnibox remain usable.
* The shield filters trusted events by their kind and coordinates or key. A competing event
  that matches the active permit in its destination frame is indistinguishable at this layer.
* Pointer routing supports 2D iframe transforms. A 3D or perspective transform can prevent the
  shield from resolving the frame's local coordinates, so those steps fail.
* Page top-layer content (modal `<dialog>`, fullscreen) is answered by re-raising the
  overlay popover, but a page that hostilely fights the top layer can cover the dock. The
  toolbar icon and keyboard escape routes still work.
* Content scripts do not run on `chrome://` pages, and the debugger cannot attach there
  either: such tabs report `PROTECTED_PAGE`.

## Visuals

Layers inside the overlay's closed shadow root (top layer):

| Layer | Role | Pointer events |
|---|---|---|
| `.edge` | atmospheric edge light (red; amber when paused) | none |
| `.blocker` | **the input shield**, the only layer that blocks input | auto while the agent drives |
| `canvas.field` | agent field: trail-revealed dot grid, click ripples, cursor glow (`agent-field.ts`) | none |
| `.cursor` | arrow + action label, positioned by the field's spring each frame | none |
| `.dock` | floating control dock | interactive |

The service worker relays the coordinates of every agent `Input.dispatchMouseEvent` step to the
top frame, and those are the only source of motion. The field smooths them with a critically
damped spring (ω = 16 rad/s). While moving, it records up to 15 trail samples and reveals the fixed 8 px grid with a `(1 − d²)²` falloff, per-dot two-octave noise, a
55 ms lag at the tip and a 260 ms decay. `mousePressed` adds a ripple ring (200 px/s) that lights
and pushes the dots it touches; they settle on an under-damped spring. Idle cursors bob by 2.5 px
and the action label fades after 2.6 s. The dock's text and actions follow the bridge's control
state; nothing changes ownership on the client side. Agent screenshots hide the overlay for one
frame unless `includeOverlay`.

A separate ambient clock drives soft diagonal waves through the grid even before the first
pointer action. Small white dots (neutral grey on light pages) remain faintly visible across the
page and brighten under broad passing crests. WebGL and the Canvas 2D fallback both support this effect. Ambient
frames are capped at about 30 fps; pointer activity uses the display refresh rate. Pause freezes
the clock and dims the field in amber. Human takeover fades to a fully cleared canvas. Reduced
motion keeps a static field and suppresses pointer trails and ripples; changing that preference
wakes the renderer. Settled paused, reduced-motion and hidden fields request no more frames.

## Spaces

* The overview shows Spaces in a stable order (oldest first) as 16:10 preview cards about
  428 px wide at a 2000 px window, plus a New Space tile; narrower windows get fewer columns.
  Cards update in place (no rebuilds while an agent works) and open on one click or Enter.
* A Space is a dedicated window, created unfocused so it doesn't steal the user's focus,
  at the size and position of the user's current window.
  Tab groups are off by default: Chrome's saved tab groups keep and sync every group after its
  tabs close, and extensions cannot delete saved groups. They can be enabled with
  `chrome.storage.local.set({useTabGroups: true})` in the extension's service worker console.
* If the human closes the Space's last agent tab (tab ✕, "Close group" and so on), the Space
  ends: queued work is cancelled and the agent gets `SPACE_CLOSED`. Chrome-created pages such
  as New Tab are never counted as the agent's.
* An empty tab the person opens in a Space while its agent has control shows a page of
  Overtake in place of Chrome's New Tab: it says whose window this is, and offers a tab in the
  person's own window, or to stay (then it is not shown again in that Space). Typing in the
  address bar right after opening the tab is not interrupted.
* Tabs carry `openedBy` (`agent`/`user`) and `managed`. Agents may only operate managed
  tabs. User-opened tabs need an explicit `adopt` and can never be closed by an agent;
  closing a Space that contains them releases it instead. While an agent has the Space, a tab it
  does not manage has no shield and no dock: the person uses it as any other tab, and both
  appear when the agent adopts it. In a Space the agent made, agents see that such a tab is
  there, but not its address or title. Popups opened by a managed tab while the agent drives
  are adopted automatically.
* **Isolation:** Spaces in one profile share cookies and storage. This was measured. For real
  isolation, `scripts/isolated-chrome.mjs <name>` runs a **separate Chrome process with its
  own profile**: same extension, its own broker and socket, controlled over
  `--remote-debugging-pipe` (no port). The isolation E2E test verifies it shares nothing.
* A versioned checkpoint in `chrome.storage.local` stores only Space ids, names, creation
  provenance/time, window ids, ordered tab ids/URLs/active flags, `openedBy`, `managed`, and
  private reclaim verifiers. It stores no cookies, page storage, titles, screenshots, network
  captures, reports or recording frames. Only `http(s)` URLs and `about:blank` are kept;
  `data:`, `blob:`, `file:`, `chrome:` and executable URLs become `about:blank`, and sensitive
  query and fragment parameters are masked with the same rules as network results. A stored
  checkpoint is validated entry by entry when read: malformed Spaces or tabs are dropped, and
  recovery failures never keep the broker connection closed. Storage is restricted to
  trusted extension contexts; verifiers never enter summaries, UI messages or logs.
  Content scripts read and save only validated dock preferences through a dedicated background
  message handler, without direct access to checkpoint storage.
* A random epoch in `chrome.storage.session` binds saved Chrome ids to one browser run.
  On a worker restart, existing Space windows are reconciled by their live ids. Missing tabs
  are removed and unknown tabs are human-owned and unmanaged. Lifecycle events arriving
  during recovery are queued and replayed before the bridge opens, including moves out of a
  Space after its initial reconciliation. On a new Chrome run, ids are untrusted and saved
  Spaces become dormant: no window opens on launch. A dormant Space is listed under Saved
  Spaces in the overview (name and tab count only) and reopens in a new dedicated window when
  its original session reconnects with a matching proof, or when the human restores it.
  `spaces.list` names the ids still kept for the calling session, open, saved or just
  being reopened (`reclaimable`), to that session only.
  Reopening keeps tab order, active tab, name, `openedBy` and `managed`; a page Chrome refuses
  to open becomes a blank tab. Dormant Spaces expire after 7 days or when forgotten. No URL
  matching or adoption of existing human tabs occurs, so Chrome's own session restore can
  leave ordinary windows with the human. When the extension reloads while Chrome keeps
  running (`runtime.onInstalled` without `onStartup`), a saved Space is adopted only if its
  window id still exists and holds every saved tab id with the same masked URL; otherwise it
  becomes dormant. History and form contents are not saved. Closing a Space or its last agent
  tab explicitly still ends it.
* All recovered Spaces start `USER_CONTROL(released)`, owner cleared, visible in the overview.
  Reconnecting never claims a Space automatically. Each MCP process generates a private
  256-bit reconnect secret in addition to its public process-lifetime agentKey. The
  authenticated broker hashes that secret and stamps its verifier on connection notices;
  a client cannot supply the verifier directly. Recovery permits an explicit `space_claim`
  only with both the original key and verifier. Another process, including one copying the
  public key or agent name, cannot claim or operate it. Legacy clients without a secret
  require human assignment for their current connection; the broker gives them a random
  connection-only proof that changes on reconnect. These reservations continue after reclaim,
  assignment and disconnect. Human assignment replaces the reservation with the assigned
  connection's proof. A native host too old to send proofs must be updated before assigning a
  restored Space. CDP events are also delivered only to a connected, proof-matched owner.
* A prior human takeover, pause, stop, an unowned Space, or an explicit release has no
  reclaim right after recovery. The human must assign a connected agent in the overview.
  Human assignment authorizes the whole Space as usual, while `openedBy: user` still prevents
  agent closure of human tabs. Taking over a recovered Space revokes reclaim until a human
  Give back or assignment. New MCP processes do not inherit an old process's secret.
* Before recovery exposes the bridge, old Space debugger attachments are detached, resetting
  breakpoints, Fetch interception, emulation, screencasts and the native input gate. No debugger
  is attached automatically. All overlays receive released state with the input shield off;
  the existing dead-runtime heartbeat also fails open. CDP attaches lazily after authorized
  reclaim and the engine builds fresh domain state, refs and child sessions.
* Browser connection loss stops active recordings, finalizing already captured frames to the
  existing owner-only recording directory when the MCP process survives. It also cancels
  recording starts still awaiting setup, even if the owner reconnects and reclaims before
  that setup returns. Starting a recording again requires a new request. Reports freeze for
  export, and engine refs, captured browser state and interception rules are dropped. The panel's
  transient report/recording data is not recovered. Existing exported files and recordings
  remain under their normal retention policy. If the MCP process also exits, unfinished
  in-memory reports are lost; no report or recording is automatically resumed.

## Security model

* No TCP listener anywhere. The socket and directories are owner-only; the token is
  checked in constant time in the first message, and unauthenticated sockets are dropped
  after 5 s.
* Origin restriction: Chrome launches the broker only for `chrome-extension://<fixed id>/`
  (the manifest `key` pins the id).
* A request is measured as it goes to the extension: over 1 MB in bytes it is refused with
  `BAD_REQUEST`, since Chrome would end the broker, and with it every agent's connection.
* Per-session authorization: the broker stamps each request with the connection's agentKey
  (clients cannot spoof one; tested), and the extension enforces ownership per Space and tab.
* GNOME focus guard (`bridge/focus-guard.ts`): on GNOME Wayland the extension sends the broker
  `quiet` before it opens an unfocused Space window, and the broker runs
  `gsettings set org.gnome.desktop.wm.preferences focus-new-windows strict` for a lease of at
  most 3 s, then restores the user's value (only if it is still `strict`). The command and its
  arguments are fixed; the request carries only the lease length. Agents cannot send `quiet`: it
  is a native messaging message, not a broker operation. The value to restore is written
  (0600) to `run/focus-guard.json` first and repaired on the next broker start.
* Human actions come only from the extension's own pages, or from a content script acting
  on its own tab's Space. Dock buttons ignore untrusted (script-generated) clicks.
* Raw CDP commands may not act in the script worlds of browser extensions (this one's overlay, or
  another extension's content script): not by context, object, call frame, script or breakpoint
  condition (`extension-worlds.ts`). A binding without a context goes into the page's own world only.
  One for a world name, or any before Chrome 145, which cannot do that, may not have the name of a
  global.
  A script of another extension that names itself with a `sourceURL` is known by that name once it
  was seen, so a condition set before that can still reach it. `Runtime.disable` is refused, since the check needs the
  context events.
* CDP deny-list: profile-wide cookie reads and writes, cache clearing, browser close/crash,
  target creation and closing, download behaviour and cancelling, and the gate's own
  `Input.setIgnoreInputEvents`, browser contexts, `Target.sendMessageToTarget` (it would carry a
  command past these checks). Whole domains are denied when every method acts on the profile
  or browser: `BackgroundService`, `PWA`, `Extensions`, `Tethering`.
* CDP known methods: a method missing from `cdp-known-methods.ts` is refused, so a method a newer
  Chrome adds cannot be reached until it is reviewed. The list holds every command of every
  protocol revision from before Chrome 125 (the minimum version) to the pinned one, and is
  regenerated with `scripts/cdp-protocol-diff.mjs --history`.
* CDP site scope: methods that take an origin, storage key or cookie url/domain
  (`Network.setCookie`, `Network.deleteCookies`, `Network.getCookies`, which gets the tab URL when urls is omitted,
  `FileSystem.getDirectory`, `Network.loadNetworkResource` (it sends the named url's cookies and skips CORS),
  `Storage.clearDataForOrigin`, IndexedDB, Cache Storage, DOMStorage, service workers,
  permissions) must name the carrier tab's own origin (cookies: its exact host; a parent
  domain is refused because public suffixes cannot be told apart without the suffix list). The check runs against the tab's URL right before the command is sent. Other
  methods in those domains are denied unless known to have no site parameter.
* Local documents: no Space tab shows the agent a page from the computer's disk (`file:`, `view-source:`
  of one, `filesystem:file:`, `blob:file:`; `shared/local-url.ts`). The navigation tools and raw
  `Page.navigate`, `tabs.create` and `spaces.create` refuse such URLs, in the MCP server and again in the
  extension (and `javascript:` URLs, which open no page: script goes through `browser_evaluate`). Other ways there (page script such as `history.back()` into an entry the human opened, a
  link, a tab the human opened and the agent adopted) are caught in the extension (`debugger.ts`,
  `onLocalPage` in `main.ts`): every debugger session pauses requests for `file:` URLs (`Fetch.enable`;
  the agent's own interception patterns are added to that one, and its `Fetch.disable` puts it back
  alone), and `webNavigation` events, the tab's URL and CDP navigation events mark the tab as soon as a
  local document starts loading or is found. A marked tab refuses agent commands (`LOCAL_FILE`), passes
  on no event, drops the result of a command that was running when it was marked, and refuses a new
  debugger session, until a top document that is not local commits. Then, while the agent drives, the
  tab goes to `about:blank` (which cancels the paused request) and the agent's next command says why;
  otherwise (the human has the page, or the tab already showed a local file, such as one the agent
  adopted) the debugger leaves the tab at once, before the paused request goes on, so nothing the agent
  set up on the session (scripts for new documents, bindings, breakpoints) runs in the local page.
  Agents get no title for a tab that shows a local file, nor for local entries of
  `Page.getNavigationHistory` (an HTML file's title is part of the file).
* Traces: `Tracing.start` accepts only listed categories about the page (`TRACE_CATEGORIES` in
  `cdp-policy.ts`, which covers `browser_trace`'s default) and no option that widens the trace (the
  deprecated `options`, `perfettoConfig`, the system backend, `enableSystrace`, `memoryDumpConfig`,
  synthetic delays, unknown `traceConfig` keys, or a start without categories, which records Chrome's
  default set). `Tracing.requestMemoryDump` is denied. Before Chrome limited traces from extensions to
  the tab's renderer, a tab's trace also recorded the browser and GPU processes; the allowed categories
  keep what those add small, but on such versions they can still carry browser-side events.
* Network results: `browser_network`, `browser_events` and `browser_cdp` mask credentials before returning them to the agent:
  `Authorization`, `Cookie`, `Set-Cookie` and other auth headers, plus token, password,
  session and API-key fields in query strings and in JSON, form, multipart or XML bodies
  (`mcp/redact.ts`). A body is masked whole and cut after that. One that does not parse as JSON (cut
  by Chrome, several values, JSON inside a script) is masked by the quoted names in it, XML by its
  element and attribute names, plain text by its `name=value` pairs. Fields are known by name only;
  other formats, the values in an HTML form among them, are not masked.
  Requests and console lines from while the human had control are in the results by design (requests
  with `whileUserHadControl`): the agent needs them to go on after a sign-in. Reports and recordings
  leave those requests out.
  Text of the page is escaped in `report.md`; what the agent writes there is its own Markdown.
  Tool results land in the model's context and transcripts, so they are treated as logs.
  `browser_evaluate` is deliberately not filtered: page JavaScript can read whatever the page
  can, and an output filter would only give a false sense of safety.
* Auto-update ([auto-update.md](auto-update.md)): the broker's only outbound requests go to
  GitHub (the latest release and its two assets, redirects limited to GitHub's asset hosts). A
  release is unpacked only after its Sigstore build provenance attestation verifies against a
  pinned trust root and names this repository's release workflow on the release tag, and it is
  applied only when no agent holds a Space. A version that does not come up in 60 s is rolled
  back and never retried. The switch in the overview's
  details (`autoUpdate` in `~/.overtake/settings.json`) turns it off; then only the user's own check and install
  there make a request. That path starts in an extension page and has no agent operation.
* Logs: the broker logs connection events with the token redacted. The MCP server logs tool
  name, duration and outcome, never arguments or page data.

## Failure handling

| Event | Behaviour (tested) |
|---|---|
| Tab closed during a command | fails fast (`DEBUGGER_DETACHED`/`TAB_CLOSED`, under 3 s), tab removed from the Space |
| Navigation | the debugger stays attached; refs invalidate (`ELEMENT_NOT_FOUND: stale`); the shield is re-applied at `document_start` |
| A list reuses an element for another item | acting on its `@ref` fails before any input, also with `force` (`ELEMENT_NOT_FOUND: now shows another item`). Needs proof: the element's name changed, and it is a name another element had and lost, or neighbours changed too. A label that changes alone (Play/Pause, a counter) passes |
| Something covers the target of a click, type or select | the target is scrolled to the middle of the view once, then must pass the same checks twice in a row at the same point (at most 4 looks, 50 ms apart); otherwise `ELEMENT_NOT_ACTIONABLE` and no input. An element drawn as several boxes (a wrapped link) gets the input at the center of the first box that is on top there. `force` skips all of this |
| A popup opens over the page during a wait | `INTERRUPTED` with its name and buttons, nothing clicked, unless the condition is met or `onInterrupt` is `ignore`. `mcp/popups.ts` looks four times a second beside the condition's own polls, and only at the frame in the middle of the view when that is cross-site. It must have opened after the first look, hold something to act on and stay 500 ms; what a document shows before its load event counts as how it came |
| Debugger re-attached (e.g. after Stop) | `debugger-attached` event → the engine rebuilds domain state and child sessions |
| Agent process exits | broker → extension: Space goes to `USER_CONTROL(agent-disconnected)`, shield removed, queue rejected |
| Extension reloaded or removed | content scripts detect a dead runtime → shield removes itself (fail-open heartbeat, 2 s) |
| Service worker restarts | live windows reconcile, old debuggers detach, Spaces restore released; original session may explicitly reclaim |
| Chrome quits and starts | Spaces wait as Saved Spaces; the original session reconnecting or the human reopens each in a dedicated window, released; stale ids never authorize existing tabs |
| Extension reloaded while Chrome runs | a Space window still holding the same tabs and pages is adopted, released; others wait as Saved Spaces |
| Protected page | `PROTECTED_PAGE`, never a fake success |
| Tool result over 8 MB (serialized) | `RESULT_TOO_LARGE`, which says that the call ran and may already have taken effect; an action keeps its receipt and loses only the snapshot, an error keeps its code. Sent whole, it could overflow the client's read buffer (10 MiB in the MCP SDK), which ends the session |
| Images of a `browser_run` result | at most six, and only as many as fit in the 8 MB beside the receipt and the snapshot; the receipt lists the others (`imagesLeftOut`) |
| Screenshot over 4.5 MB | saved whole; the extension makes the copy for the result from the same capture (JPEG at CSS scale, then half and a quarter), and `scale` is that of the copy. Without a copy (an older extension, or none fits) the note says the image was left out |
| Reply over Chrome's 64 MiB native messaging limit | `RESULT_TOO_LARGE` at once: the command ran, ask for less |
| Connection to Chrome lost during a call | `EXTENSION_NOT_CONNECTED`, which says that the action may have run, unless the request only read |
