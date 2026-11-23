# JCode Mobile - local Android-friendly dashboard (v0.1.8)

A **private, mobile-first web client** for the JCode agent on a Linux laptop/workstation. This app attaches to **your existing JCode daemon and its sessions** via the official `@1jehuang/jcode-sdk` API; it does not start a separate agent, move code, or upload transcripts to a service.

## Features

- View, search, and switch across existing JCode sessions without stopping other sessions.
- Read the last 120 messages of any session; receive streaming assistant replies while a session is open.
- Send prompts, interrupt an active turn, rename sessions, create a session for an existing absolute directory.
- Review an incoming tool-approval request and **allow once** or **deny**. No automatic approvals.
- Mobile and desktop responsive UI, dark theme, standalone home-screen manifest.
- Password login; localhost-only HTTP listener; strict CSRF/origin checks; authenticated API and stream.
- No third-party frontend libraries, no public hosting, no persistent transcript copies.

## Requirements

- Linux workstation with JCode installed and signed in.
- Node.js 20+ and npm.
- For access while travelling: **Tailscale on the workstation and Android phone**. Keep the workstation on, online, and awake.
- JCode installation with `jcode api-bridge` and the session methods documented at https://jcode.sh/sdk. On older versions, update the SDK and daemon together.

## Install on the workstation

```bash
PKG="$HOME/Downloads/jcode-mobile-v0.1.0.tar.gz"
ROOT="$HOME/Documents/github/jcode-mobile"
if [ ! -s "$PKG" ]; then
  echo "BLOCKED: archive not found: $PKG"
elif [ -e "$ROOT" ]; then
  echo "BLOCKED: destination already exists: $ROOT"
else
  mkdir -p "$(dirname "$ROOT")"
  mkdir "$ROOT" || echo "BLOCKED: cannot create destination"
  if [ -d "$ROOT" ] && tar -tzf "$PKG" >/dev/null; then
    tar -xzf "$PKG" -C "$ROOT" --strip-components=1 || echo "ERROR: extraction failed"
  fi
fi
```

From the project directory, start both required local services with one command:

```bash
npm install
npm run up
```

The same launcher is available as a direct command. Expose it once from the project directory with `npm link`, then use:

```bash
jcode-mobile service start
jcode-mobile service status
jcode-mobile service stop
```

If the direct command is not on your shell `PATH`, use the project-local equivalent:

```bash
npm run service -- start
npm run service -- status
npm run service -- stop
```

The command returns after it starts `jcode api-bridge` and JCode Mobile in the background. It does not start a second JCode agent. If either service is already running, the launcher detects it and leaves it alone. The launcher records only its own process IDs in an ignored runtime directory.

Use these commands when needed:

```bash
npm run status
npm run stop
npm run restart
```

The launcher writes service output to ignored local log files. It stops only processes that it started and verifies their command before stopping them. If JCode is not on `PATH`, set `JCODE_BIN` to the executable before `npm run up`.

Startup waits for both the bridge handshake and the Mobile health endpoint. After startup, run the dependency-free HTTP smoke check against the local service:

```bash
npm run smoke
```

Alternatively, to keep both processes running when your terminal disconnects, use the supplied convenience script (requires `tmux`):

```bash
cd "$HOME/Documents/github/jcode-mobile"
./scripts/start-tmux.sh
./scripts/status.sh
```

If your JCode binary is not on `PATH`, set `JCODE_BIN` to its actual absolute path before running the script. The script does not change JCode or install a system service.

JCode Mobile listens **only on `127.0.0.1:4173`**. Open `http://127.0.0.1:4173` on the workstation. The app generates a random password if none exists and stores it with permission mode `0600`.

```bash
cat "$HOME/.config/jcode-mobile/password"
```

## Android phone access — Tailscale Serve

1. Install/sign in to Tailscale on **both** the Linux workstation and Android phone.
2. Keep `jcode api-bridge` and `npm start` running (or later configure a user systemd service).
3. On the workstation run:

```bash
tailscale serve --bg 4173
tailscale serve status
```

The `tailscale serve` command prints a **private HTTPS** address such as `https://your-workstation.your-tailnet.ts.net`. On Android, turn on Tailscale, open that URL in Chrome, enter the password from the workstation, and optionally choose **Add to Home screen** from Chrome's menu.

**Never run `tailscale funnel` for this app.** Funnel exposes services publicly. Limit access to devices you trust through Tailscale ACLs. JCode has the same filesystem permissions as your workstation account; approvals are therefore security-sensitive.

The `--bg` option keeps the private HTTPS reverse proxy configured after the shell disconnects. Check its URL with `tailscale serve status`. You can disable the proxy using `tailscale serve --https=443 off`. If Chrome is on a different network, Tailscale still links the two devices.

## Development and limitations

Use `npm test` to run the server/adapter smoke tests; test fixtures use a **mock JCode adapter**, so they do not prove compatibility with a live daemon. The optional Tailscale server and the live JCode bridge require verification on your laptop.

Run the browser suite locally after setting a temporary test password in your shell:

```bash
export JCODE_MOBILE_E2E_PASSWORD
npm run e2e
```

