# Publishing the catalog

The catalog is served as **raw GitHub content off `main`**:
`https://raw.githubusercontent.com/pinta-ai/pinta-catalog/main/catalog/index.json`.
Managers fetch `index.json`, then each manifest YAML, verifying a **sha256 chain**
(index → manifest file → npm tarball) at every hop. A single wrong hash, a dropped
old version, or an accidental format bump can break managers in the field.

To make those mistakes **mechanical to catch instead of remembered**, `index.json`
is **generated**, never hand-edited, and every change is validated in CI
(`.github/workflows/validate-catalog.yml`).

> Background & the compatibility model this enforces:
> `pinta-ai/pinta-manager` → `docs/features/v0.1.8/catalog-version-compat.md`
> (§0.4 field-is-not-protection, §2 publishing discipline, §2.1 schema_version → main2,
> §2.2 using `minimumRequiredManagerVersion`).

## Tooling

The scripts have **no dependencies** — YAML parsing and version ordering come from
bun's built-in `Bun.YAML` and `Bun.semver`, so there is nothing to install.

| Command | What |
|---------|------|
| `bun run catalog:build` | regenerate `catalog/index.json` from the manifest YAMLs + `catalog.config.json` (computes sha256, sets `latest`, sorts) |
| `bun run catalog:check` | validate without writing (what CI runs) |
| `bun run catalog:verify-artifacts` | `catalog:check` + fetch every npm tarball and check `artifact.sha256` |
| `bun run catalog:export <base-url> <new-directory>` | build an independent, verified stable mirror |
| `bun --no-env-file run catalog:site prepare / import` | request site approval or verify it into a new, inactive candidate (see below) |
| `bun --no-env-file run catalog:switch` | review, switch, back up, restore or hand over approval of a site mirror |
| `bun --no-env-file run catalog:sync` | transfer approved stable media to a designated on-prem server or a receiving site |
| `bun run catalog:test` | test stable selection, explicit Stage approvals, mirror exports, admission and site switching |

## Export for an internal HTTPS server

From a trusted checkout on a connected machine, choose the final directory URL
and a **new** output directory. No registry login, release action or catalog
commit is needed.

```bash
bun run catalog:export https://packages.corp.example/pinta/ ../pinta-stable
cd ../pinta-stable
shasum -a 256 -c SHA256SUMS
```

The command checks the source index and manifests, verifies the exact upstream
tarballs (including GitHub release assets), and writes a **separate** index,
manifests and archives. It changes only the copies' artifact URLs and resulting
manifest hashes. It keeps `latest`, newer stable options and their Manager
floors, but excludes older history, prereleases and Stage approvals. Failed
downloads never publish a partial directory. Do not commit the output.

Transfer the directory, verify the checksums again, and serve its contents at
the chosen URL. Keep a trusted copy of the checksums separately: they are not
a signed update. For a local dev preview, HTTP is allowed on loopback only.
The index is at `<base-url>/index.json`. Selecting a private index in a
production Manager and mirroring secondary client dependencies are separate
work; this export does neither.

## Customer approval before offline import

Use this separate workflow only for an explicitly configured **onprem** or
**airgap** installation. The ordinary export and its `SHA256SUMS` are not
customer approval. Use a trusted Bun runtime on POSIX, a private working
directory and a reviewed checkout. Never run scripts or load settings from
the transfer directory. Keep the verifier, verification key and expected
settings on the receiving side, provisioned independently of the media.

On **both** sides, start with a clean environment. Set the following from
the installation record and the customer's approval register, not from
`approval.json`. Replace these examples. The key fingerprint is the lowercase
SHA-256 of the 44-byte Ed25519 public key in DER SubjectPublicKeyInfo format,
confirmed through an independent channel.

