# Staged rollout plan

JCode Mobile should not move directly from an alpha APK to a full public rollout.

## Gates

1. **Private alpha:** signed or clearly marked test build, isolated workstation, maintainer testing.
2. **Closed beta:** Play closed testing and TestFlight, physical-device checklist complete, no unresolved release-blocking issues.
3. **Security sign-off:** `docs/security-review.md` completed by two reviewers, release artifacts checked, rollback build retained.
4. **Staged public rollout:** publish to a small percentage or limited countries first, monitor feedback and crashes, then expand.
5. **Full rollout:** only after the stop-the-rollout owner confirms the observation window is clean.

## Rollback

- Keep the previous signed Android App Bundle and iOS archive available.
- Record the previous known-good version in the release issue.
- Pause the Play staged rollout or App Store phased release before investigating a new failure.
- Do not reuse a compromised signing key. Revoke and replace credentials through the platform owner process.
- Keep the workstation service private while investigating a client release problem.

## Evidence to attach

- CI and native workflow URLs.
- Device checklist with model, OS, build, tester, and result.
- Android signing certificate fingerprint and upgrade result.
- TestFlight build number and tester feedback summary.
- Dependency audit, SBOM, checksum verification, and security review decision.
