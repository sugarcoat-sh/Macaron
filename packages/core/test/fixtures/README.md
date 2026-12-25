# Fixtures

Captured on Linux on 2026-12-23 from platform-tools 37.0.3, emulator 37.3.10, command-line tools 24.0, build-tools
36.0.0 and an `android-30;default;x86_64` emulator with `e2e/fixture-app` installed. `packages.txt`, `getprop.txt`
and `dump-package.txt` are unedited. `logcat.txt` is an excerpt with two long kernel lines cut short.

`gradle-*.txt` and `junit-*.xml` come from `e2e/gradle-app` (Gradle 9.9.4, Android Gradle Plugin 9.5.3) with a mistake
put in on purpose. `sdkmanager-list.txt` is an excerpt from command-line tools 19.0, `android-sdk-list.txt` one from
24.0. `repository-cmdline-tools.xml` is an excerpt of Google's `repository2-3.xml`, and `adoptium.json` an answer of
api.adoptium.net.

`apksigner-*.txt` (build tools 36.0.0), `jarsigner-*.txt` and `keytool-list.txt` (OpenJDK 17) describe files signed with
throwaway keys. In the `tampered` ones a file was changed after signing, and in `jarsigner-added.txt` one was added.

`ui-settings.xml` is the main screen of the Settings app on an `android-35;default;x86_64` emulator.

`bundle-manifest.xml` is what bundletool 1.18.3 prints for an App Bundle of `e2e/gradle-app`. `play-api.json` holds the parts
of the Android Publisher API's discovery document that `play.ts` relies on. No answers of Google Play itself were captured:
the server in `play.test.ts` is written after the documentation.

`screen.h264` is what `screenrecord --output-format=h264 --size 288x624` sent while the Settings app was scrolled on the same emulator.
