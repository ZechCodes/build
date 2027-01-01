# Secure transport provenance

Source: `ZechCodes/build-secure-transport` at `4bce3aacebd66a9674aaa96c6ec0d97ab4bcd793`.
This is the historical import source, not the active maintenance repository.
Build owns the in-tree JS/Python work and the existing Rust implementation.
The original pinned clone in the app recipe was removed; app/QA images and CI
now use the Build checkout, with the cutover landed at
`eaf01df8d2ed3e0ef252edbcc38124d14bf2de0f`.

Import only regular tracked blobs through `scripts/transport_import.py import`.
Working-tree bytes, symlinks and directories are never copied from the sibling.

## Explicit import allowlist and SHA-256

Each upstream path maps to `transport/<path>`. Source SHA records the original
pinned blob. Current SHA includes the reviewed Build amendments below.
The checker pins both versions of `js/src/index.js` explicitly. Python runtime
sources, LICENSE.md and the language READMEs retain their original bytes.
`js/README.md` and `python/README.md` are imported, do not edit here; current
ownership/setup is in [README.md](README.md).

| Upstream path | Source SHA-256 | Current SHA-256 |
| --- | --- | --- |
| `E2E-MVP.md` | `984ddc9c7582a6340b073274602d03f3e50a889d2ae8deb42de9f3b7d4e35c38` | `c606c628deff57f5b357292f157e9e5559a84b490838c0522e57e7b285a22574` |
| `LICENSE.md` | `964cd7fcc4be51375162c2bbcf1b814e264d6477a24469530e73e1b113e616f2` | `964cd7fcc4be51375162c2bbcf1b814e264d6477a24469530e73e1b113e616f2` |
| `README.md` | `4794e30bbf5b744b5b05f1186cdd804185cc6fc673f6ec3d8fd4804f39e6d54e` | `d4a05b0ab95167329cee73067e5f5e0a13a13818a6fc54605174c48513fb46d4` |
| `js/README.md` | `5cc959b5d8fe9a31cb273a18eca62840debb441b4294680c0a878c955e0a75b1` | `5cc959b5d8fe9a31cb273a18eca62840debb441b4294680c0a878c955e0a75b1` |
| `js/package-lock.json` | `fe06ddb52117f0767fba5e613167a446a13879ff07bfd5417a4c317dd3ebba5f` | `709c8ce1b4e4b13507a87cb8df4c5dba046f15122a530adaed73eda1bb074b21` |
| `js/package.json` | `17ad3fb3cf0874c4c640295620113ad167741ce1d9a910f5d7519492c85a4208` | `1127b2e9fbcf1314c5908b9ce6d82c0f0394044c73d5dc9646926226b3984dd1` |
| `js/src/index.js` | `55f85d864691aa4915a32876ff1511af2d24083adeba744d9935a834b64dc443` | `42ff0c80c8432853a364af2188452e87e3665404da1a419387206053edc23a1b` |
| `js/test/index.test.js` | `5dfd2c9fbe0a6eec6edb625821a2c350513e0e940d6c5177d2bb6404b8954ef4` | `0f58e2b842f4a6fbb727107c1c9bb28ba53a911dba0c5210514551060fc2836f` |
| `python/README.md` | `d7f6e12fd9feb8e7472c1cd013c91eedbe3a894401309eee407689ece0d9e8fd` | `d7f6e12fd9feb8e7472c1cd013c91eedbe3a894401309eee407689ece0d9e8fd` |
| `python/pyproject.toml` | `e7ad92d3d1bcf82ee7176b9d9a23568be303fdb5d1fa9e68ae26f70082e888a6` | `25066f60497ba6f2c889199c9cfa8d3c15931609e4cc7da981ccbc39b40e3202` |
| `python/src/build_secure_transport/__init__.py` | `0cc488cf4f82833d6fe7547773eed70f3f9b1281b73f155b70141ac7817c3a19` | `0cc488cf4f82833d6fe7547773eed70f3f9b1281b73f155b70141ac7817c3a19` |
| `python/src/build_secure_transport/_protocol.py` | `9e0e177ac186a41f65c2169ea328b94a397a46a1f0c1359ce2110666dc7015ed` | `9e0e177ac186a41f65c2169ea328b94a397a46a1f0c1359ce2110666dc7015ed` |
| `python/src/build_secure_transport/device.py` | `6bfef20825ee35e7294ed80d53b944c14869724f39d89905a8418c8beada635b` | `6bfef20825ee35e7294ed80d53b944c14869724f39d89905a8418c8beada635b` |
| `python/src/build_secure_transport/exceptions.py` | `2ca01dce41552dc196c65f76f488f7a8f748d9f8419fd26b156a31f154c63548` | `2ca01dce41552dc196c65f76f488f7a8f748d9f8419fd26b156a31f154c63548` |
| `python/tests/interop_helper.py` | `828b973fe961fd1d07fb77935407df8d75f51874d2e6440bbb4308501f668b8b` | `828b973fe961fd1d07fb77935407df8d75f51874d2e6440bbb4308501f668b8b` |
| `python/tests/test_device.py` | `27a275599f0888af302667848df76d5e6ee2b712ab357acf6c110740d66dd24c` | `59dec4f851e1d2b43bfc43e9f286c3ed0187b703cf9cb2475f3a6104682f079d` |
| `python/uv.lock` | `800e16b959c20ba90bd4341f44bf1ef3671233c9edab2fee8584f21f83cec97d` | `800e16b959c20ba90bd4341f44bf1ef3671233c9edab2fee8584f21f83cec97d` |

