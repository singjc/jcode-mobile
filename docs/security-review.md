# Security review checklist

Complete this review before any public store release. Link evidence to the release issue and record the reviewer and date.

## Threat model

- [ ] Define who can reach the workstation endpoint and confirm it is private by default.
- [ ] Treat the Mobile password as access to JCode tool execution.
- [ ] Confirm the bridge never accepts unauthenticated Mobile requests.
- [ ] Confirm logs, diagnostics, issue reports, cookies, tokens, and uploaded files do not expose secrets.
- [ ] Confirm attachments cannot escape the selected session workspace.
- [ ] Confirm browser CORS is limited to the native origins that require it.
- [ ] Confirm state-changing requests have authentication and same-origin or native-origin checks.

## Application review

- [ ] Review authentication, session issuance, logout, revocation, expiry, and password rotation.
- [ ] Review login, report, upload, prompt, and stream rate limits.
- [ ] Review all routes for authorization and session ID validation.
- [ ] Review CSP, security headers, cache policy, and error messages.
- [ ] Review dependency audit and generated SBOM.
- [ ] Run secret scanning on the repository and release artifacts.
- [ ] Run a DAST baseline scan against an isolated test server.

## Native app review

- [ ] Verify Android signing certificate and upgrade path from the previous signed build.
- [ ] Verify iOS bundle identifier, provisioning profile, distribution certificate, and TestFlight upload.
- [ ] Review permissions, exported activities, URL handlers, and WebView navigation.
- [ ] Scan the signed Android and iOS artifacts with the selected mobile security tooling.
- [ ] Confirm no debug endpoints, test passwords, development certificates, or private URLs are packaged.

## Operational review

- [ ] Confirm backup and recovery steps for the workstation configuration.
- [ ] Confirm key rotation and revocation procedures.
- [ ] Confirm a rollback build is available.
- [ ] Confirm support and vulnerability-reporting channels.
- [ ] Confirm staged rollout, crash monitoring, and stop-the-rollout owner.

## Sign-off

- Reviewer:
- Date:
- Release tag:
- Open security issues:
- Decision: `blocked` / `private beta` / `staged rollout` / `approved`
