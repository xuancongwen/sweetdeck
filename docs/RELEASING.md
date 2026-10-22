# Releasing SweetDeck for macOS

A distributable Mac build is a **universal** (Apple Silicon + Intel) `.app`
inside a `.dmg`, **code-signed with a Developer ID** certificate, **notarized**
by Apple and **stapled** with the notarization ticket. Anything less and
macOS 10.15+ refuses to open it on another Mac ("Apple could not verify
SweetDeck is free of malware").

Everything is driven by one script:

```bash
scripts/release-mac.sh                  # universal dmg, signed + notarized
scripts/release-mac.sh --arch aarch64   # Apple Silicon only (faster, for testing)
scripts/release-mac.sh --skip-notarize  # sign only
```

Output lands in `src-tauri/target/universal-apple-darwin/release/bundle/`:
`macos/SweetDeck.app` and `dmg/SweetDeck_<version>_universal.dmg`. The script
ends with the `codesign`, `stapler` and `spctl` verdicts; `spctl … accepted
source=Notarized Developer ID` is the line that means other Macs will open it.

## One-time setup

### 1. Rust targets

A universal binary is two builds glued with `lipo`, so the toolchain needs the
standard library for both targets. Homebrew's `rust` ships only the host
target; use a rustup toolchain:

```bash
rustup toolchain install stable-aarch64-apple-darwin
rustup target add x86_64-apple-darwin --toolchain stable-aarch64-apple-darwin
```

The script finds a toolchain that has both targets by itself (it checks the
`cargo` on `PATH` first, then every rustup toolchain) and pins it with
`RUSTUP_TOOLCHAIN` for the build only; your default toolchain is untouched.

### 2. Developer ID certificate

Membership in the Apple Developer Program (paid). In Xcode → Settings →
Accounts → *Manage Certificates…* create a **Developer ID Application**
certificate, or make it at <https://developer.apple.com/account/resources/certificates>.
Check it is in the login keychain:

```bash
security find-identity -v -p codesigning
#  1) … "Developer ID Application: Your Name (TEAMID)"
```

The script picks the single Developer ID Application identity it finds. With
more than one, or on a machine where the cert has a different name, set
`APPLE_SIGNING_IDENTITY` (below).

An *Apple Development* identity (free account) also signs, and is enough for
1Password's Universal Autofill on **your own** Mac (see README), but Gatekeeper
rejects it everywhere else.

### 3. Notarization credentials

Either an app-specific password for your Apple ID:

1. <https://account.apple.com> → Sign-In and Security → App-Specific Passwords → *Generate*.
2. Team ID: the 10-character code in the identity name above.

or an App Store Connect API key (Users and Access → Integrations → App Store
Connect API → *Team* key with the *Developer* role; download the `.p8` once).

Put them in `.env.release` in the repo root. It is gitignored (`.env.*`):

```bash
# .env.release
APPLE_SIGNING_IDENTITY="Developer ID Application: Your Name (TEAMID)"   # optional

# either
APPLE_ID="you@example.com"
APPLE_PASSWORD="abcd-efgh-ijkl-mnop"        # app-specific password
APPLE_TEAM_ID="TEAMID"
# or
APPLE_API_ISSUER="12345678-aaaa-bbbb-cccc-1234567890ab"
APPLE_API_KEY="ABC123DEF4"
APPLE_API_KEY_PATH="$HOME/.private_keys/AuthKey_ABC123DEF4.p8"
```

Keep the `.p12`/`.p8` and passwords out of the repo and out of shell history.

## What the script does

1. Loads `.env.release`, checks that `package.json`, `tauri.conf.json` and
   `Cargo.toml` agree on the version (the dmg is named after it).
2. Selects a toolchain with the needed targets.
3. Runs `tauri build --target universal-apple-darwin`. The Tauri CLI builds
   both halves, `lipo`s them, signs the `.app` with the hardened runtime,
   submits it to Apple's notary service, staples the ticket, builds the dmg
   and signs it. `src-tauri/tauri.macos.conf.json` is merged into
   `tauri.conf.json` on macOS and restricts the targets to `app` + `dmg`;
   `src-tauri/Info.plist` adds the camera/microphone/location usage strings
   the embedded sites may trigger (macOS kills an app that reaches for the
   camera without one).
4. Notarizes and staples the `.dmg` as well, so Gatekeeper is satisfied
   before the user even mounts it.
5. Verifies: `codesign --verify --deep --strict`, `stapler validate`,
   `spctl --assess` for the app and the dmg.

Notarization usually takes one to five minutes. If Apple rejects the upload,
`xcrun notarytool log <submission-id>` prints the reasons.

## Cutting a release

```bash
# bump the version in package.json, src-tauri/tauri.conf.json, src-tauri/Cargo.toml
npm run build && (cd src-tauri && cargo check)      # Cargo.lock picks up the version
git commit -am "Release 0.2.0"
git tag v0.2.0 && git push && git push --tags
```

Pushing a `v*` tag runs `.github/workflows/release-macos.yml`, which calls the
same script on a macOS runner and attaches the dmg to a **draft** GitHub
release. Publish the draft once you have opened the dmg on a clean Mac. Or
build locally with the script and upload the dmg by hand:

```bash
gh release create v0.2.0 --draft --title "SweetDeck v0.2.0" \
  src-tauri/target/universal-apple-darwin/release/bundle/dmg/SweetDeck_0.2.0_universal.dmg
```

### GitHub Actions secrets

Settings → Secrets and variables → Actions:

| Secret | Value |
| --- | --- |
| `APPLE_CERTIFICATE` | the Developer ID Application cert + private key as base64: Keychain Access → right-click the certificate → *Export…* as `.p12` with a password, then `base64 -i cert.p12 \| pbcopy` |
| `APPLE_CERTIFICATE_PASSWORD` | the `.p12` export password |
| `APPLE_SIGNING_IDENTITY` | `Developer ID Application: Your Name (TEAMID)` |
| `APPLE_ID` / `APPLE_PASSWORD` / `APPLE_TEAM_ID` | as in `.env.release` |

The Tauri CLI imports the certificate into a temporary keychain for the
duration of the build. The workflow has not run yet; the first tag push is
its test.

## Checking a build on another Mac

Download the dmg through a browser (so it carries the quarantine flag), open
it, drag SweetDeck to Applications and launch. No dialog beyond the standard
"downloaded from the internet, open?" means signing and notarization work.
To check without a second machine:

```bash
xattr -w com.apple.quarantine "0083;$(printf '%x' "$(date +%s)");Safari;" SweetDeck_0.1.0_universal.dmg
open SweetDeck_0.1.0_universal.dmg
```

## Notes

* **Developer ID, not App Store.** `Cargo.toml` enables Tauri's `devtools`
  feature so a column's inspector works in release builds; on macOS that uses
  private WebKit API, which Apple's notary service accepts but App Store
  review would not. Drop the feature before any App Store submission.
* **Minimum macOS** is 12.0 (`tauri.macos.conf.json`); per-column cookie jars
  need 14+ (see README). Both architectures are built with that deployment
  target.
* **Identifier** `com.samwen.sweetdeck` names the app's data folders under
  `~/Library/Application Support/`; changing it orphans users' logins and
  deck layout.
* **Updater**: not configured. Users download new versions by hand; adding
  `tauri-plugin-updater` later needs a signing key pair and the
  `createUpdaterArtifacts` bundle option.
