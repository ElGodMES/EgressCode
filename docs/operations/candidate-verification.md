# Immutable candidate verification

Candidate mode verifies one sealed Git commit for one team checklist item inside an operator
Windows guest. It never reads, runs, or rolls back the live checkout. A pass is reported only
after the receipt and every artifact are linked into the team store.

## Prerequisites

- Windows host with Hyper-V enabled and the Virtual Machine Management Service (`vmms`)
  running. Check with `Get-Service vmms` and `Get-VMHost` from an elevated Windows PowerShell.
- Operator-owned local NTFS paths for the work root, image root, credential file, supervisor
  script (`candidateHyperVHost.ps1`), and guest helper (`candidateGuest.ps1`). No path may be a
  junction, symlink, or network share.
- An immutable Windows base image (VHDX) with the verifier and toolchain preinstalled. Record
  its SHA-256 as `imageDigest`. Never patch it in place: build a new image and a new profile.
- The guest is offline. It gets no network adapter, no host shares, read-only media for the
  base, candidate, verifier, toolchain, and dependencies, and a fresh private scratch disk
  (`S:\scratch`). Toolchains must work offline (for Cargo set `CARGO_NET_OFFLINE=true` and ship
  vendored dependencies as profile external inputs).

## Profile

Trusted composition provides two services next to `ReviewVerificationService`:

- `CandidateGuestAdapter` from `apps/server/src/review/candidateRunner.ts` (the Hyper-V adapter in
  `candidateHyperV.ts` in production).
- `CandidateExecutionHost` from `apps/server/src/review/ReviewVerificationService.ts`, which
  resolves an approved `CandidateExecutionProfile` by profile digest and authorizes candidate
  commits through the trusted source registrar (Git directory identities plus an ancestry path
  from the approved tip). Neither value ever comes from a request.

Without both services, candidate requests fail with "Immutable candidate verification is
unavailable. Live verification was not run."

A `CandidateExecutionProfile` contains:

| Field                                  | Meaning                                                                                                                                                                                                                      |
| -------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `snapshot.manifest`                    | `guestRoot` (for example `C:\workspace`), `imageDigest`, `verifierDigest`, `toolchainDigest`, `environmentDigest`, and pinned `externalInputs`. Its digest (`digestCandidateProfile`) is the `profileDigest` callers select. |
| `runnerManifest`                       | UTF-8 JSON accepted by `withCandidateRunner`: `version: 1`, `externalServices: "none"`, image, helper, and supervisor digests, `windowsRoot`, `scratchRoot`, and `stages`.                                                   |
| `baseGuestRoot`, `dependencyGuestRoot` | Guest mount points for the base tree and external inputs.                                                                                                                                                                    |
| `verifier`, `toolchain`                | Media descriptors whose digests equal `verifierDigest` and `toolchainDigest`.                                                                                                                                                |
| `maxEvidenceBytes`                     | Optional cap below the 64 MiB default. Exceeding it fails the attempt.                                                                                                                                                       |

Stage rules:

- `verify_cmd` is required and must run the pinned checklist `verifyCmd` exactly, through
  `C:\Windows\System32\cmd.exe /d /s /c` or encoded Windows PowerShell.
- `typecheck`, `lint`, and `test` run when the candidate changes TypeScript sources. `cargo` runs
  when `Cargo.toml`, `Cargo.lock`, or Rust sources change. Otherwise they are recorded as skipped.
- Other `exec` stages (for example tool version probes) and every `read` stage always run.
- `diff_scope` is reserved. It records the full base-to-candidate inventory (additions,
  deletions, renames, mode changes, oversize files), checklist scope, and added-line scan.

Every stage persists stdout, stderr, a provenance record (argv, cwd, environment policy, exit
code, VM and media identities, digests, and the guest-to-host root mapping), and its parsed
diagnostics. Incomplete or oversize evidence fails explicitly.

## Invocation

1. The team lead selects a candidate with `ec_verify_diff`:

   ```json
   {
     "checklistItemId": "<item>",
     "candidate": { "commit": "<full commit id>", "profileDigest": "<sha256>" }
   }
   ```

   The result carries `candidateReceipt.id`, the selected target receipt.

2. An assigned independent reviewer replays the same sealed input:

   ```json
   { "checklistItemId": "<item>", "candidate": { "receiptId": "<target receipt>" } }
   ```

   Replay restores the bytes from the immutable store, runs a new attempt, and returns a new
   replay receipt ID.

3. Read sealed outputs page by page with `ec_candidate_evidence`:

   ```json
   {
     "checklistItemId": "<item>",
     "receiptId": "<receipt>",
     "artifactDigest": "<sha256 from candidateReceipt.checks>",
     "offset": 0
   }
   ```

   Continue at `nextOffset` until it is `null`.

4. The reviewer's final message must be exactly two lines naming the target receipt, not the
   replay receipt:

   ```text
   PASS
   Candidate receipt: <target receipt>
   ```

   or `FAIL` in place of `PASS`. Any other report, another receipt ID, a missing replay, or a
   checklist change after selection (including a text-only edit) is rejected at settlement.

Selection, replay, evidence reads, and settlement all bind to the same
`ec-candidate-checklist-policy/v4` digest of the original item (team, item, root, source
directory, base, command, text, acceptance criteria, and files).