The browser suite uses an isolated mock bridge and never connects to real JCode sessions. It runs in GitHub Actions on a Playwright container for desktop Chromium, Android-sized Chromium, and iPhone-sized WebKit. These projects check responsive layout, touch behavior, login persistence, Markdown tables, modal controls, attachments, and in-site navigation. Device profiles emulate browser settings and viewport behavior. They are not a replacement for tests on physical Android or iPhone hardware.

The CI workflow runs unit tests and the browser matrix on pushes and pull requests. The test password is created only for the isolated CI process and is not stored in the repository. It does not expose JCode Mobile or use a real workstation bridge.

Physical-device coverage is a separate optional layer. Android requires an emulator or device with ADB and Chrome remote debugging, or an Appium UiAutomator2 runner. iPhone testing requires a Mac with an iOS Simulator or connected iPhone, Safari WebDriver, or an Appium XCUITest runner. A self-hosted GitHub Actions runner can run those jobs without placing the private Mobile service on the public internet.

- v0.1.0 shows a bounded recent transcript (last 120 messages). Full-history paging is future work.
- Streaming begins for the **session you open**. If an approval arrived while the phone was offline, it might not be replayed; check the desktop JCode client for pending decisions.
- Connected and Working are separate states. Connected means that a user client is attached. Working means that the daemon reports active work.
- Session discovery stays read-only when the installed SDK lacks global activity support. When supported, the adapter starts one bounded global event observer so Working and Review filters include sessions that are not open in the mobile UI.
- Activity can remain Unknown until the observer receives a current event. Connected presence is measured separately and was checked against the installed SDK behavior.
- Live tool calls are shown as safe expandable cards. Push notifications are not implemented.
- The app uses the browser's basic text rendering, not a full markdown/code diff renderer.
- No secondary public tunnel, external web services, or cloud inference is added.
- A strong password and private Tailscale access remain important even with localhost-only binding.

Architecture: Android Chrome → Tailscale Serve HTTPS → localhost Node server (password/auth) → official JCode SDK `connect()` → `jcode api-bridge` → existing JCode daemon/sessions.

## Upstream references

- https://jcode.sh/sdk
- https://jcode.sh/docs
- https://tailscale.com/docs/features/tailscale-serve

## v0.1.6 chat UI and activity states (2026-11-21)

The mobile conversation view now uses a cleaner assistant and user message layout, a focused composer, richer empty and loading states, and responsive Android spacing. The active session shows Thinking, Working, Tool, Review, Done, and Reconnecting states from JCode events. Reasoning and progress events update the state indicator without adding internal text to the transcript.

## v0.1.7 activity filters and startup reliability (2026-11-21)

Working and Review filters now receive activity events across saved sessions through one optional global observer. The launcher waits for the bridge handshake before starting the mobile server, preventing a startup race that could leave the dashboard showing the workstation bridge as unavailable.

## v0.1.8 Markdown chat rendering (2026-11-21)

Assistant replies now render common Markdown safely, including headings, lists, emphasis, links, inline code, code blocks, and quotes. Consecutive assistant messages are grouped into one chat bubble, while tool output remains separate and internal reasoning events stay out of the transcript.

## v0.1.5 direct service command (2026-11-21)

The project provides the `jcode-mobile service start|stop|status|restart` command. It uses the same safe background launcher as the npm commands.

## v0.1.4 one-command background startup (2026-11-21)

`npm run up` starts the existing JCode bridge and the mobile server in the background. `npm run status`, `npm run stop`, and `npm run restart` manage only processes started by this launcher. Runtime state and service output stay in ignored local files.

## v0.1.3 multi-session observation and Android usability (2026-11-21)

The mobile stream now ignores stale events from an older session view. It gives the browser a two-second SSE retry hint for network changes. Tool output uses text-only expandable cards. A failed mutation is not retried automatically. If the result is unclear, the UI tells the user to check the session before trying again.

The session list has All, Connected, Working, and Review filters. All saved sessions are visible by default. The login form supports password visibility control. Activity observations older than 120 seconds are shown as Unknown.

## v0.1.2 session presence and Android repair (2026-11-21)

The first version inferred `Idle` for all unrecognized status values, causing false statements about session activity. This version separates **Saved**, **Connected** (a user client is attached), **Working** (agent turn in progress), and **Review** (approval required). The session list sorts connected sessions to the top, and a checkbox shows only connected sessions. Mobile clients can switch sessions without terminating desktop clients.

Connected presence uses `SessionInfo.user_connected` when the bridge reports it. Older JCode/bridge builds may omit this field. In that case, the connected count shows `—`, and the interface says that presence is unavailable. The app does not start `globalEvents()` during discovery because the installed SDK implements that stream by attaching child clients to saved sessions. This would make the mobile app look like a client of every session. Agent activity is not the same as an open terminal. See <https://jcode.sh/sdk>.

Read-only diagnostic on the workstation:

```bash
cd "$HOME/Documents/github/jcode-mobile"
node scripts/diagnose-sessions.mjs
```

No password, JCode session histories, or credential files are sent or printed by this diagnostic. Connected session IDs are redacted. The diagnostic does not attach or change a session.
