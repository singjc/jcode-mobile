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
4. Builds an installable **unsigned Android debug APK** for private device testing when the tag is alpha/beta. This behavior remains unchanged.
5. Creates a distributable npm package archive, CycloneDX SBOM, SHA-256 checksum file, and release metadata.
6. Verifies every generated artifact with `sha256sum --check` before publishing the GitHub Release.

Alpha builds use the current package version with an alpha suffix. For example, after the matching commit is on `main` and CI is green:

```bash
git tag v0.1.8-alpha.1
git push origin v0.1.8-alpha.1
```

The tag starts the release job and publishes a GitHub pre-release with the Android debug APK.

## Production release gate

Stable tags use separate protected `production-signing` and `ios-production` GitHub Environments. The Android job requires the signing secrets below, builds both an AAB and APK, and verifies the APK with `apksigner`. The iOS job requires its signing assets, imports them into an ephemeral keychain, archives the app, and uploads to TestFlight when the App Store Connect credentials are configured. A stable tag must not be used until both environments are configured and approved.

## Required protected secrets

Create these as **environment secrets**, not repository secrets:

### `production-signing`

- `ANDROID_KEYSTORE_BASE64`: base64-encoded production `.jks` or `.keystore` file.
- `ANDROID_KEYSTORE_PASSWORD`: keystore password.
- `ANDROID_KEY_ALIAS`: signing key alias.
- `ANDROID_KEY_PASSWORD`: signing key password.

### `ios-production`

- `IOS_CERTIFICATE_BASE64`: base64-encoded distribution certificate (`.p12`).
- `IOS_CERTIFICATE_PASSWORD`: password for the distribution certificate.
- `IOS_PROVISIONING_PROFILE_BASE64`: base64-encoded App Store provisioning profile.
- `IOS_KEYCHAIN_PASSWORD`: temporary keychain password used by the eventual import step.
- `IOS_TEAM_ID`: Apple Developer Team ID.
- `APP_STORE_CONNECT_API_KEY_BASE64`: base64-encoded App Store Connect API key (`.p8`).
- `APP_STORE_CONNECT_API_KEY_ID`: App Store Connect API key ID.
- `APP_STORE_CONNECT_ISSUER_ID`: App Store Connect issuer ID.

No credentials are committed to this repository. The Android Gradle configuration only applies release signing when all Android values are present and the keystore file exists. Debug and alpha builds do not require any of these secrets.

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
