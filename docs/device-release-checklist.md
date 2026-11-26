# Physical device release checklist

Use this checklist for every beta or production candidate. Record the build tag, device model, OS version, tester, and result in the release issue.

## Required matrix

- Android: current Pixel, Samsung device, and the oldest supported Android version.
- iOS: current iPhone and the oldest supported iOS version.
- Browser fallback: Android Chrome and iOS Home Screen web app.

## Connectivity and lifecycle

- [ ] First-run workstation address setup succeeds.
- [ ] Saved workstation address survives app restart.
- [ ] Change and forget workstation address work.
- [ ] Login, logout, and re-login work.
- [ ] Wi-Fi to cellular transition recovers the session.
- [ ] Tailscale disconnect and reconnect show a useful error and recover.
- [ ] Screen lock, app backgrounding, and app resume recover the stream.
- [ ] Android system back and iOS swipe-back stay inside app navigation.
- [ ] A service restart does not corrupt the saved address or session state.

## Core workflows

- [ ] Session list loads and refreshes.
- [ ] Recent history and Markdown render correctly.
- [ ] A prompt streams to completion.
- [ ] Cancel works.
- [ ] Tool approval allow and deny work.
- [ ] Model, provider, account, and effort controls work when reported by the bridge.
- [ ] Image and file attachments work from the expected mobile pickers.
- [ ] Background and completed activity states are understandable.
- [ ] Browser notifications are opt-in and can be disabled.
- [ ] Report an issue submits redacted diagnostics or gives a safe local fallback.

## Accessibility and device behavior

- [ ] Text remains readable at the device default and largest practical text size.
- [ ] TalkBack and VoiceOver can reach every control and modal.
- [ ] Keyboard does not cover the active field or send button.
- [ ] Portrait rotation does not lose the current task.
- [ ] Offline and bridge-unavailable states explain what to do next.
- [ ] No credentials or private workstation paths appear in screenshots or logs.

## Android closed testing

For a Google Play personal developer account created after November 13, 2023, use Play Console closed testing with at least 12 opted-in testers continuously for 14 days before requesting production access. Record the Play Console policy result in the release issue rather than treating a local APK install as store readiness.

## Sign-off

A release is ready for staged rollout only when every required device row is green, failures have linked issues, and two people have reviewed the release notes and rollback plan.