```bash
umask 077
export PINTA_DEPLOYMENT_MODE=airgap
export PINTA_SITE_ID=5adccea6-63e8-4141-98f7-5ac72c3df329
export PINTA_CATALOG_URL=https://packages.office.internal/pinta/index.json
export PINTA_CATALOG_MANAGER_VERSION=0.6.0
export PINTA_CATALOG_REVISION=41
export PINTA_CATALOG_KEY_SHA256='<independently approved 64 hex digits>'
```

1. **Prepare on the connected side.** Use the final canonical Manager URL
   (private IPv4 or `.internal`, HTTPS only), lowercase UUIDv4, stable Manager
   triplet and a positive approval number (1–15 digits, no leading zero).
   Use a fresh directory outside the checkout. Stop on any error.

   ```bash
   mkdir ../transfer &&
     bun --no-env-file run catalog:export https://packages.office.internal/pinta/ ../transfer/mirror &&
     bun --no-env-file run catalog:site prepare ../transfer
   ```

   `prepare` reproduces the rewritten index from the reviewed source and
   checks the entire stable inventory, including higher-floor options. Retain
   the source revision and printed request digest. Review the exact bytes of
   `approval.json`: `pinta.site-adaptors/v1`, target, key, revision, selected
   versions, index and checksum-list digests, and file sizes. Review the
   `mirror/SHA256SUMS` bound by that digest, not just the selected versions.
2. **Approve separately.** Have the customer's signing system sign the
   exact `approval.json` bytes (including the final LF) with Ed25519, not
   the printed digest. Return the raw 64-byte signature as `approval.sig`.
   The CLI never accepts a private key. Transfer only `mirror/`,
   `approval.json` and `approval.sig` together. Do not include hidden files,
   links, keys or executables for the verifier.
3. **Verify offline.** Use a fixed read-only copy of the transfer and an
   existing output parent owned by the operator, not writable by other users.
   From trusted tools, with the independent settings above:

   ```bash
   bun --no-env-file scripts/catalog-site.mjs import \
     /mnt/transfer /etc/pinta/approval-public.der /srv/pinta/candidates/rev-41
   ```

   Only `scripts/catalog-site.mjs` and Bun are needed for import. The signed
   index and `SHA256SUMS` must match before the verifier trusts any manifest.
   This profile allows up to 64 adaptors and 256 stable options, 1 MiB per
   index or checksum list, 256 KiB per manifest and 16 MiB per archive.
   Archives are checked as bytes, not unpacked or executed.

Success creates a **new candidate**, not a deployment. Keep the approval and
signature private; only `rev-41/mirror/` is eligible for a separate serving
decision. On refusal or interruption leave the current server untouched.
Quarantine any incomplete directory or `.site-import-*` remnant, correct the
input and retry with a fresh destination. Never reuse an approval number for
different content. Admission alone has no persistent rollback ledger. Use
the separate switch procedure below to promote a verified candidate. No
step changes the hosted catalog or its line tags.

## Transfer through a designated on-prem server

This is an alternative to **manual transport**, not to customer admission
or activation. Use only with `PINTA_DEPLOYMENT_MODE=onprem`. Keep air-gap
installations on the offline procedure above. Neither role contacts a public
catalog, executes packages or changes the serving mirror.

Start with the signed `approval.json`, `approval.sig` and `mirror/` from the
admission procedure. Use the SHA-256 of the approved `approval.json` bytes
as `H`. Provision this digest and the installation settings independently.
The designated server and the site need **different transfer approvals**.

| Role | Private HTTPS source directory | Local result under the approved store |
|------|--------------------------------|---------------------------------------|
| `publish` | `/catalog-inbox/H/` | `published/H/media/` |
| `receive` | `/catalog-releases/H/media/` | `candidates/H/media/` |

1. Use trusted Bun on POSIX and matching `catalog-sync.mjs`, `catalog-site.mjs`
   and `catalog-switch.mjs` from this revision. Use separate non-root accounts
   and dedicated local stores, each with exactly `objects/` and either
   `published/` (hub) or `candidates/` (site). Pre-create these directories as
   0700, owned by the operator. Use a canonical absolute store path with
   protected parents, support for relative symlinks and directory sync. Keep
   stores separate from tools, keys, transfer approval files and switch stores.
   Exclude other writers, restores and manual edits during the procedure.
