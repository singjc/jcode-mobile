# Release cycle

This project uses version tags and GitHub Actions.

## Release source

Keep these values aligned:

- `package.json` contains the release version.
- `CHANGELOG.md` contains user-facing changes.
- A release tag uses the form `vMAJOR.MINOR.PATCH`.
- An alpha tag uses the form `vMAJOR.MINOR.PATCH-alpha.N`.

There is no published release until a version tag is pushed.

## Release steps

1. Make sure the change is complete on `main`.
2. Make sure GitHub Actions is green.
3. Update the version in `package.json`.
4. Move the items under `Unreleased` in `CHANGELOG.md` to the new version section.
5. Run the local checks:

   ```bash
   npm ci
   npm run check
   ```

6. Commit the version and changelog update.
7. Create and push the matching tag:

   ```bash
   git tag vMAJOR.MINOR.PATCH
   git push origin vMAJOR.MINOR.PATCH
   ```

## Automated release job

`.github/workflows/release.yml` runs when a version tag is pushed. It:

1. Installs the declared Node.js and npm dependencies.
2. Runs the normal project checks.
3. Confirms that the base tag version matches `package.json`.
4. Blocks stable tags because the current workflow only builds an unsigned debug APK.
5. Builds an installable **unsigned Android debug APK** for private device testing. This is not a production release.
6. Creates a distributable npm package archive, CycloneDX SBOM, SHA-256 checksum file, and release metadata.
7. Verifies every generated artifact with `sha256sum --check` before publishing the GitHub Release.

Alpha builds use the current package version with an alpha suffix. For example, after the matching commit is on `main` and CI is green:

```bash
git tag v0.1.8-alpha.1
git push origin v0.1.8-alpha.1
```

The tag starts the release job and publishes a GitHub pre-release with the Android debug APK.

## Production release gate

The current workflow does not create a production-signed Android APK. A stable tag such as `v0.1.8` fails before building, by design. Before allowing stable tags, maintainers must add and review a protected signing build that uses secrets or an external signing service, verifies the APK with `apksigner`, tests installation and upgrades from the previous production version, and publishes only the signed artifact. Until those controls exist, use only hyphenated alpha or beta tags.

For local validation of an alpha artifact:

```bash
npm ci
npm run check
npm run native:version
npx cap sync android
./android/gradlew -p android assembleDebug --no-daemon
```

Do not distribute the resulting debug APK publicly. The release's `SHA256SUMS.txt` verifies download integrity, while the SBOM and release metadata support dependency and provenance review.

`npm run native:version` keeps the Android `versionCode` and iOS marketing/build versions aligned with the package version. The command is idempotent and is run automatically by the native CI and release workflows.

The workflow uses GitHub Actions permissions. No repository credential is stored in the project.

## Version rules

- Increase the major version for incompatible changes.
- Increase the minor version for new compatible features.
- Increase the patch version for compatible fixes and documentation changes.

Do not create a release tag until the matching source commit is on `main` and the CI workflow is green.
