## What this changes

<!-- One change per pull request. Link the issue it fixes, if any: "Fixes #123". -->

## How I checked it

<!-- OS, platform(s), desktop/phone site, which pages (timeline, profile, logged out). -->

- [ ] `npm run build`, `cargo clippy -- -D warnings` and `cargo test` pass
- [ ] Dependencies changed: ran `scripts/third-party-notices.sh` and committed `src-tauri/THIRD-PARTY-NOTICES.md`
- [ ] Site rules: no generated class names; the site's navigation and login form stay visible