2. Set the admission settings above for this release in a clean environment.
   No proxy variables, runtime options, TLS overrides or private keys. Add:

   ```bash
   umask 077
   export PINTA_DEPLOYMENT_MODE=onprem
   export PINTA_CATALOG_APPROVAL_SHA256='<H from the register>'
   export PINTA_CATALOG_SWITCH_KEY_SHA256='<current switch key fingerprint>'
   export PINTA_CATALOG_SYNC_KEY_SHA256='<independent transfer key fingerprint>'
   export PINTA_CATALOG_SYNC_ORIGIN=https://inbox.office.internal
   export PINTA_CATALOG_SYNC_ADDRESS=10.20.30.40
   export PINTA_CATALOG_SYNC_CA_FILE=/etc/pinta/inbox-root.pem
   export PINTA_CATALOG_SYNC_CA_SHA256='<SHA-256 of that exact file>'
   role=publish
   store=/srv/pinta/catalog-hub
   admission=/etc/pinta/approval-public.der
   transfer=/etc/pinta/transfer-public.der
   ```

   The three authorities must be distinct. The origin is a canonical HTTPS
   `.internal` origin with no path or trailing slash. The connection goes
   only to the fixed RFC 1918 IPv4 address or `127.0.0.1` for a local relay.
   Host and certificate checks use the origin name. Use one approved,
   self-signed PEM root (at most 64 KiB). Serve exact HTTP 200 files with
   Content-Length, no compression, ranges or redirects. Restrict access to
   the inbox to the designated server and to the release feed to approved
   receivers. These network and server rules are operator responsibilities.
3. Choose a start and exclusive end in whole-second UTC as in the switch
   procedure. Use new approval filenames per role. Prepare **offline**:

   ```bash
   bun --no-env-file scripts/catalog-sync.mjs plan "$role" "$store" \
     "$admission" "$transfer" --apply-window "$start" "$end" > transfer.json
   ```

   Review the `pinta.site-adaptor-transfer/v1` target, role, admission
   digest, authorities, CA and period. `source` binds the full directory URL
   and address; `destination` binds the host name, UID, store path and the
   device/inode identities of its three directories. Compare with the
   independent register, including each host's identity. Keep the plan.
   Sign its exact bytes including the final LF with the transfer authority
   and supply the raw 64-byte Ed25519 signature in `transfer.sig`.
4. Only `apply --confirm` may make requests. It checks admission first,
   preflights space for a complete copy, verifies the stable index, inventory,
   manifests and archives and publishes one new relative link after readback.

   ```bash
   bun --no-env-file scripts/catalog-sync.mjs apply "$role" "$store" \
     "$admission" "$transfer" transfer.json transfer.sig --apply-window "$start" "$end" --confirm
   bun --no-env-file scripts/catalog-sync.mjs check "$role" "$store" \
     "$admission" "$transfer" transfer.json transfer.sig --apply-window "$start" "$end"
   ```

   Stop on error. `check` never contacts a server and works after expiry.
   Compare its result path and the approval digest with the register. For
   `publish`, expose **only** the checked `media/` contents on the restricted
   release feed above. Do not expose the store, `objects/`, transfer approvals
   or a directory listing. Then repeat steps 1–4 with `role=receive`, the
   site store, the internal release feed settings and a fresh signed plan.
   Use the resulting `candidates/H/media` as a candidate in the separate
   switch procedure below. A transfer never authorizes a switch.

