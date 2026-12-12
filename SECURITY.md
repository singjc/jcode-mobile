# Security policy

## Supported versions

Security fixes are applied to the latest commit on `main` and the latest published release. Alpha builds are for private testing and are not supported as production deployments.

## Reporting a vulnerability

Do not open a public GitHub issue for a security vulnerability. Send a report to the repository maintainers through a private GitHub security advisory or the private contact listed in the repository profile. Include:

- affected commit, tag, or build,
- reproducible steps,
- impact and likely attack conditions,
- logs or screenshots with credentials and private workstation paths removed.

The in-app **Report an issue** action is for normal product bugs. It is not a secure channel for vulnerability reports.

## Security boundaries

JCode Mobile is a local service for a workstation running JCode. The supported deployment boundary is a trusted private network, normally Tailscale Serve. Do not expose the service through a public reverse proxy or Tailscale Funnel without a separate security review.

Requests that arrive through a proxy must carry a Tailscale Serve identity (`Tailscale-User-Login`), and can be restricted to listed accounts with `JCODE_MOBILE_ALLOWED_USERS`. Anonymous proxied traffic, such as Funnel, is refused.

An authenticated user can view sessions and submit prompts to the JCode bridge. Because JCode may run tools on the workstation, access to the Mobile password must be treated as access to the workstation's JCode capabilities.

## Release security controls

- Keep Android signing keys and Apple distribution credentials outside the repository.
- Use protected GitHub environments and required reviewers for stable releases.
- Keep the always-on npm audit job and CodeQL analysis green. Dependabot alerts, security updates, secret scanning, and push protection are enabled on the repository.
- Verify release checksums and review the generated SBOM.
- Test upgrades from the previous signed build before staged rollout.
- Rotate or revoke credentials immediately if they may have been exposed.
