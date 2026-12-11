# Contributing to SweetDeck

Thanks for helping. SweetDeck is a small project with one maintainer, so
focused issues and small pull requests get reviewed fastest.

## Reporting a problem

* **A site looks wrong or a column broke** (sidebar back, ads showing, a
  page blank): open a *Site broke* issue. Include the platform, whether the
  column is on the desktop or phone site (the 🖥/📱 button), and the *Site
  rules* line from the 🛡 button's tooltip, which says which rule set is in
  force.
* **A crosspost failed**: include the error the Posts dialog shows for that
  target. Starting the app with `SWEETDECK_SHOW_POSTER=1` shows the hidden
  poster window so you can watch where it stops; see
  [docs/CROSSPOST.md](docs/CROSSPOST.md#debugging-a-failing-target).
* **Anything else**: open a *Bug report* with your OS, the SweetDeck
  version (the version button in the top bar) and steps to reproduce.

Never paste cookies, session files or anything from the app's data
directory into an issue: they log in as you. Screenshots of your timeline
may show other people's posts; crop them to what matters.

Security problems go through [SECURITY.md](SECURITY.md), not public issues.

## Building

Follow *Requirements* and *Quick start* in the [README](README.md):

```bash
npm install
npm run setup      # git hooks
npm run app:dev
```

Before you open a pull request, run what CI runs:

```bash
npm run build
cd src-tauri && cargo clippy -- -D warnings && cargo test
```

## Where things live

* **Site-stripping rules**: `src-tauri/injections/<platform>.css` and
  `.js`. Read [docs/INJECTIONS.md](docs/INJECTIONS.md) first, especially
  *Writing / fixing a rule*: prefer `data-testid` and ARIA selectors, never
  generated class names, never hide the site's own navigation or its login
  form. Say in the pull request which page you checked (timeline, profile,
  logged-out page) and on which site version.
* **Crossposting recipes**: `src-tauri/injections/poster.js` and
  `remover.js`; see [docs/CROSSPOST.md](docs/CROSSPOST.md).
* **Ad blocking**: the bundled EasyList and EasyPrivacy in
  `src-tauri/adblock/`. Don't edit the lists; `scripts/update-filters.sh`
  refreshes them. See [docs/ADBLOCK.md](docs/ADBLOCK.md).
* **Shell UI**: `src/`, vanilla TypeScript and CSS. No frameworks and no
  CSS frameworks, please.
* **Backend**: `src-tauri/src/`, Tauri v2. IPC commands are `async`, and
  only the shell webview may call them: column webviews run the sites' own
  code and must never get a capability.
* **Architecture overview**: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## Pull requests

* One change per pull request, with a short description of what it fixes
  and how you checked it (platform, OS).
* If you add, remove or upgrade a dependency, run
  `scripts/third-party-notices.sh` (it needs
  `cargo install cargo-about --locked --features cli --version 0.9.3`) and
  commit the updated `src-tauri/THIRD-PARTY-NOTICES.md`. CI fails when it is
  stale.
* Commit under your own name and email. The hooks installed by `npm run
  setup` refuse bot identities and strip tool-generated attribution trailers
  from commit messages.
* Rule fixes reach installed copies through signed rule bundles, which only
  the maintainer can sign ([docs/RULES.md](docs/RULES.md)). A merged rule fix
  ships in the next bundle; you don't need to do anything for that.

By contributing you agree that your contribution is licensed under the
[MIT license](LICENSE), like the rest of the project, and you agree to follow
the [code of conduct](CODE_OF_CONDUCT.md).
