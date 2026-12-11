# Security policy

## Reporting a vulnerability

Please report security problems privately through GitHub: on the
repository's **Security** tab, choose **Report a vulnerability**. Don't open a
public issue or pull request for them.

Include what an attacker can do, the steps or a proof of concept, and the
SweetDeck version and OS. You will get a reply within a week. Fixes are
released as soon as they are ready, and the advisory is published after
users have had a chance to update. Tell us whether you'd like to be credited.

Only the latest release is supported.

## What counts

SweetDeck runs other people's websites, logged in as you, next to its own
code. The things we most want to hear about:

* A column webview (the sites' own pages) reaching a Tauri command, the
  shell, another column's session or local files.
* The rule-bundle or app-update path accepting anything not signed with the
  keys compiled into the app (see the threat model in
  [docs/RULES.md](docs/RULES.md)), or downgrading to an older bundle.
* Session data (cookies, local storage) leaking outside the app's data
  directory or to another column.
* The crossposting or delete automation acting on a post, account or site
  the user did not choose.

Out of scope: the sites themselves (report those to X, Meta, LinkedIn or
TikTok), a site's terms of service, and anything that needs an attacker who
already controls your user account on the machine.