## Exclusions

Tracked files omitted at the pinned commit:

- `.gitignore`
- `python/build/lib/build_secure_transport/__init__.py`
- `python/build/lib/build_secure_transport/_protocol.py`
- `python/build/lib/build_secure_transport/device.py`
- `python/build/lib/build_secure_transport/exceptions.py`
- `python/src/build_secure_transport.egg-info/PKG-INFO`
- `python/src/build_secure_transport.egg-info/SOURCES.txt`
- `python/src/build_secure_transport.egg-info/dependency_links.txt`
- `python/src/build_secure_transport.egg-info/requires.txt`
- `python/src/build_secure_transport.egg-info/top_level.txt`

Also excluded regardless of checkout state: `.git/`, `.rift/`, `node_modules/`,
`.venv/`, caches, build artifacts and the untracked recursive
`build-secure-transport` symlink. Build's existing root ignores are retained.

## Amendments

The initial import commit `496716692caa3a711a7f627952d711adfa52ac73`
preserves all listed source bytes. Subsequent #575 amendments are separate:

- `README.md`: replace obsolete proprietary-product language with current
  topology, scoped licensing, import and local packaging instructions.
- `E2E-MVP.md`: prepend a historical-topology annotation; original body intact.
- `js/package.json`: add file-based license metadata and an explicit package
  contents allowlist. Name, version, exports, scripts and dependencies unchanged.
- `js/package-lock.json`: add only the root package license field. Resolved
  libsodium and libsodium-wrappers remain 0.7.16; integrity entries unchanged.
- `python/pyproject.toml`: add file-based license metadata, explicit license
  inclusion and disable implicit package data. Build/runtime requirements,
  package name/version and source discovery unchanged; `uv.lock` unchanged.

Added `js/LICENSE.md` and `python/LICENSE.md` are byte-identical copies of the
preserved `LICENSE.md`, for standalone artifacts. `python/MANIFEST.in` includes
the notice, lock and canonical tests, and prunes generated source/cache outputs.
The reviewed transport `.gitignore` adds artifact and environment exclusions;
it does not replace Build's root ignores. Local import/package checks and their
regression tests are Build-owned additions. Root README records the license
exception; it does not overwrite the AGPL root LICENSE or the existing Rust
transport's license scope.

### #753 CA incident documentation amendment

`README.md`: update the development toolchain instructions to Node 22.23.4
and uv 0.13.4 for the CA key incident. The original source digest is preserved;
the current digest records these reviewed documentation changes.

## #576 harness and compatibility amendments

- `js/test/index.test.js`: retain the same four cases and assertions; replace
  the transport-root `.venv/bin/python` assumption with the explicit frozen
  `js/testing/python.mjs` launcher. The default Python reference is in-tree;
  `BUILD_SECURE_TRANSPORT_PY` and `BST_UV` are deliberate test overrides.
- Rust's `bridge/tests/interop_python.rs` is a Build-owned harness amendment,
  independent of this upstream import. `bridge/src/transport.rs` stays unchanged.
- Added `compatibility/test_vectors.py`, JS vector consumers/generators and immutable non-secret `fixtures/v1.json`
  are test material, documented and hashed in `fixtures/README.md`/`SHA256SUMS`.
  They are not runtime package exports. The five original Python cases and
  original `interop_helper.py` remain byte-identical.
- The import checker now permits only the named test additions/amendment. In a
  Git checkout it enumerates tracked plus unignored files, excluding installed
  ignored environments; an exported tree is still inspected in full.
  Crypto/runtime source and notice drift remain errors.

Dependency manifests/locks are unchanged by #576, including resolved sodium
0.7.16, PyNaCl 1.6.2, cffi 2.0.0 and pycparser 3.0.

## #579 documentation amendment

`README.md` now records the completed one-checkout cutover, Build ownership and
private reporting destination, frozen development/tests, preserved language
README bytes, and the legacy repository boundary. Its source digest remains the
original pinned blob; only its current digest changes. No language README,
crypto, fixture, dependency, manifest, lock or license bytes change in #579.

## #612 tamper-test amendment

`python/tests/test_device.py`: make `test_decrypt_rejects_tamper` flip a bit in
the first decoded ciphertext byte and re-encode without padding. Replacing the
last base64 character could change only unused padding bits, leaving the
authenticated bytes unchanged and randomly failing the rejection assertion.
The other four Python cases are unchanged. The import checker explicitly
permits this test amendment; the original source digest is preserved and only
the current digest changes. Every other imported file, including crypto sources
and dependencies, stays byte-identical to the preceding Build baseline. The JS
suite has no corresponding last-character tamper pattern and is unchanged.

