# Macaron

Android development, made sweet. One command line tool, and one typed API, for devices, emulators, builds, apps, logs, signing and
Google Play.

```bash
npm install --global @sugarcoat.sh/macaron      # needs Node.js 24 or newer

macaron setup                                   # installs what is missing: JDK, Android SDK, emulator
macaron emulator create pixel-9 --profile pixel_9
macaron run --emulator pixel-9                  # builds the app in this directory, installs and launches it
macaron logs --app com.example.app --follow
```

[Getting started](https://github.com/sugarcoat-sh/Macaron/blob/main/docs/getting-started.md) ·
[Commands](https://github.com/sugarcoat-sh/Macaron/blob/main/docs/cli.md) ·
[API](https://github.com/sugarcoat-sh/Macaron/blob/main/docs/api.md) ·
[Coding agents](https://github.com/sugarcoat-sh/Macaron/blob/main/docs/agents.md)
