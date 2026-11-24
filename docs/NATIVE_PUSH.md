# Native push notifications (legacy)

Native push is no longer exposed by the JCode Mobile user-facing app. The supported notification path is browser Web Push through the private HTTPS workstation address. This document is retained as historical implementation notes for the abandoned Firebase/APNs path.

This legacy document describes the abandoned native push prototype. It is not part of the supported user-facing notification flow.

## What is implemented

- The native app asks for notification permission only when the user enables notifications.
- Android FCM and iOS APNs device tokens are registered with the local workstation bridge.
- Tokens are stored in the workstation configuration directory with restrictive file permissions.
- Review-needed and response-ready events can be delivered to registered native devices.
- Tapping a notification opens the associated JCode session.
- Disabling notifications unregisters the device token.

The workstation can register tokens without provider credentials, but this legacy path is no longer enabled by the shipped client.

## Android setup

1. Create or select a Firebase project.
2. Register an Android app with package ID `com.jcode.mobile`.
3. Download `google-services.json`.
4. Place it at `android/app/google-services.json` for local native builds. Do not commit this file unless it is intentionally safe to publish.
5. Run the Capacitor sync command and rebuild the app.

```bash
npm exec --yes --package=node@22 -- npx cap sync android
```

The public alpha APK does not contain a project-specific `google-services.json`, so Android native push remains unavailable in that APK until a custom Firebase-configured build is produced. The app now checks the workstation provider before invoking native registration and shows a setup message instead of attempting an unsafe registration.

Android 13 and newer require runtime notification permission. JCode Mobile requests this when the user enables notifications.

## iOS setup

1. Open the iOS project in Xcode.
2. Select the App target and add the **Push Notifications** capability.
3. Use an Apple development or distribution profile that includes push notifications.
4. Build and install the app on a real iOS device. The simulator is useful for UI checks, but APNs delivery requires a real device.
5. Sync the native project after dependency changes:

```bash
npm exec --yes --package=node@22 -- npx cap sync ios
```

The AppDelegate already forwards APNs registration callbacks to the Capacitor plugin. The push capability and signing configuration remain Xcode or Apple Developer settings and are not committed as secrets.

## Workstation provider configuration

Restart `jcode-mobile` after changing these values because provider configuration is loaded at service startup.

### Firebase Cloud Messaging

Use either an inline service account JSON value, a service account file path, or the standard Google credentials path:

```bash
export JCODE_MOBILE_FCM_SERVICE_ACCOUNT=/secure/path/jcode-mobile-fcm.json
# Or:
export GOOGLE_APPLICATION_CREDENTIALS=/secure/path/jcode-mobile-fcm.json
```

The service account needs permission to send Firebase Cloud Messaging messages for the project used by the Android app.

### Apple Push Notification service

Use an APNs authentication key and the identifiers for the iOS app:

```bash
export JCODE_MOBILE_APNS_KEY=/secure/path/AuthKey_ABC123.p8
export JCODE_MOBILE_APNS_KEY_ID=ABC123DEFG
export JCODE_MOBILE_APNS_TEAM_ID=TEAM123456
export JCODE_MOBILE_APNS_BUNDLE_ID=com.jcode.mobile
export JCODE_MOBILE_APNS_PRODUCTION=false
```

Use `false` for development or sandbox builds and `true` for App Store or TestFlight builds.

## Enable notifications in the app

Open the notification settings control in the native app and choose **Enable notifications**. The app registers the device with the workstation and reports whether the workstation has a configured provider.

The notification status endpoint is authenticated and available at `/api/push/native-status`. It reports registration count and whether Android or iOS delivery is configured without exposing tokens or credentials.

## Limitations

- Provider credentials are intentionally not included in the repository or CI.
- iOS push delivery requires a physical device and valid Apple signing configuration.
- Android delivery requires a matching Firebase project and `google-services.json` in the native app build.
- Native push is opt-in. Existing browser Web Push subscriptions are unaffected.
