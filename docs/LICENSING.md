# SweetDeck Pro licensing (Polar)

SweetDeck is sold directly: the Mac and Linux builds are free, and
**SweetDeck Pro** unlocks exactly two things — posting to more than one
column at once (crossposting) and scheduling a post. Keys are sold through
[Polar](https://polar.sh), which is the merchant of record (it collects VAT /
sales tax and issues the receipts). The app never talks to anything but
Polar's public license-key endpoints; there is no SweetDeck server.

## What is gated

| Free | Pro |
| --- | --- |
| Columns, logins, ad & tracker blocking, reordering, site switching, Compose to **one** column **now**, Edit, Post again, Retry, Check targets, the Posts history | A post to **two or more** columns at once; a post with a **scheduled time** |

The gate is `license::require_pro` in `src-tauri/src/license.rs`, called from
the `create_post` command when the request names more than one distinct
target or carries a time. Compose mirrors it (`src/compose.ts`): on the free
tier a hint appears as soon as a second column is ticked or a time is set,
and Post now / Schedule open the Pro dialog over the draft instead of posting.
Posts already in the queue are sent regardless of the tier. To move the line,
change the condition in `create_post` and the matching one in Compose's
`submit`; nothing else knows about tiers.

## Polar setup (once)

1. Create an organization on Polar and note its **organization id** (a UUID,
   Settings → General). It is public: it is sent with every key check.
2. Create a product, e.g. *SweetDeck Pro*, one-time purchase. Add the
   **License Keys** benefit: a prefix such as `SWEETDECK`, an **activation
   limit** (3 lets one buyer run a laptop and a desktop; the dialog's
   *Remove from this computer* frees a slot), optional expiry for a
   subscription-style product.
3. Create a **checkout link** for the product; that is the URL behind *Buy
   SweetDeck Pro*.

Polar has a sandbox (`https://sandbox.polar.sh`, API at
`https://sandbox-api.polar.sh`) with its own organizations and test cards.

## Build-time configuration

The ids are compiled in with `option_env!`, so set them in the environment
of the build (the release script loads `.env.release`; `build.rs` tells
Cargo to rebuild when they change):

| Variable | Meaning | Default |
| --- | --- | --- |
| `SWEETDECK_POLAR_ORG_ID` | Polar organization id whose keys the build accepts | *(empty → keys cannot be checked)* |
| `SWEETDECK_CHECKOUT_URL` | Where *Buy SweetDeck Pro* opens the browser | *(empty → button hidden)* |
| `SWEETDECK_POLAR_API` | API base; set to the sandbox while testing | `https://api.polar.sh` |

```bash
# .env.release (gitignored) — alongside the Apple credentials
SWEETDECK_POLAR_ORG_ID="00000000-0000-0000-0000-000000000000"
SWEETDECK_CHECKOUT_URL="https://buy.polar.sh/polar_cl_…"
```

The GitHub release workflow reads the same two names from repository
**variables** (`vars.SWEETDECK_POLAR_ORG_ID`, `vars.SWEETDECK_CHECKOUT_URL`).

For a dev run against the sandbox:

```bash
SWEETDECK_POLAR_API=https://sandbox-api.polar.sh \
SWEETDECK_POLAR_ORG_ID=… SWEETDECK_CHECKOUT_URL=… npm run app:dev
```

Debug builds with no key stored run as Pro so development is not gated;
`SWEETDECK_LICENSE=free npm run app:dev` exercises the free tier and the
upsell. Release builds enforce the gate unconditionally.

## How a key is checked

Everything lives in `src-tauri/src/license.rs`.

* **Activate** (`POST /v1/customer-portal/license-keys/activate`): the key
  plus a label (`hostname (macOS)`) registers this computer as an
  activation. Keys without an activation limit answer 403; the app then
  validates the key bare. A 403 on a limited key means the slots are used
  up; the dialog says so.
* **Validate** (`…/validate`): re-run in the background 3 s after launch
  when the last check is older than a day, then hourly until it succeeds
  and daily after that. A success refreshes `license.json`; a 403/404 marks
  the key *invalid* (revoked, expired, activation removed) and drops the
  tier at once.
* **Offline**: while Polar cannot be reached, the last successful check
  keeps Pro on for **14 days** (`GRACE`); after that the state is *lapsed*
  and the tier is free until a check succeeds. The dialog shows the days
  left.
* **Deactivate** (`…/deactivate`): *Remove from this computer* releases the
  activation and deletes `license.json`. The local copy goes even when
  Polar is unreachable; the status then notes that the slot is still taken
  (it can be freed from the Polar customer portal).

`license.json` sits next to `deck.json` in the app config directory and
holds the key, the activation id, the masked key, the buyer's email, the
expiry and the timestamps. It is a convenience cache, not copy protection:
the gate is a business rule, not a security boundary.

## Shell

* Top bar: **★ Upgrade** (free) / **★ Pro** (licensed) opens the dialog.
* The dialog (`src/license.ts`, markup in `index.html`) shows the state,
  takes a key, and offers *Buy SweetDeck Pro*, *Re-check* and *Remove from
  this computer*.
* Compose always opens. On the free tier, Post now with several columns
  ticked, or Schedule, opens the Pro dialog over the draft with a one-line
  reason; the draft survives. The backend refuses the same two cases.

Status flows one way: Rust computes `LicenseStatus` (`get_license`, and the
`deck://license` event after every check) and the shell renders it.
