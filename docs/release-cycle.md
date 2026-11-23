# Release cycle

This project uses version tags and GitHub Actions.

## Release source

Keep these values aligned:

- `package.json` contains the release version.
- `CHANGELOG.md` contains user-facing changes.
- A release tag uses the form `vMAJOR.MINOR.PATCH`.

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

`.github/workflows/release.yml` runs when a `vMAJOR.MINOR.PATCH` tag is pushed. It:

1. Installs the declared Node.js and npm dependencies.
2. Runs the normal project checks.
3. Confirms that the tag version matches `package.json`.
4. Creates a distributable npm package archive.
5. Creates a GitHub Release with generated notes and the package archive.

The workflow uses GitHub Actions permissions. No repository credential is stored in the project.

## Version rules

- Increase the major version for incompatible changes.
- Increase the minor version for new compatible features.
- Increase the patch version for compatible fixes and documentation changes.

Do not create a release tag until the matching source commit is on `main` and the CI workflow is green.