**Interrupted or repeated runs:** each attempt reserves a private
`objects/<role>-H` before contacting the server. Repeating a confirmed
transfer within its approval period rechecks the existing copy without
downloading. A reservation with no result link blocks further requests,
even if empty. On refusal (exit 1) stop the scheduler, exclude other writers
and inspect the register, reservation and result. Quarantine only a proven
unpublished attempt outside the store before a fresh full transfer under a
valid approval. Never move a referenced object. On late confirmation
(exit 2) or a missing response use `check` and reconcile, never retry
blindly. A damaged or mismatched result is not replaced automatically.

## Switching or restoring a customer mirror

This opt-in tool is for **one installation, one stable Manager version and
one operator-owned local POSIX store**. It uses `scripts/catalog-switch.mjs`
and `scripts/catalog-site.mjs` from trusted tools; no source catalog,
registry, network or private key is required to switch. Omitted mode, SaaS,
inconsistent site settings or using the admission key for switching fail.

Before first use:

1. Provision an empty 0700 store at a fixed path outside the checkout,
   transfer, candidates and signing area. Use a filesystem supporting
   exclusive directory creation, relative symlinks, same-filesystem atomic
   rename and file/directory `fsync`. Protect parent directories. Only the
   operator may write; exclude other writers, including backup restores.
   Reserve space for a whole additional mirror **per operation**, including
   rollback. Back up the complete store and links. Do not prune history.
2. Keep the installation settings and admission key above. Independently
   provision a **different** customer switch public key (same Ed25519 DER
   format). Keep both public keys and operation files outside the store and
   candidate. Fix the candidate and tool inputs for the duration of each
   command. Keep the reviewed `identity.storeSha256` (SHA-256 of the original
   canonical store path), last confirmed head, highest admission number and
   signed operations in an independent customer register, not on the media
   or solely in a backup of the store.
3. Configure the internal HTTPS server to serve **only** `store/current/`
   at the approved base URL. Resolve the link on each request. Allow only
   `index.json` and versioned manifest/archive paths, with no directory
   listing, parent access, alternate roots, redirects or stale cache.
   Never serve the parent, approvals, history or keys. The tool does not
   provision a server or change clients. Drain Manager downloads and pause
   polling during a switch: publication is atomic for a pathname, not for
   a series of requests. A rollback can remove higher-version URLs.

### Review then apply

Use the installation settings from the admission procedure with `umask 077`.
Use new operation filenames each time. `PINTA_CATALOG_REVISION` is the
**destination** admission number for plan/apply and the **current** number
for status. `PINTA_CATALOG_HEAD` is the expected current operation SHA-256
from the independent register. Use `empty` only for first publication.

```bash
export PINTA_CATALOG_SWITCH_KEY_SHA256='<independent switch key fingerprint>'
export PINTA_CATALOG_HEAD=empty
export PINTA_CATALOG_REVISION=41
store=/srv/pinta/store
admission=/etc/pinta/approval-public.der
switch=/etc/pinta/switch-public.der
candidate=/srv/pinta/candidates/rev-41

bun --no-env-file scripts/catalog-switch.mjs plan activate \
  "$store" "$admission" "$switch" "$candidate" > publish-41.json
```

Stop on any error. Review the exact `pinta.site-adaptor-switch/v1` bytes:
the installation, mode, URL, Manager version, key fingerprints, SHA-256 of
the canonical store path, action, previous head, high-water mark, both
admissions, selected versions and file changes. Compare the referenced
inventories and retain the operation SHA-256 as **pending**. Have the
separate switch authority sign the original operation bytes including
the final LF, not their digest. Use its raw 64-byte signature.

```bash
bun --no-env-file scripts/catalog-switch.mjs apply activate \
  "$store" "$admission" "$switch" "$candidate" \
  publish-41.json publish-41.sig --confirm
```

Apply serializes writers, rebuilds the reviewed plan and checks its exact
bytes, the two signatures and the complete mirror. It syncs and reads back
a private snapshot, then replaces `current` with a single rename. A higher
admission number is required for every activation. For this fixed cohort,
the adaptor set must remain the same and the selected versions cannot
decrease. A previously published versioned URL cannot change its contents.

