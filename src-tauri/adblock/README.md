# Bundled filter lists

| File | Source | Licence |
| --- | --- | --- |
| `easylist.txt` | https://easylist.to/easylist/easylist.txt | GPLv3 / CC BY-SA 3.0 (dual) |
| `easyprivacy.txt` | https://easylist.to/easylist/easyprivacy.txt | GPLv3 / CC BY-SA 3.0 (dual) |

Both lists are © The EasyList authors, used under the Creative Commons
Attribution-ShareAlike 3.0 licence (https://easylist.to/pages/licence.html).
They are compiled into the binary unchanged (`include_str!` in
`src/adblock/mod.rs`) and converted to WebKit content-blocker rules at
runtime; SweetDeck never downloads filter lists.

Refresh them with `scripts/update-filters.sh` (the `! Version:` header line
shows the snapshot date). Only *network* rules are used; see
[docs/ADBLOCK.md](../../docs/ADBLOCK.md).
