# FRICTION.md

A log of real friction we hit while building with cardano-init, ContractsLibrary and the generated stack. Every row is an incident that actually happened during the event. Times are hours after kickoff (H0 = 2026-12-10 12:00 UTC).

| When | Area | Expected | Actual | Workaround | Minutes lost | Issue |
|---|---|---|---|---|---|---|
| H9 | Aiken install (`aikup`) | `aikup install v1.1.24` completes | Failed with `error reading a body from connection / end of file` on a slow link. The binary landed in `~/.aiken/bin` but was not on `PATH` | Retried. Added `~/.aiken/bin` to `PATH` | 10 | — |
| H9 | cardano-init template versions | The template's `contracts-library-aiken` version matches the `@contracts-library/meshjs` version it ships with. The template comment says to bump them together | `on-chain/aiken.toml` pins `contracts-library-aiken` **v0.1.0**, while `off-chain/package.json` pins `@contracts-library/meshjs` **0.2.0** | Bumped the Aiken package to v0.2.0. Build and tests still green | 5 | — |
| H9 | Yaci DevKit first run (`just test` with `CARDANO_INIT_REQUIRE_DEVNET=1`) | Strict devnet test passes on a fresh machine | The ephemeral devnet did not become ready within the 150 s wait. On first `up`, Yaci DevKit 0.12.0 downloads cardano-node, Ogmios, Yaci Store and Yano (about 1.5 GB), which takes far longer than 150 s on a slow link. The failure only reads "timed out waiting for the devnet node and indexer" | Pre-warmed with a manual `yaci-devkit up --enable-yaci-store`. A hint in the timeout message ("first run downloads components; run `yaci-devkit up` once") would have saved the diagnosis | 30 | — |
| H9 | Yaci DevKit node download | An interrupted download resumes or retries | The cardano-node tarball download was cut off at 17 MB of 186 MB. Yaci logged `Error extracting cardano-nodenull` and then `cardno-node binary is not found` | Downloaded the release ourselves with `curl -C -` (resumable) | 20 | — |
| H9 | Yaci DevKit on macOS arm64 | Yaci picks the native arm64 cardano-node, which 11.0.1 publishes | The macos-arm64 Yaci build downloads `cardano-node-11.0.1-macos-amd64.tar.gz`. Without Rosetta installed, that binary cannot run | Installed the `macos-arm64` release binaries into `~/.yaci-cli/cardano-node/bin` by hand | 25 | — |
| H18 | cardano-node 11.0.1 macOS arm64 release | Release binaries run | `cardano-node --version` was killed by the OS (exit 137). `codesign -v` reports "invalid signature (code or signature have been modified)" | `codesign --force -s -` on the node binaries and bundled dylibs. After that the strict devnet gate passed | 15 | — |

## The blessed path we wished existed

- **Pre-downloading devnet components.** `cardano-init doctor` (or a devnet `Justfile` recipe) could pre-download the devnet components, verify that the node binary executes on this architecture, and report how long the first `up` will take.
- **Aligned library versions.** The template could pin matching `contracts-library-aiken` and `@contracts-library/meshjs` versions.
