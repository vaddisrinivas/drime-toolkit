# Vault end-to-end encrypt/decrypt — spike findings

**Verdict: `vault.put` / `vault.get` are NOT shipped.** A full encrypt → upload → download
→ decrypt round-trip could not be verified, and the toolkit ships no stubs. This document
records what the scheme is, why a verified round-trip is blocked, and what it would take to
unblock it.

## What was shipped instead

The structural / metadata `vault.*` recipes, which need **no password and no plaintext**:
`vault.status`, `vault.create`, `vault.ls`, `vault.mv`, `vault.rm`. These operate on vault
metadata and **ciphertext references** only (ids, names, sizes, `iv`, `hash`). A plain API
token is sufficient for all of them. See `docs/recipes.md` → "Worked family: `vault.*`".

## The encryption scheme (from Drime's own documentation)

Source: Drime support, *"What is Vault?"* (<https://drime.cloud/support/vault/what-is-vault>)
and *"How Drime protects your data"*
(<https://drime.cloud/support/security-and-privacy/how-drime-protects-your-data>).

- **KDF:** `scrypt`, run **in the browser**, deriving the master key from the user's
  **Vault Pass** (password). Drime states it never receives the Vault Pass or the derived
  keys (zero-knowledge for vault contents).
- **File contents:** encrypted with **XSalsa20-Poly1305** in **64 KiB chunks**.
- **File / folder names:** encrypted with **AES-EME**.
- **Per-file keys:** each file gets its **own random key** (wrapped under the master key).

The API side (`spec/drime.openapi.yaml`, ~3408–3805; docs at
<https://docs.drime.cloud/api-reference/vault/>) exposes:

- `GET /vault` → `salt` (base64), `iv`, `check` (base64). The docs note only: *"The vault
  uses client-side encryption. The `salt` and `iv` are used to derive the encryption key
  from the user's password."* How `check` validates the derived key is **not stated**.
- `POST /vault/create` → documented body `{"password": "..."}`. The docs do **not** say
  whether the password is used client-side or sent to the server, which conflicts with the
  zero-knowledge claim above. Unresolved by the docs.
- `GET /vault/entries/download/{entryId}` → returns a `download_url` plus the per-entry
  `iv`. Ciphertext is fetched from the normal file-download endpoint.

## Why a verified round-trip is blocked

Ordered by how fundamental the blocker is:

1. **The ciphers are not WebCrypto primitives.** The project requires crypto via
   **WebCrypto** so it stays runtime-neutral (Node / browser / extension / Worker).
   WebCrypto offers AES-GCM/CBC/CTR, PBKDF2, HKDF, RSA and EC — but **not**
   XSalsa20-Poly1305 and **not** AES-EME. Nor does WebCrypto expose `scrypt`. Implementing
   the scheme would mean bundling libsodium (XSalsa20-Poly1305), a custom AES-EME
   (wide-block) construction, and a scrypt implementation — which abandons the
   WebCrypto-only constraint this spike was gated on.
2. **scrypt parameters are unpublished.** `N`, `r`, `p`, and the derived-key length are not
   in the docs or the spec. Without the exact cost parameters the derived key will not match
   the one the web client produced, so nothing it wrote can be decrypted (and vice-versa).
3. **The `check` validation algorithm is undocumented.** The task's go/no-go gate was
   "derive key, validate against stored `check`". The docs describe `check` as an
   "Encryption check value" with no construction (what plaintext is encrypted, with which
   key/nonce, to produce it). The validation step therefore cannot be implemented from
   published information.
4. **The chunk / per-file-key framing is undocumented.** 64 KiB chunking implies a
   per-chunk nonce discipline and a key-wrapping scheme for the per-file random keys; none
   of this (nonce derivation, chunk framing, AAD, key-wrap format) is published.
5. **`POST /vault/create`'s client-vs-server key setup is ambiguous.** The one documented
   field is a plaintext `password`, which does not match a client-derives-everything model.
   Until this is resolved, even bootstrapping a test vault with known crypto material is
   uncertain.

Any **one** of blockers 1–3 is sufficient to prevent a verified round-trip; all are present.

## What would unblock it

- Recover the scrypt parameters, the `check` construction, the chunk/nonce framing, and the
  per-file key-wrap format from the **Drime web client JS bundle** (e.g. via the
  `webapp-api-recon` flow against a logged-in account), against a **live vault with a known
  Vault Pass**.
- Decide to **relax the WebCrypto-only constraint** and depend on libsodium
  (XSalsa20-Poly1305) plus an AES-EME implementation, or get Drime to document/confirm the
  scheme.
- Then implement `vault.put` / `vault.get` with the passphrase read **only** from
  `DRIME_VAULT_PASSPHRASE` or an interactive prompt — **never logged, never written to
  disk, never placed in step logs** — and add a real round-trip parity test
  (derive key → validate against `check` → encrypt → upload → download → decrypt → assert
  bytes equal the original) before shipping.

Until all of that holds, `vault.put` / `vault.get` stay out.
