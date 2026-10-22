# Ad and tracker blocking

SweetDeck ships a content blocker that applies to every column (and to the
hidden poster webviews used for crossposting). It is on by default and
toggled with the **🛡 Adblock** button in the top bar; the flag is persisted
in `deck.json` (`"adblock": true`).

## How it works

Both WebKit flavours SweetDeck runs on accept the same rule format — the JSON
used by Safari content-blocking extensions:

| Platform | API |
| --- | --- |
| macOS | `WKContentRuleListStore` compiles the JSON; the `WKContentRuleList` is added to each webview's `WKUserContentController`. |
| Linux | `WebKitUserContentFilterStore` compiles and caches the JSON under `<app-local-data>/adblock/`; the `WebKitUserContentFilter` is added to each webview's `WebKitUserContentManager`. The Rust `webkit2gtk` bindings do not wrap this API, so `src/adblock/linux.rs` calls `webkit2gtk-sys` directly. |

WebKit enforces the compiled rules in its network layer, before a request is
made. Nothing is proxied, no response is rewritten and no script runs in the
page for this — it is independent of the DOM-stripping injections in
`src-tauri/injections/`, which keep hiding the sites' own promoted posts
whether the blocker is on or off.

Pipeline (`src-tauri/src/adblock/mod.rs`):

1. `src-tauri/adblock/easylist.txt` and `easyprivacy.txt` are compiled into
   the binary with `include_str!` and reach the blocker through the rule set
   in force (`rules.rs`), which a signed rule bundle can replace
   ([RULES.md](RULES.md)). Lists are never fetched on their own.
2. When blocking is first needed (startup with the flag on, or the toggle),
   WebKit is asked on the main thread for a list with the identifier
   `sweetdeck-adblock-<hash of the sources + converter version>`. Every
   launch after the first finds it cached: the lookup is instant and nothing
   else happens. The rule count shown in the button's tooltip is read from
   `<app-local-data>/adblock/<identifier>.rules`, written when the list was
   compiled.
3. On a miss (first launch, or the bundled lists changed) a worker thread
   converts the ABP syntax to content-blocker JSON with Brave's
   [`adblock`](https://crates.io/crates/adblock) crate
   (`FilterSet::into_content_blocking`); ~110 k rules take over a second of
   CPU and ~140 MB at peak in a debug build, which is why it is not done on
   every launch. WebKit then compiles the JSON on the main thread (a few
   seconds, once per list version) and caches it.
4. `spawn_column` / the poster spawner call `adblock::attach` right after
   `add_child`. Both go through the webview's main-thread queue, so the list
   is attached before the page's sub-resources are requested.
5. The toggle (`set_adblock`) attaches or detaches the list on every column
   and reloads it. Webviews are never recreated, so sessions and scroll
   positions in other columns are untouched.

On the very first launch the columns are created only after step 3 finishes;
the shell shows its "Loading…" placeholders meanwhile and the top-bar button
pulses. Every later launch finds the cached list and starts immediately.

## What is blocked

Only the lists' **network** rules are converted (`RuleTypes::NetworkOnly`).
Generic cosmetic rules (`##.ad-banner` …) would be injected into every page
as one huge selector list for little gain on four sites that serve their ads
first-party, and leaving them out keeps the rule count well under WebKit's
150 000-rule limit. `$redirect`, `$csp`, `$removeparam`, scriptlets and
extended-CSS rules have no content-blocker equivalent and are skipped by the
converter.

The blocker cannot report what it blocked — WebKit does not expose that for
content rule lists — so the button only shows the rule count.

## Status and events

```
get_adblock  → { enabled, state: "idle"|"compiling"|"ready"|"failed", rules, lists, message? }
get_rules    → { version, bundledVersion, source, generated, url, checkedAt, error?, staleColumns }
set_adblock { enabled } → same shape (may still be "compiling")
event deck://adblock      → same shape, whenever the state changes
```

## Updating the lists

```bash
scripts/update-filters.sh     # fetches the current EasyList + EasyPrivacy
cargo build                   # the sources are compiled in
scripts/rules-pack.sh         # or ship them to installed copies as a signed bundle (RULES.md)
```

The compiled-list identifier includes a hash of the sources, so WebKit
recompiles automatically after an update. If the converter's output changes
without the sources changing, bump `FORMAT_VERSION` in `adblock/mod.rs`.

## Troubleshooting

* **Button shows a red 🛡** — compilation failed; hover for the message
  (also logged). Columns load unfiltered. The usual cause is a list that
  grew past the rule limit; trim it or drop one list from `LISTS`.
* **A site feature breaks** — toggle the blocker off and reload the column.
  If the culprit is one rule, add an exception line (`@@||host^$…`) to the
  bundled list.
* **Windows** has no content-blocker binding in this code base; the stub
  backend reports "not supported" and the toggle shows the failure.