Compare the returned `head` with the pending operation hash. Set the
expected head to that independently recorded value, then verify:

```bash
export PINTA_CATALOG_HEAD='<SHA-256 of publish-41.json>'
bun --no-env-file scripts/catalog-switch.mjs status "$store" "$admission" "$switch"
```

Compare `head`, `highWater` and `active` against the signed operation,
check the HTTPS index digest and confirm the intended versions on a pilot
Manager. Confirm the register before resuming normal service. For the next
activation use this head and a higher approved revision.

### Restore only the preceding active release

For example, after activating 42 over 41, keep the registered **42 head**,
set destination revision 41 and **do not** supply a candidate. Request a new
signature for the rollback plan as above. Neither an old admission nor the
previous activation signature authorizes rollback.

```bash
export PINTA_CATALOG_REVISION=41
bun --no-env-file scripts/catalog-switch.mjs plan rollback \
  "$store" "$admission" "$switch" > restore-41.json
# Stop for independent review and signing.
bun --no-env-file scripts/catalog-switch.mjs apply rollback \
  "$store" "$admission" "$switch" restore-41.json restore-41.sig --confirm
```

Verify and record the **new rollback head** as above. The active revision
is 41, the maximum remains 42 and the next activation must exceed 42.
Rollback cannot be chained. The original candidate is not consulted.

### Limit an approval to a local time window

The examples above use the original v1 format. For a dated decision, add
`--apply-window "$start" "$end"` to **both** `plan` and `apply`, at the
end of the arguments but before `--confirm`. The two values are strict UTC
timestamps with whole seconds (`YYYY-MM-DDTHH:MM:SSZ`), agreed independently.
The operator must have a trusted local clock. No time service is contacted.

Review and sign the resulting `pinta.site-adaptor-switch/v2` bytes including
`applyWindow` and `activeKeySha256`. A plan can be prepared in advance.
Apply requires `start <= now < end`, including immediately before replacing
`current`. Expiry during final confirmation means **unconfirmed** (exit 2):
reconcile the visible head, never retry blindly. Expiry does not shut down
an accepted mirror or prevent reading its receipts or backup.

**One-way opt-in per store:** after the first dated decision, every subsequent
activation, rollback and handover requires a new dated approval. Upgrade all
operator and recovery tools first. Undated stores can still use v1; existing
operation bytes, admission files, Manager packages and the hosted index are
unchanged.

### Hand over one approval role offline

Only use this for a **planned** key change with an active mirror. It is not
lost-key recovery. Pause serving and writers as for a switch. Keep the
last confirmed head, current revision and **current** public keys for plan
and apply. Back up the store and independent register first. Each handover
persistence step consumes another full snapshot but changes no mirror files,
admission number, high-water mark or preceding rollback choice.

Keep an independent, operator-owned 0700 directory outside the checkout,
store, candidates and transfer. Put the original, every intervening, current
and incoming **public** DER key there as `<lowercase SHA-256>.der`. Provision
the fingerprints separately, not from the archive or receipts. Keep the
following settings for all later switches, status and backup checks:

```bash
export PINTA_CATALOG_KEY_ARCHIVE=/etc/pinta/catalog-public
export PINTA_CATALOG_INITIAL_KEY_SHA256='<first admission key fingerprint>'
export PINTA_CATALOG_INITIAL_SWITCH_KEY_SHA256='<first switch key fingerprint>'
```

Set `start` and `end` as above. Use one action and one new key, never a
current or retired key from either role. The example changes the switch
authority. Verify the plan's current identity, prior head, unchanged
`from`/`to`, file list, period and `nextKeySha256`. Register its digest as
pending before signing.

```bash
export PINTA_CATALOG_NEXT_KEY_SHA256='<incoming public key fingerprint>'
bun --no-env-file scripts/catalog-switch.mjs plan handover-switch \
  "$store" "$admission" "$switch" --apply-window "$start" "$end" > switch-key.json
# Stop for review. Both authorities sign the exact same file, including LF.
bun --no-env-file scripts/catalog-switch.mjs apply handover-switch \
  "$store" "$admission" "$switch" switch-key.json switch.sig incoming.sig \
  --apply-window "$start" "$end" --confirm
```

