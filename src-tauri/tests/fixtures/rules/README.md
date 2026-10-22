Fixtures for `src/rules.rs` tests: a manifest signed with a throwaway
`tauri signer` key whose public half is `test.key.pub`. The private key was
discarded; this key is not the one the app trusts (`plugins.rules.pubkey` in
tauri.conf.json), so these files prove the verification code, nothing else.
