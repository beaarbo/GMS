# GMS Android app

An APK that opens the live site full screen with its own icon: a Trusted Web Activity
(Chrome's app mode), built with Google's [Bubblewrap](https://github.com/GoogleChromeLabs/bubblewrap).
It's the same site, logins and data, so site updates reach the app at once; a new APK is
only needed when the app's name, icon, address or package changes.

- App name **GMS**, package `app.gms.android` (permanent: Android treats a new package as a new app).
- Opens `/official` on `https://gmstkd.org` (version 2; version 1 opened the Railway address), the address in `twa-manifest.json`.
- Icons are `public/icons/` (the red and blue disc), read from the live site when building.

## What lives here

| File | In git | What it is |
| --- | --- | --- |
| `twa-manifest.json` | yes | Bubblewrap's settings for the app |
| `gms.apk` | yes | the signed app, served to staff at `/official/app/gms.apk` |
| `assetlinks.json` | yes | served at `/.well-known/assetlinks.json`; proves the app and site belong together, so Android hides the address bar |
| `gms-release.keystore` | **never** | the signing key. Keep it, and its password, backed up somewhere safe: without them no update can replace the installed app |
| `signing-key.txt` | **never** | the signing key's password. Back it up with the keystore |
| Bubblewrap's generated Android project | no | rebuilt from `twa-manifest.json` |

## Build it

On the PC that built version 1, everything is in `C:\Users\User\gms-android-tools`: Bubblewrap
1.27.0, Temurin JDK 17.0.11 (64-bit) and the Android SDK, with `~/.bubblewrap/config.json`
pointing at them, and only the Android SDK licence accepted. The site must already serve
`public/manifest.webmanifest` and the icons, as Bubblewrap reads them from the live site.
The app needs Android 7.0 or newer (`minSdkVersion` 24, which its browser library requires).

From PowerShell, in this folder:

```powershell
$env:PATH = "$PWD;C:\Users\User\gms-android-tools\jdk-17.0.11+9\bin;$env:PATH"
$env:BUBBLEWRAP_KEYSTORE_PASSWORD = "<the password in signing-key.txt>"
$env:BUBBLEWRAP_KEY_PASSWORD = $env:BUBBLEWRAP_KEYSTORE_PASSWORD
C:\Users\User\gms-android-tools\node_modules\.bin\bubblewrap.cmd update --skipVersionUpgrade
C:\Users\User\gms-android-tools\node_modules\.bin\bubblewrap.cmd build --skipPwaValidation
Copy-Item app-release-signed.apk gms.apk
```

The first line lets Windows find `gradlew.bat` here and Java's `jarsigner`. Bubblewrap prints
the passwords if signing fails, so don't share its output. `signing-key.txt` (gitignored)
holds the password; `assetlinks.json` holds the key's SHA-256 fingerprint (also in
`twa-manifest.json` under `fingerprints`), and only changes if the key does.

Commit `gms.apk` (and `assetlinks.json` if it changed) and push. Once the live site has the new file (on the home server: `git pull` in `C:\gms`),
staff download the app from **Android app** in the site's footer (`/official/app`).

For a new version, raise `appVersionCode` (and `appVersion`, the name shown) in
`twa-manifest.json`, then build again with the same keystore.