For the admission authority use `handover-admission` instead in both
commands, fresh files and a fresh approval. Three raw signatures over the
same plan are required, in this order: current switch, incoming admission,
**current admission**. Supply the third file after `incoming.sig` and before
`--apply-window`. No private key is an input to the tool.

After applying, unset `PINTA_CATALOG_NEXT_KEY_SHA256`. Check the pending
head with `status` using the new **current** fingerprint and matching
positional key for the changed role only. Keep the original pins unchanged.
Confirm the new head and current keys together in the register only after
reconciliation. A handover never authorizes a different release. New
activations require the current admission key; a retained release is checked
with its original key (`activeKeySha256`), including after rollback. Keep
the corresponding Manager approval pin and public key for that release.
Never change a client's trust settings solely because a server key changed.

### Create a verified backup before a switch

Pause all writers, including restores. Use the settings for `status` at the
**confirmed** head and active revision, not the proposed destination. Keep
the public keys, original pins, key archive and independent register outside
the backup. Provision a dedicated, operator-owned 0700 backup root on a
local POSIX filesystem, separate from the store, tools, candidates and key
directories. Protect its parents. Use an empty root or one containing only
previous backup directories named by head. Never nest it under a head or
`.pending` directory.

```bash
export PINTA_CATALOG_STORE_SHA256='<registered original store path fingerprint>'
backups=/backups/pinta/catalog
bun --no-env-file scripts/catalog-switch.mjs backup \
  "$store" "$admission" "$switch" "$backups" --confirm
```

The command checks every release, including inactive archives and handover
signatures, and estimates free space in whole blocks before reserving
`$backups/$PINTA_CATALOG_HEAD`. Leave room for metadata and quotas: this is
not a space reservation. It creates a full, independent copy, verifies it
before removing its `.pending` marker and checks the published copy again.
It never switches `current` in the original store, copies keys, overwrites
an existing directory or removes old backups.

Compare the returned `head`, `highWater`, `active`, `verifiedSnapshots` and
where present `activeKeySha256` with the register. On interruption or exit
1, preserve the partial directory for investigation; never remove a marker
to make it usable. On exit 2 or a lost response, **do not repeat the copy**.
Run `check-backup` below on `"$backups/$PINTA_CATALOG_HEAD"` and reconcile
before proceeding. Keep a verified copy on independent storage.

### Check a detached backup before recovery

Use the completed backup above, or pause writers and manually copy the
complete store to a separate, private directory.
Preserve the relative `current` symlink, every `release-*` directory and
permissions. Do not follow links, hard-link files or put keys in the copy.
Use a completed, immutable copy, not a live store or a backup still in progress.

Use the original site settings, the two registered public keys at the
confirmed head and, after handover, the original fingerprints and independent
key archive. Use **independent register** values, never values taken from
the copy. Set `PINTA_CATALOG_HEAD`
to the last confirmed operation hash and `PINTA_CATALOG_REVISION` to its
active revision (41, not 42, after the rollback above).

```bash
PINTA_CATALOG_STORE_SHA256='<registered original store path fingerprint>' \
  bun --no-env-file scripts/catalog-switch.mjs check-backup \
  /backups/pinta/verified-copy "$admission" "$switch"
```

Unlike `status`, this reads the admission signatures and every mirror file
in **all** snapshots. It does not need the original store, restore data,
change the pointer or authorize a switch. Compare `head`, `highWater`,
`active` and `verifiedSnapshots` with the register. On refusal or mismatch,
stop. For an authorized recovery, restore only to the original path and
repeat the normal `status`, HTTPS and pilot checks before resuming service.
The backup fingerprint cannot redirect `status`, `plan` or `apply`.

