# Changelog

All notable user-facing changes are recorded here.

## 0.1.10 - 2026-12-14

- Swiping back (or pressing Back) while viewing an image or diagram now closes it and returns to the chat. Before, the image stayed on screen, and a second Back closed the app.

## 0.1.9 - 2026-12-14

- Mermaid diagrams in replies now render as diagrams. **Code** shows the source, **Copy** still copies it, and tapping a diagram opens it full size. Tall diagrams show a readable preview. Diagrams that fail to parse fall back to the source.
- The app loads faster: static files are compressed and revalidated instead of re-downloaded, and the diagram library loads only when a diagram appears.

## 0.1.8 - 2026-12-12

First public release. Android ships as a signed APK; iPhone uses the web app from the Home Screen.

- Large sessions busy in a terminal now show their newest messages and a Working status. JCode's peek only reads the last snapshot, so the app also reads the session journal.
- Security: requests through a proxy must come from a signed-in Tailscale user. Tailscale Funnel and other public proxies are refused. `JCODE_MOBILE_ALLOWED_USERS` restricts access to listed Tailscale accounts.
- Security: wrong-password lockouts apply per Tailscale user, so someone else on the tailnet can no longer lock you out.
- Security: a hand-set access password must be at least 16 characters.
- Security: the Android app no longer includes its data or login cookie in cloud backups or device transfers.
- The issue report dialog explains where reports go and warns that GitHub issues are public.
- Added the MIT license.
- Images now show in conversations: screenshots the agent looked at appear under its work, and images you send stay after the reply. Tap an image to view it full size. Images load separately, so pages stay small.
- Conversations up to 160 MB are read directly from JCode's session files, which is faster and no longer reopens the session just to view it.
- New app icon, splash screen, and in-app logo (the old logo clipped the ›).
- Long attachment names no longer widen the message box.
- Rebuilt the interface: ChatGPT-style transcript with a collapsible "Worked" section per turn, bottom-sheet dialogs, and a cleaner composer.
- Large sessions open fast: paged history with "load earlier", condensed view for very large transcripts, and no more reconnect loops.
- The session list now shows the most recently active sessions first (the bridge returned an alphabetical slice, which surfaced old swarm workers), and sessions beyond it, including archived ones, can be opened.
- Enter inserts a new line on phones; the send button sends. Configurable in Settings.
- Added terminal commands: queue into a running turn, drop queued messages, compact, move tool to background, fork, clear, undo rewind, archive and restore, plan (todos), and file browsing and text search.
- Improved release checks and service recovery.
- Added automated release packaging with checksums, SBOM metadata, and a stable-release signing gate.
- Synchronized Android and iOS native version metadata with `package.json`.
- Hardened request limits, security headers, readiness reporting, and issue-report throttling.
- Added in-app issue reporting with redacted diagnostics and a local fallback.
- Added Capacitor Android and iOS project targets with native first-run workstation endpoint setup.
- Added credentialed native API support for the private HTTPS workstation endpoint.
- Added optional browser push notifications for permission requests and completed turns.
- Added release automation for downloadable Android alpha APKs.
- Added safe Markdown rendering for assistant replies.
- Grouped consecutive assistant messages into one response card.
- Kept tool output separate from assistant responses.
- Added mobile browser regression coverage.

## 0.1.7 - 2026-11-21

- Added activity filters for working and review sessions.
- Improved startup checks for the JCode bridge and Mobile service.
- Added clearer reconnecting and background activity states.

## 0.1.6 - 2026-11-21

- Added a mobile-first conversation layout.
- Added thinking, working, tool, review, done, and reconnecting states.
- Improved loading and empty states.

## 0.1.5 - 2026-11-21

- Added the `jcode-mobile service start|stop|status|restart` command.
- Reused the background service launcher for direct and npm commands.

## 0.1.4 - 2026-11-21

- Added one-command background startup for the JCode bridge and Mobile service.
- Added service status, stop, and restart commands.
- Added startup readiness checks.

## 0.1.3 - 2026-11-21

- Added session filters for all, connected, working, and review sessions.
- Added safer session switching and reconnect handling.
- Added expandable tool output cards.
- Added Android spacing and password visibility controls.

## 0.1.2 - 2026-11-21

- Separated saved, connected, working, and review session states.
- Added session activity observation where the installed bridge supports it.
- Preserved desktop clients when a mobile client switches sessions.

## 0.1.0

- Added the first private mobile dashboard for existing JCode sessions.
- Added session history, streaming replies, prompts, approvals, and session controls.
