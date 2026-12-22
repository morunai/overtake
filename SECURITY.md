# Security policy

Overtake lets AI agents drive a real, signed-in Chrome, so security reports are taken seriously.

## Reporting a vulnerability

Please do not open a public issue for security problems.

Report it privately through GitHub instead: open the repository's **Security** tab and choose
**Report a vulnerability**. Include:

- what an attacker can do, and from where (a web page, another local process, an agent, another
  extension);
- steps to reproduce, ideally with a minimal page or script;
- your operating system (macOS or Linux and its version), Chrome and Overtake versions (`chrome://version`, `git rev-parse HEAD`).

You can expect an acknowledgement within 7 days. Once a fix is available, the report will be
credited in the release notes unless you prefer otherwise.

## Supported versions

Overtake is an early preview. Only the latest commit on `main` receives security fixes.

Installs update themselves, and from the first release after 0.3.1 a running agent session moves
to the new MCP server on its next tool call, once it holds no Space and has no script, recording or
unexported report open. A session started with an older release keeps the code it started with until
it is reconnected (in Claude Code: `/mcp`, then reconnect `overtake`) or restarted. A release with
fixes in the MCP server can make the broker refuse servers of older releases; 0.3.0 does (protocol
2). Until a session that uses such a server has moved or reconnected, its browser tools fail with a
message that says so.
See [docs/auto-update.md](docs/auto-update.md#mcp-server).

## In scope

Problems in Overtake's own protections, for example:

- connecting to the broker without the token, or reading the token;
- the broker accepting a connection from an origin other than the Overtake extension;
- an agent acting in a Space it does not own, or on tabs outside its Spaces;
- agent commands still running after the human took over, paused or stopped a Space;
- human input reaching the page while it is supposed to be blocked, or the reverse: the human
  being unable to take back control;
- bypassing the CDP policy (for example profile-wide cookie access or browser shutdown);
- web page content being able to send commands to the extension, broker or MCP server;
- the token or other secrets appearing in logs, screenshots or tool results;
- a `browser_run` script reaching files, processes or the environment of the MCP server. Each
  script runs in its own child Node process started with the Node permission model: no file
  access, no child processes or workers, no `node:sqlite` (it opens files without asking the
  permission model), no signals to other processes, no changes to V8 flags or diagnostic report
  settings (both can make Node write files), an empty environment, and the process refuses to
  start without those limits. It talks to the server over plain pipes, not a Node IPC
  channel, and it is killed when the server exits, even by SIGKILL. On Node 25 or later network
  access is blocked too. On Node 24 the permission model has no network scope, so a script that
  escapes the vm can still open network connections and local sockets from that process; use
  Node 26 if that matters to you. Inside its Space a script can do whatever the `browser_*` API
  allows, which is the point of the tool.

## Out of scope

- **Prompt injection as such.** A page manipulating the model into doing something the user did
  not intend is a risk for every browser agent and is not something Overtake can fully prevent.
  See [Prompt injection](README.md#prompt-injection) for mitigations. A report is still in scope
  when page content can get past one of Overtake's protections listed above.
- Data read with `browser_evaluate`. It runs JavaScript with the page's own access by design
  and is not filtered. Credentials leaking through `browser_network`, `browser_events` or
  `browser_cdp` results are in scope.
- Sites detecting automation through CDP, and Chrome's "is debugging this browser" bar.
- Attacks that require an attacker already running code as your user account, beyond what is
  listed above.
- Issues in Chrome, the MCP client or the model provider. Please report those upstream.