### Switch interruption or failure

* Exit 1 indicates refusal before confirmed publication. Resolve the
  reported problem, compare with the register and review again.
* Exit 2 means publication occurred but final confirmation failed. For
  this, a crash or a missing response, **do not retry blindly**. Pause all
  writers and serving. Check the `current` target against the last confirmed
  and pending hashes (`release-<hash>/candidate/mirror`). Preserve evidence.
  After confirming no writer is active, quarantine any abandoned `.switch`
  and any unreferenced, never-published pending directory outside the store.
  Never move a referenced snapshot. Use `status` with the corresponding
  independently known head and revision; reconcile before proceeding.
* Unexpected links, missing history, damaged active content or register
  disagreement require operator recovery from a verified complete backup
  at the same path. Do not reset the head to `empty` or lower the register
  to accept old media. A filesystem alone cannot detect a simultaneous
  rewind of both storage and the external register.

This does not issue or automatically expire keys, provide emergency
revocation, provision devices, qualify host applications, or update Manager
itself, detection data or policies. The serving and switching hosts remain
trusted.

## Add / update an adaptor version (the happy path)

1. **Add a NEW manifest** `catalog/<id>/<version>.yaml`. Never edit an already-published
   `<version>.yaml` — publish a new version instead (see "Immutability" below).
2. Run **`bun run catalog:build`** — this recomputes every sha256 and rewrites
   `index.json`. Do not hand-edit `index.json`.
3. Run **`bun run catalog:verify-artifacts`** to confirm the npm tarball hashes.
4. Open a PR. CI must be green before merge. Merge to `main` to publish.

## `latest` and compatibility floors

- `latest` is set by the generator to the **newest floor-blind-safe stable version** — the
  newest version an old manager that doesn't understand floors can safely install
  (it installs `latest` blindly). While pre-v0.1.8 managers exist, that means the
  newest **floor-free** version. Do not point `latest` at a floor-gated version by
  hand; the generator won't, and CI blocks it. (Why: §0.4 / §2.2.)
- To gate a version behind a manager version, add it to
  `catalog.config.json → manifestFloors`, e.g. `{ "pinta-cc": { "2.0.0": "0.1.8" } }`.
  Floor-aware managers prefer compatible stable versions; a floor is not approval
  to select a prerelease. Older managers stay on `latest`. Floors live in config (not the YAML) so they never touch the manager's
  manifest schema.
- Raising `oldestSupportedFloorBlind` (letting `latest` advance into floored versions)
  is a deliberate call — only once the old cohort is retired.

## Explicit Stage approval

Publish and verify the immutable artifact first, then add its manifest and a
manager floor. To approve it for Stage, add the exact version under
`catalog.config.json → stageVersions`:

```json
{
  "manifestFloors": { "pinta-cc": { "1.11.4-pta1010.1": "0.2.2" } },
  "stageVersions": { "pinta-cc": "1.11.4-pta1010.1" }
}
```

The generator emits `stageVersion` on the adaptor's index entry. It rejects an
unknown adaptor, a stable or nonexistent version, or an approval without a floor.
`latest` remains stable. Run `catalog:build`, `catalog:test`, `catalog:check`, and
`catalog:verify-artifacts` before opening the PR.

Managers supporting this field honor it only for the Stage backend. They try the
approved compatible version before stable, never another unapproved prerelease.
Production and local dev selection are unchanged. Older managers ignore the
optional field; the floor keeps the new artifact away from incompatible managers.

To roll back, approve a previous verified prerelease or remove its approval to
return to stable. Keep all old manifests and artifact bytes intact. Stage polling
notices approval-only changes even when `latest` is unchanged. A catalog merge
proves publication, not device adoption: verify the selected/installed version and
actual native telemetry stamp, and restart long-lived hosts when needed.

### First Stage release of a runtime hook

