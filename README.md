# JCode Mobile

[![CI](https://github.com/singjc/jcode-mobile/actions/workflows/ci.yml/badge.svg)](https://github.com/singjc/jcode-mobile/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/singjc/jcode-mobile?display_name=tag&sort=semver&label=release)](https://github.com/singjc/jcode-mobile/releases)
[![Node.js 22+](https://img.shields.io/badge/Node.js-22%2B-339933?logo=node.js&logoColor=white)](https://nodejs.org/)

A phone client for [**JCode**](https://github.com/1jehuang/jcode), the open-source coding agent. Read, steer, and approve your JCode sessions from your phone, as a web app or an Android app.

JCode Mobile runs on the workstation that runs JCode and is reached privately over Tailscale. It connects to the existing JCode bridge through the official JCode SDK. It does not start a second agent or copy session data to a hosted service.

> **Status:** Beta. Android builds are on the [releases page](https://github.com/singjc/jcode-mobile/releases/latest). Keep the service on a private Tailscale network (see [Security and access](#security-and-access)).

## What it does

- Lists every saved JCode session, including archived ones on request, with Open, Working, and Review filters.
- Opens long conversations quickly: only the newest page is sent, and earlier pages load as you scroll up. Very large transcripts use a condensed view.
- Folds thoughts, tool calls, and progress notes into one expandable "Worked" section per turn, so the final answer stays readable. Live turns stream into the same section.
- Streams the open session without stopping the desktop client, and reconnects with backoff instead of looping.
- Renders Markdown, code blocks with copy buttons, lists, quotes, links, tables, and Mermaid diagrams (tap to enlarge, with the source one tap away).
- Sends prompts and file or image attachments. On phones, Enter inserts a new line and the send button sends (configurable in Settings).
- Queues a message into a running turn, stops a turn, or drops queued messages.
- Terminal commands from the `/` button, the ⋯ session menu, or by typing `/name`: model and effort, plan (todos), files and text search, compact, move tool to background, rename, fork, undo rewind, clear, archive or restore, copy session ID, and report an issue.
- Shows model, provider, account, effort, and usage when the bridge provides them.
- Handles tool approval requests with explicit allow or deny actions.
- Offers optional browser notifications for permission requests and completed turns.

## Requirements

- Linux workstation with [JCode](https://github.com/1jehuang/jcode) installed and signed in.
- Node.js 22 or newer.
- npm.
- A JCode installation that provides `jcode api-bridge`.
- Tailscale on the workstation and phone for private remote access.

The JCode SDK and JCode bridge must support the session methods used by this version of JCode Mobile. Older bridge versions can omit activity, account, model, usage, or limit data.

## Install and start

Clone the repository, install dependencies, and start the services:

```bash
git clone https://github.com/singjc/jcode-mobile.git
cd jcode-mobile
npm ci
npm run service -- start
```

This starts the existing JCode bridge and JCode Mobile in the background. It does not start a second JCode agent.

Check the services and local HTTP endpoint:

```bash
npm run service -- status
npm run smoke
```

The command prints the local address and, when an existing private Tailscale Serve route points to JCode Mobile, the private workstation address too:

```text
http://127.0.0.1:4173
```

If the private address is not configured, the command prints the safe setup command. JCode Mobile does not enable Tailscale Serve automatically.

The service creates a local access password when needed. Use the password shown by your local JCode Mobile setup. Do not place passwords in the repository.

## Security and access

JCode Mobile can run prompts, and therefore tools, on your computer. Treat access to it like SSH access.

- The server listens on `127.0.0.1` only. Reach it from your phone with **Tailscale Serve** (`tailscale serve --bg 4173`), never Tailscale Funnel or a public reverse proxy.
- Proxied requests must carry a Tailscale identity. Tailscale Serve adds the signed-in user's login and removes forged copies. Funnel and other proxies do not, so those requests are refused with 403.
- Limit access to specific Tailscale accounts with `JCODE_MOBILE_ALLOWED_USERS=you@example.com,other@example.com`. Without it, any signed-in user on your tailnet who knows the password can sign in.
- The access password is 192 random bits stored in `~/.config/jcode-mobile/password` (mode 600). A hand-set password must be at least 16 characters. Six wrong attempts lock that Tailscale user out for 15 minutes without locking out anyone else.
- `JCODE_MOBILE_ALLOW_ANONYMOUS_PROXY=1` disables the identity check for a non-Tailscale proxy you secure yourself. Do not use it with a public address.
- The Android app excludes its data, including the login cookie, from cloud backup and device transfer.

## Service commands

```bash
jcode-mobile service start
jcode-mobile service status
jcode-mobile service restart
jcode-mobile service stop
jcode-mobile service rotate-password
```

If the command is not installed, use the project-local form:

```bash
npm run service -- start
npm run service -- status
npm run service -- restart
npm run service -- stop
npm run service -- rotate-password
```

The launcher manages only services that it started. It leaves an external JCode bridge alone. If it finds an old Mobile process without the current health endpoint, it refreshes Mobile without restarting the bridge.

`rotate-password` generates a new owner password, replaces the `password` file atomically with mode `0600`, clears the persisted `sessions.json` file, and restarts a Mobile process managed by this launcher. The new password is printed exactly once to the local terminal. If Mobile is running outside this launcher, stop it first so it can load the new password.

## Installed mobile apps

The same `public/` client can run in a browser or as an installed Capacitor app. The browser option remains the simplest choice and works through a private Tailscale Serve address. The installed app stores the workstation address on the device after the first setup, so refreshes do not ask for it again. Use **Change workstation address** and **Forget saved address** when you need to replace or remove it.

Build the native project files after installing dependencies:

```bash
npm ci
npm run cap:sync
```

Open the Android project in Android Studio or the iOS project in Xcode:

```bash
npm run cap:android
npm run cap:ios
```

The native apps still require the workstation JCode Mobile service and bridge to be running. Stable releases include a signed Android APK. Alpha releases include an unsigned debug APK for testing; Android cannot upgrade between the two, so uninstall one before installing the other. There is no iOS app build yet (it needs Apple Developer Program signing). On iPhone, open the web app in Safari and use **Add to Home Screen**. Notifications are intentionally provided through the browser or installed web app, avoiding per-workstation Firebase or APNs setup.

To install on Android, open the [latest release](https://github.com/singjc/jcode-mobile/releases/latest) and download `jcode-mobile-vX.Y.Z.apk`. Android may ask you to allow installation from the browser or file manager used to open it. Compare the file against `SHA256SUMS.txt` if you want to verify it. The signing certificate SHA-256 is `4f:a5:e0:7a:c7:f2:fb:41:68:a2:a8:c9:96:17:4e:0d:5b:f5:d2:10:d3:eb:91:ab:c8:a4:bf:ab:99:f5:b2:86`.

JCode Mobile listens on localhost by default. For private access from a phone, use a private Tailscale network:

```bash
tailscale serve --bg 4173
tailscale serve status
```

Open the private Tailscale address in Android Chrome or another supported browser. Keep the workstation on and connected. Do not publish this service to the public internet.

## Test and CI

Run the server and adapter checks locally:

```bash
npm run check
```

GitHub Actions runs the checks on pushes and pull requests. It also runs Playwright tests against an isolated mock bridge for desktop Chromium, Android-sized Chromium, and iPhone-sized WebKit. Native CI builds and launches the Android app in an Android emulator and the iOS app in an iOS Simulator. These tests capture screenshots as workflow artifacts, but do not connect to real sessions.

The browser profiles check layout and browser behavior. They are not a replacement for testing on physical Android and iPhone devices.

## Release artifacts and production gates

Every alpha or beta release includes:

- the unsigned debug APK for private device testing,
- the npm package archive,
- a CycloneDX SBOM,
- `SHA256SUMS.txt` for offline checksum verification, and
- release metadata containing the tag, source commit, artifact names, and release type.

Verify downloaded files before opening them:

```bash
sha256sum --check SHA256SUMS.txt
```

The checksum proves that a file matches the published release. It does not prove that the unsigned APK is safe for production or that the source was independently reviewed. Production Android distribution requires a separately configured, protected keystore, a signed release build, signature verification, upgrade-path testing, and store or managed-device policy review. iOS distribution likewise requires Apple distribution credentials and platform review. Do not treat an alpha/beta release as production-ready.

## Current limits

- Notifications use the browser Web Push flow. Android Chrome can use the private HTTPS address directly. iPhone users should add the site to the Home Screen before enabling notifications.
- Conversations up to 160 MB are read from JCode's session files with full detail and images. Larger ones open in a condensed view (messages without tool details). Paging stops after the newest 4,000 messages.
- Tool outputs are truncated to 12,000 characters and messages to 120,000 characters on the phone. The full text stays on the workstation.
- Some activity, account, usage, and limit fields depend on the installed JCode bridge.
- Browser push notifications are opt-in and depend on the local Mobile service remaining available. Native push delivery is intentionally not part of the supported app.
- The **Report an issue** action collects the latest bounded, redacted Mobile logs and saves the report locally. If you set `JCODE_MOBILE_GITHUB_TOKEN` and `JCODE_MOBILE_GITHUB_REPOSITORY`, reports become GitHub issues, which are public on a public repository.
- On some mobile browsers, notifications may require installing JCode Mobile as a home-screen app.
- Physical Android and iPhone test runners are separate from the container-based CI suite.
- JCode Mobile is not a hosted service and does not add cloud inference.

## Project documents

- [Security policy](SECURITY.md)
- [Physical device release checklist](docs/device-release-checklist.md)
- [Security review](docs/security-review.md)
- [Staged rollout plan](docs/staged-rollout.md)
- [Changelog](CHANGELOG.md)
- [Release cycle](docs/release-cycle.md)

## License

[MIT](LICENSE). JCode Mobile is a community client for [JCode](https://github.com/1jehuang/jcode).
