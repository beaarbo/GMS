# GMS Android app

An APK that opens the live site full screen with its own icon: a Trusted Web Activity
(Chrome's app mode), built with Google's [Bubblewrap](https://github.com/GoogleChromeLabs/bubblewrap).
It's the same site, logins and data, so site updates reach the app at once; a new APK is
only needed when the app's name, icon, address or package changes.

- App name **GMS**, package `app.gms.android` (permanent: Android treats a new package as a new app).
- Opens `/official` on `https://gms-demo-961e.up.railway.app`, the address in `twa-manifest.json`.
- Icons are `public/icons/` (the red and blue disc), read from the live site when building.

## What lives here

| File | In git | What it is |
| --- | --- | --- |
| `twa-manifest.json` | yes | Bubblewrap's settings for the app |
| `gms.apk` | yes | the signed app, served to staff at `/official/app/gms.apk` |
| `assetlinks.json` | yes | served at `/.well-known/assetlinks.json`; proves the app and site belong together, so Android hides the address bar |
| `gms-release.keystore` | **never** | the signing key. Keep it, and its password, backed up somewhere safe: without them no update can replace the installed app |
| Bubblewrap's generated Android project | no | rebuilt from `twa-manifest.json` |

## Build it

Needs Node, plus a JDK 17 and the Android SDK, which Bubblewrap offers to download the first
time (about 1 GB). The site must already serve `public/manifest.webmanifest` and the icons.

```
npm install -g @bubblewrap/cli
cd android
bubblewrap build
```

The first build asks for the keystore and key passwords (or set `BUBBLEWRAP_KEYSTORE_PASSWORD`
and `BUBBLEWRAP_KEY_PASSWORD`). It writes `app-release-signed.apk`: copy it to `gms.apk`. Then
write `assetlinks.json` with the key's SHA-256 fingerprint:

```
bubblewrap fingerprint generateAssetLinks
```

Commit `gms.apk` and `assetlinks.json` and push. Once Railway has redeployed, staff download
the app from **Android app** in the site's footer (`/official/app`).

For a new version, raise `appVersionCode` (and `appVersionName`) in `twa-manifest.json`,
then build again with the same keystore.