Do not invent a stable `latest` for an adaptor that only has prereleases.
Put the new id in the optional `stageOnlyAdaptors` array in `catalog.config.json`,
give **every** preview a `manifestFloors` entry for the first compatible Manager
line, and approve one verified version in `stageVersions`. The generator writes
these entries to a separate top-level `stageOnlyAdaptors` list, never to
`adaptors`. The usual artifact verification and immutable history rules apply.

Only a Stage Manager that recognizes the hook can install it, and only from the
primary index. Older Managers ignore the list. Production, dev overrides, Site
mirrors, fallback tags and the last-good cache cannot activate a preview.
An incompatible or unusable preview never selects a different prerelease.

Remove the `stageVersions` approval to stop new installs and upgrades, keeping
the id and its history. This **does not uninstall** a working hook. To roll
back, explicitly approve a previously verified version. To graduate to the
ordinary list, remove the id from `stageOnlyAdaptors` only when the existing
floor-blind-safe stable `latest` requirement is met.

## Immutability & pruning

- **Published manifests are immutable.** A shipped `<id>/<version>.yaml` must not be
  edited in place — managers verify its old sha and would reject the changed file.
  CI (`check-index-diff.mjs`) blocks in-place edits. Need a change? Publish a new
  version.
- **Keep old manifests** — they are the Layer-1 downgrade targets. CI blocks removing
  a healthy old version.
- **Exception (sanctioned):** a version that is *already broken* (its `index.json`
  sha doesn't match its YAML) has no downgrade value — if a newer version supersedes
  it, **delete it**. CI auto-allows removing an already-broken manifest.
- **Never bump `schema_version` on `main`.** Pre-v0.1.8 managers have no fallback and
  hard-fail on an unparseable index. A real format change goes on a **new default
  branch** (`main2`), not `main` — see §2.1. `expectedSchemaVersion` in
  `catalog.config.json` guards accidental bumps.

## Per manager release: tag `manager-v{x.y.z}`

Every manager release needs a `manager-v{x.y.z}` tag on this repo, pointing at a
catalog state whose `index.json` is parseable by that manager. It is the
guaranteed Layer-2 fallback when a future `main` is incompatible.

Cut it with the **Tag manager release** workflow — it runs here, so the built-in
token creates the tag (no secret needed):

```bash
gh workflow run tag-manager-release.yml --ref main -f manager_version=0.1.8 --repo pinta-ai/pinta-catalog
```

or Actions UI → **Tag manager release** → Run workflow → pick the branch, enter
the version. rc collapses to the release line (`0.1.8-rc.1` → `manager-v0.1.8`).

The tag is cut at the **HEAD of the branch the workflow was dispatched on** (`--ref`,
or the UI branch dropdown), and is **force-moved** there if it already exists.

**Advancing the tag afterwards is automatic.** Every push to `main` that touches
the catalog runs `move-line-tags` (in **Validate catalog**), which force-moves each
existing line tag onto the validated commit. Dispatch the workflow above to *open*
a line; you do not have to remember it again.

A manager in Layer-2 fallback reads the catalog through its tag, so a tag left
behind pins that manager to the catalog as of its release day — which is exactly
what happened before this was automated (0.1.8 and 0.1.9 were never tagged at all,
and 0.1.7 sat five months stale). The invariant is that the tag stays **parseable**
by that manager, and the mover enforces it rather than trusting anyone to remember:
it refuses to advance a line past a `schema_version` bump or above an index-level
`minimumRequiredManagerVersion`. See
[`docs/manager-compat.md`](docs/manager-compat.md).

> A workflow in **pinta-manager** can't do this — its `GITHUB_TOKEN` is scoped to
> pinta-manager and can't tag another repo. That's why the tagging job lives here.

## Never do

- Hand-edit `index.json` (sha256, `latest`, the manifest list).
- Edit an already-published `<version>.yaml`.
- Remove a healthy old manifest version.
- Point `latest` at a floor-gated version while floor-blind managers exist.
- Bump `schema_version` on `main`.
