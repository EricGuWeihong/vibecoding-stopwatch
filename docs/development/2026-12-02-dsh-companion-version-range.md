# DSH Companion supports the 0.2 line (decision, 2026-12-02)

## Decision

From companion 0.1.7, `engines.dsh` is `>=0.2.2-rc.5 <0.3.0-0` instead of one
exact Desktop release. The user chose this so that a Desktop update within 0.2
no longer unloads the companion and blocks the Watch until someone re-pins it.

This reverses two points of
[2026-11-02-dsh-companion-runtime-compatibility.md](2026-11-02-dsh-companion-runtime-compatibility.md):
"do not broaden the supported range" (line 21) and "future Desktop upgrades
remain fail-closed until their exact runtime APIs have been validated"
(lines 28-29). That document stays as the record of the 0.1.4 recovery.

## Evidence

- DSH 0.2.2-rc.5 `dsh-app-boot` evaluates `engines.dsh` alone, ignoring peers,
  with `semver.satisfies(runtime, range, { includePrerelease: true })`.
- The range accepts 0.2.2-rc.5 and later rc, 0.2.2, 0.2.3-rc.1 and 0.2.9; it
  refuses 0.2.2-rc.4, 0.3.0-0, 0.3.0-rc.1 and 0.3.0. `<0.3.0` without `-0`
  would admit 0.3.0 prereleases.
- 0.2.1-rc.3 to 0.2.2-rc.5 (seven releases) removed or renamed none of the
  surfaces the companion uses. The one semantic change was the composer
  holding a submitted draft in phase `sending`.

## What still fails closed

- DSH 0.3.0 and its prereleases are refused at startup.
- An unknown composer phase, a binding whose key is not its Session id, or a
  missing composer action: `RUNTIME_CAPABILITY_MISSING`, before navigation.
- Submit is applied only when the composer empties, or when it is still in
  `sending` at the deadline. Any other change, and any binding change or
  cancellation after submit was called, is `SUBMIT_OUTCOME_UNKNOWN`.
- When DSH has no main-view Session it publishes an "absent" binding (key
  undefined); that is reported as `unobserved` and navigation proceeds.
- A catalog that is not ready yet is `CATALOG_NOT_READY` (503, transient);
  only a ready catalog that lacks the Session is `SESSION_NOT_LISTED`.
- Navigation and drafting follow the Watch list rule (any origin except
  `subagent`), while approvals require no origin at all. A Session with a new
  origin can be listed and drafted to, but its approvals stay in Desktop.
- The approval field whitelist sees own enumerable fields only; meaning added
  through prototype getters in a later DSH would not be detected.
- Drafts and submits that would run a slash command are refused; submit is
  allowed only from phase `plain`.
- Navigation is limited to Sessions the Watch catalog may list.
- Approvals with unknown own fields, or from Sessions with any `origin`, are not
  answerable from the Watch. `allowed-once` remains the only grant DSH accepts.

## Not covered

A later DSH could change what an unchanged-looking action does, for example
where submit delivers or which attachments go with it. These are the same as
pressing Enter in Desktop and are accepted. `pnpm run compat` checks only the
version range and the shipped approval value; it does not validate the composer.
Physical Watch acceptance is still required after a Desktop update that changes
behaviour.
