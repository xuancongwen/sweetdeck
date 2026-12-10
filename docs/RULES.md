# Signed rule updates

The site-stripping injections (`src-tauri/injections/`) and the filter lists
(`src-tauri/adblock/`) are *rules*: data the sites invalidate whenever they
ship new markup. Every copy of the app carries a compiled-in set, and on top
of that it fetches a **signed rule bundle** from a URL we control, so a fix
is a data push instead of a notarized release.

## Bundle layout

```
<url>/manifest.json        {"format":1,"version":202610221234,"generated":"…","app":"^0.1.0","files":{…}}
<url>/manifest.json.sig    minisign signature of manifest.json, made by `tauri signer`
<url>/blobs/<sha256>       one file per entry in `files`, content-addressed
```

`files` maps each rule path (`injections/x.js`, `adblock/easylist.txt`, …)
to its sha256 and size. `version` is a UTC minute stamp (`YYYYMMDDHHMM`);
`app` is a semver requirement on the app version the bundle was authored
against.

## What the app does (`src-tauri/src/rules.rs`)

1. **Launch.** The bundle cached by an earlier launch is loaded from
   `<app-local-data>/rules/` if its signature verifies, it targets this app
   version and it is newer than the compiled-in copy (`src-tauri/rules.version`).
   Otherwise the compiled-in rules are used. A cache that fails verification
   is deleted.
2. **Check.** 20 s after launch, then once a day (and on `refresh_rules`),
   the app fetches `manifest.json` + `.sig`. The manifest must verify against
   the public key in `tauri.conf.json` (`plugins.rules.pubkey`), match the
   app version and announce a higher `version` than the one in use; anything
   else is logged and ignored. Missing blobs are fetched, each is checked
   against its sha256 and size, then the blobs are written, the manifest
   last, so a crash never leaves a manifest without its files.
3. **Switch.** The new set becomes current. Columns created from now on use
   it. A column that is still on the old set is **recreated on its next
   reload** (↻ in its header), keeping its page and login, because a
   webview's document-start script is fixed for its lifetime. When the filter
   lists changed, the content blocker recompiles them in the background while
   the old list stays attached (`adblock::refresh`).
4. **Floor.** If the server disappears, the app keeps the last verified
   bundle; if that is gone too, the compiled-in rules. A release that bundles
   newer rules than the cache supersedes the cache.

The adblock button's tooltip shows the rule version in force, where it came
from, when the last check ran and how many columns still run older rules.
That line is what a bug report should quote.

## Publishing a bundle

```bash
# once: the signing key, kept outside the repo (never commit it)
npx tauri signer generate -w ~/.tauri/sweetdeck-rules.key
# → put the printed public key into tauri.conf.json  plugins.rules.pubkey

# every time the rules change
scripts/update-filters.sh          # optional: fresh EasyList / EasyPrivacy
scripts/rules-pack.sh              # → rules-dist/, bumps src-tauri/rules.version
git add src-tauri/injections src-tauri/adblock src-tauri/rules.version && git commit -m "Rules: …"
scripts/publish-rules.sh         # packs and signs again, copies rules-dist/ into site/rules/,
                                 # commits it with src-tauri/rules.version, pushes master;
                                 # the Pages workflow puts it live at https://xuancongwen.github.io/sweetdeck/rules/
```

`rules-pack.sh` refuses to sign with a key whose public half differs from
`plugins.rules.pubkey`, since the app would reject the result. The key path
and password come from `RULES_SIGNING_KEY` / `RULES_KEY_PASSWORD`, also read
from `.env.release`.

Commit `src-tauri/rules.version` together with the rules: the next release
then compiles in the same version it publishes, so neither the cache nor the
binary supersedes the other by accident. `--app` sets the semver requirement
(default `^<current app version>`, so a bundle for 0.1.x is never picked up
by 0.2.0, whose poster protocol or runtime may differ).

### Trying a bundle before uploading it

```bash
python3 -m http.server 8765 -d rules-dist &
SWEETDECK_RULES_URL=http://localhost:8765/ npm run app:dev
```

`SWEETDECK_RULES_PUBKEY` likewise overrides the trusted key, for a bundle
signed with a scratch key. Set `RUST_LOG=sweetdeck_lib=debug` to see each
file fetched.

### Hosting

The bundle is committed in this repository under `site/rules/` and served
by GitHub Pages with the website (https://xuancongwen.github.io/sweetdeck/rules/; the Pages workflow deploys
`site/` on every push to master that touches it). Only signed output is
committed; the key never leaves the machine that signs. Pages caches for
about ten minutes, well inside the daily check.

`scripts/publish-rules.sh` runs only on master, refuses while the rule
sources have uncommitted changes (so every bundle matches a commit) and
commits the bundle together with `src-tauri/rules.version`.

Copies of 1.0.x fetch from the old host, casa.samwen.com/sweetdeck/rules/.
When that host goes away they keep their last verified bundle (see *Floor*
above) until they update to 1.1.0 or later, which the in-app updater offers.

## Threat model

* The URL is not trusted: everything it serves must verify against the key
  compiled into the app, and the files against the manifest's hashes. A
  compromised host can at most serve an old bundle (the app never goes back
  to a lower version) or nothing.
* The key is the product: whoever holds it can run script inside every
  user's logged-in sessions. Keep it off the repo and out of CI; a bundle
  is signed on the developer's machine.
* `app` requirements stop a bundle authored for a newer or older runtime
  (`common.js` ↔ `poster.rs` protocol) from loading into the wrong build.