## #1003 Build-owned sealed upload entry amendment

`README.md` documents the Build-owned sealed secret upload helper, its bounded
versioned payload and ephemeral request handling. The imported `js/README.md`
remains byte-identical to its pinned baseline. The original root README source
digest is preserved; only its current digest records this documentation change.

`js/package.json` routes its root export through the Build-owned `src/build.js`
wrapper, which re-exports every original transport API and adds `sealSecretUpload`.
At #1003, `js/src/index.js` still matched the import pin. Later changes are
recorded under #982 below. The wrapper preserves the Node libsodium
loader fallback without changing the imported protocol or dependency resolution.
The package manifest keeps its original source digest and records only the
reviewed current digest for this entry-point amendment.

At #1003 the import checker added four Build-owned files:
`js/src/build.js`, `js/src/secretsUpload.js`, `js/test/secretsUpload.test.js` and
`js/testing/secrets-upload.mjs`. The package archive check requires both new
runtime files byte-for-byte alongside the recorded source and notices.

## #1099 environment secret grant amendment

`js/src/secretsUpload.js` accepts the strict environment grant variant alongside
Agent/Project grants, with no change to the envelope, padding or upload version.
Its Build-owned tests reject missing, empty and mixed scope selectors; the real
Rust opener tests consume environment uploads produced by the JS helper.
`README.md` documents that variant; only its current digest changes. No imported
crypto source or Python reference changes are needed for this upload helper.

## #1279 task-stage codec amendment

The Build-owned upload helper and tests accept the tagged task stage with a
matching Project grant. The root README documents the new codec shapes. Its
current digest records this amendment and the upstream source pin is retained.

## #1328 Build-owned edit codec pins

The reviewed edit codec adds `js/src/secretEdit.js` and its interoperability
fixtures. The wrapper, shared upload sealer and export tests record their
current Build-owned bytes. The npm archive includes all three Build-owned
runtime sources alongside the original transport entry point.

| Build-owned path | Current SHA-256 |
| --- | --- |
| `js/src/build.js` | `7484725ecdefe334918b74c488f55c85a7732520721c509bf2823ec5666caa86` |
| `js/src/secretEdit.js` | `87ce8e82f55520f7ab3b685aae5844abefadc819425bf82cd0e2d9206fa8eac9` |
| `js/src/secretsUpload.js` | `6a9d9636f019b31357a9b1d8335c205aef26453bc8d81fd0ee614f6a9d99a82d` |
| `js/test/connectionSetup.test.js` | `0249a8d53b686c0dea061fc46ac9ac683446e5b6eda39ae3a17cd258d57d4b2f` |
| `js/test/secretsUpload.test.js` | `64545e3110c9c46aee90607f37799ee414b51ae8ab3c78c7497dbc7c8bdb64fe` |
| `js/testing/secret-edit-context.json` | `3dc22c7e2213a8374ab16e441c262a2eb8a2b13d3cf76fe945cca3c4ac926a69` |
| `js/testing/secret-edit.mjs` | `4592986bf0fc80ab671b6a0dfc30404b9dad5115f4f3d89c7830b68d6771219f` |

## #982 JS transport and compatibility amendments

Three commits account for the difference between the imported and current
`js/src/index.js` blobs.

- `ba0d9f755` added raw session sealing and opening for WebRTC assets. The
  packet carries the nonce followed by the ciphertext. The new cross-language
  test in `js/test/index.test.js` checks both directions against Python.
- `ea97de6b4` added per-operation owner proof and sealed Direct HTTPS setup.
  The Build-owned `js/test/connectionSetup.test.js` checks the commitment,
  signature and binding of the reply to the request and bridge.
- `efe44ffef` exposed TURN renewal only for a sealed boolean true. Its
  `js/test/index.test.js` cases cover absent, string, false and true values.
  The captured session accept still yields the original result.

The current hashes also record the corrected description in `README.md` and
the comment in `js/src/build.js`. The original fixture bytes are unchanged.

## Maintenance and future imports

After the verified cutover, Build is the maintenance/audit source of truth.
Develop fixes here through normal task, branch, test and review gates; changes
are pinned by the Build commit. The old repository stays reachable and untouched
for provenance and rollback. It is not archived by this task, and no read-only
hosting status is asserted. #579’s task comment drafts a README pointer for
Zech to apply by hand; applying it is separately coordinated.

There is no automatic upstream sync or live clone in the build. If a future
change is imported from the legacy repository or another source, review it as
an explicit import: name the source and immutable commit, select canonical
tracked regular blobs, record source/current hashes and exclusions, preserve
license notices, and rerun package-content and old/new compatibility checks.
Reconcile the checker’s recorded pin/allowlists only within that separately
reviewed change; the current `import` operation reproduces the original pin
into a fresh destination and refuses existing source files. Do not rerun it
over maintained source. Keep baseline provenance distinguishable from later
maintenance, rather than replacing original hashes with current bytes.
