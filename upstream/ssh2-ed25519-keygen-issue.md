# `generateKeyPairSync('ed25519')` can emit a 31-byte public key that `utils.parseKey()` then rejects

**Status:** filed upstream as [mscdex/ssh2#1536](https://github.com/mscdex/ssh2/pull/1536) against `master` (`320c624`), carrying the patch in this directory unchanged; the branch is `emeraldjewels4-rgb/ssh2` `fix-ed25519-and-ec-bitstring` (`ccefa27`). [#1533](https://github.com/mscdex/ssh2/pull/1533) fixes the same ed25519 site in a different shape — it requires the BIT STRING to be 33 bytes — and leaves the identical `case 'ec'` loop in place, so #1536 covers both sites through one helper and either can land first. Keep this copy in step with whatever upstream merges.

## Summary

`utils.generateKeyPairSync('ed25519')` produces an OpenSSH key pair whose public key is occasionally **31 bytes instead of 32**, so the pair that was just generated fails `utils.parseKey()`, and `new Server({ hostKeys: [pair.private] })` throws `Cannot parse privateKey: Malformed OpenSSH private key`. Roughly **1 in 256** generated keys is affected, so anything that mints a host key or a throwaway test key at start-up fails intermittently — in CI that is a suite that goes red once every few hundred runs and passes on re-run.

The cause is in `lib/keygen.js`: the SubjectPublicKeyInfo BIT STRING is read and then **every leading `0x00` byte is stripped**, when only the single unused-bits octet that prefixes a BIT STRING is not key material. An ed25519 public key whose first byte happens to be `0x00` loses that byte too.

## Environment

- `ssh2` 1.17.0
- Node.js 24.22.x, Linux x64 (also seen on Windows CI runners)
- No options beyond defaults: `utils.generateKeyPairSync('ed25519')`

## Reproduce

```js
import ssh2 from 'ssh2';
const { utils, Server } = ssh2;

for (let i = 0; i < 4000; ++i) {
  const kp = utils.generateKeyPairSync('ed25519');
  if (utils.parseKey(kp.private) instanceof Error)
    console.log('bad at draw', i, String(utils.parseKey(kp.private)));
}
```

A complete script is in `repro-ed25519-keygen.mjs`; run it with `node repro-ed25519-keygen.mjs 4000`.

## Observed

Two independent runs of 4000 draws:

```
11 of 4000 generated ed25519 keys do not parse (0.28%)
21 of 4000 generated ed25519 keys do not parse (0.53%)
```

32 bad keys in 8000 draws, **0.40%** — the 1-in-256 (0.39%) rate implied by "the first byte of a 32-byte key is `0x00`". Each bad key reports:

```
private: Error: Malformed OpenSSH private key
public:  Error: Malformed OpenSSH public key
new Server({ hostKeys }): Error: Cannot parse privateKey: Malformed OpenSSH private key
declared public key length: 31 (the parser requires 32)
```

Both halves are affected, because both are built from the same truncated buffer, and the failure is loud at the point of use: the parser's own length check rejects it.

## Cause

`lib/keygen.js`, `parseDERs()`, `case 'ed25519'` (the same block appears in `case 'ec'`):

```js
let pubBin = reader.readString(Ber.BitString, true);
{
  // Remove leading zero bytes
  let i = 0;
  for (; i < pubBin.length && pubBin[i] === 0x00; ++i);
  if (i > 0)
    pubBin = pubBin.slice(i);
}
```

`reader.readString(Ber.BitString, true)` returns the BIT STRING **contents**, which are:

```
[ unused-bits count ][ key material ... ]
```

The unused-bits octet is `0x00` for every key type here, so exactly one byte must be dropped. The loop instead drops one byte *plus* every leading zero of the key material itself. For an ed25519 key the material is exactly 32 bytes; when byte 0 is `0x00` the result is 31 bytes, and `lib/protocol/keyParser.js` correctly refuses it (`edpub.length !== 32` → `Malformed OpenSSH private key`, and the public-key path the same).

The private half is then written as `private key + public key` with the short public key, giving a 63-byte private field, so the same length check rejects the private key too.

## Suggested fix

Strip exactly the unused-bits octet, and refuse anything that doesn't look like the BIT STRING we expect, so this cannot silently truncate again:

```js
function readPublicKeyBits(reader) {
  const bin = reader.readString(Ber.BitString, true);
  if (bin === undefined || bin.length < 2 || bin[0] !== 0x00)
    throw new Error('Unsupported public key BIT STRING');
  return bin.slice(1);
}
```

used at both call sites, plus a length assertion in the ed25519 branch:

```js
const pubBin = readPublicKeyBits(reader);
if (pubBin.length !== 32)
  throw new Error('Bad ED25519 public key');
```

A patch against 1.17.0 is attached as `ssh2-ed25519-keygen.patch` (`git apply -p1` from the package root, or `patch -p1`).

## Verification of the patch

Applied to 1.17.0, same machine, same script:

Re-measured later against `master` (`320c624`, 29 Nov 2026) with the same script: **36 of 8000** ed25519 draws failed on stock master (0.45%) and **0 of 8000** with the patch, with 0 pub/priv disagreements across 8000 patched draws; ecdsa 256/384/521 (100 each) and rsa 2048 (50) were unaffected on both sides.

| check | stock 1.17.0 | patched |
|---|---|---|
| 4000 `generateKeyPairSync('ed25519')` draws that fail `parseKey` | 11 and 21 in two runs (0.28%, 0.53%) | **0** |
| declared public-key length in 500 consecutive draws | 31 for the bad ones | **32, 500/500** |
| private and public halves carry the same key (`getPublicSSH()` comparison) | — | **200/200** |
| `ecdsa` 256 / 384 / 521, `rsa` 2048 — both halves parse | — | **25/25 each** |
| a real `Server`/`Client` ssh2 test suite (10 checks, upload over SFTP) | passes | **passes** |

## Note on the ECDSA branch

`case 'ec'` has the identical loop. It has not been seen to produce a short key because the first byte of an uncompressed EC point is `0x04`, never `0x00` — but the loop is wrong for the same reason, so the patch fixes both sites rather than only the ed25519 one. A compressed point (`0x02`/`0x03`) is likewise unaffected, so this is a latent bug there rather than an observable one.

## Workaround for anyone hitting this today

Generate the key pair with Node's own crypto and convert it, or retry generation until `utils.parseKey()` accepts the result:

```js
let kp;
do { kp = utils.generateKeyPairSync('ed25519'); }
while (utils.parseKey(kp.private) instanceof Error);
```

That is what the project this was found in did, before switching to an RSA fixture — the retry loop only hides the defect.
