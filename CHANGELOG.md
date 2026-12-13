# Changelog

## 0.2.4 — 2026-12-13

Port to the DSH 0.3.0-rc.1 host generation. DSH 0.3.0-rc.1 refused plugin 0.2.3 before importing it (`incompatible-version`: `engines.dsh` was `^0.2.2-rc.1`). Widening the range alone would not have been enough: on this host 0.2.3 also fails its Cordis range and two Basic fingerprints, and its adapter reads `ctx.root`, which Cordis 4.2 removed.

What changed upstream (DSH 0.2.2-rc.1 → 0.3.0-rc.1; upgrade guides `v0.2.2-rc.2/cordis-root-and-intercept-metadata`, `v0.2.3-alpha.3/session-store-package`, `session-construction-data`, `session-data-package`, `v0.2.3-alpha.4/session-data-service-binding`, `session-state-map`, `v0.2.2-rc.1/session-append-overloads`, plus a diff of the published `dsh-compaction-basic` tarballs):

- Cordis 4.2: `ctx.root` is gone; the root context is `ctx[Context.root]` (`Symbol.for('cordis.root')`). Reading `ctx.root` throws `cannot get property "root" without inject`.
- `BasicCompactionEngine#summarize` (since 0.2.3-alpha.1) awaits a per-engine `answeredRoute` projection handle, registered in the constructor through `sessionProjections`, and summarizes on the route that last answered, then the latest header, then the agent options.
- `_registerAutomaticCompaction` (since 0.2.3-alpha.3) checks model switches in `agent/pre-step` for the step's `modelSelection` instead of a prepended `agent/request` listener. It still prices the switched route through `compactPressure(agent, header, signal, true)` and refuses with `MODEL_SWITCH_COMPACTION_FAILED`.
- Unchanged: `compactPressure`, `compactIfNeeded`, `compactRegion`, `regionDependencies`, `compactNow`, the tool-pairing helpers, the token meter's `measure(session, header)` contract, the `commands` and `agentPresets.serviceFor` APIs, and the policy's purpose (upstream still triggers at 0.8 / 65,536 headroom).

Changes:

- **Cordis root.** The adapter keys runtimes by `ctx[Symbol.for('cordis.root')]` instead of `ctx.root`.
- **Engine state on the bridge.** Each policy call now carries the engine's `answeredRoute` alongside `config` and the caller's `ctx`, so the official `summarize` reached through `super` resolves its route exactly as on a stock engine. Without it every policy summary failed.
- **Fingerprints.** `summarize` and `_registerAutomaticCompaction` were re-read and refreshed; the other five are unchanged. The adapter registry moved to ABI v3 (`…global-adapter.v3`) so a stale 0.2.3 copy can never share a manager with this bridge.
- **Triage.** `npm run compat:host` also checks that Cordis' `Context.root` is `Symbol.for('cordis.root')`, the seam the adapter now reads.
- **Admission.** DSH `^0.3.0-rc.1` (was `^0.2.2-rc.1`; 0.2.2 hosts keep v0.2.3), Cordis `~4.2.0`, schemastery `~3.20.0`. `engines.dsh`, the three `dsh-*` peers and the runtime gate stay identical.
- **Tests.** The real-host suites build Sessions over writable Session data with the real `sessionData`, Session Store state and `sessionProjections` registry (`test/host-session.js`), drive model switches through `agent/pre-step` with a `modelSelection`, give synthetic assistant messages their model `source`, and wrap `Session.append` with a `Proxy` that keeps both overloads. Counts are unchanged: 77 dependency-free tests, 48 real-host tests.
- No change to `config.policy` fields, defaults (`thresholdRatio 0.9`, `outputReserveCap 0`, `headroomTokens 0`, `pruneToolResults false`) or the status/reset commands.
- Verified on DSH 0.3.0-rc.1 (Cordis 4.2.0, Node 26.14.0): `npm run compat:host` 18/18 (new: the Cordis root-symbol check); real-host suite 48/48 against the published 0.3.0-rc.1 packages.

## 0.2.3 — 2026-11-06

Port to the DSH 0.2.2-rc.1 host generation. Plugin 0.2.2 went inert on it, as designed: the plugin stayed loaded and stock compaction ran, because Cordis 4.1.0 was outside its runtime gate and `Basic.compactIfNeeded` no longer matched its fingerprint. This release re-reads the new upstream seam and moves the policy onto it.

What changed upstream (`dsh-compaction-basic` 0.2.1-rc.5 → 0.2.2-rc.1; key changes):

- `compactIfNeeded` no longer contains the pressure logic. It dispatches `pressure` to the new `compactPressure(agent, header, signal, requireBelowThreshold)` and still runs `context-overflow` itself.
- A new prepended `agent/request` listener checks the history **before a request switches provider/model**. It calls `compactPressure` directly with the proposed header and `requireBelowThreshold = true`, and refuses the switch (`MODEL_SWITCH_COMPACTION_FAILED`) when compaction cannot get under the target route's threshold.
- `reservedCompletionTokens` reads the priced header instead of the session's latest one.
- The no-safe-range branch now throws a specific error during a required switch check or after a prior attempt; an ordinary check with no attempt still returns `null`.

The threshold formula (`0.8` / `65536` headroom / reserved output), range selection, retention and the four transaction methods are byte-identical, and so is `@deepseek-ai/dsh-compaction`. The policy's purpose is therefore unchanged: upstream did not adopt a 90% trigger. The token meter changed internally (its `measure(session, header)` contract did not) and Cordis went 4.0.5 → 4.1.0.

Changes:

- **New seam.** The adapter now patches `compactPressure` and nothing else; `compactIfNeeded` is no longer wrapped. Confirmed-overflow recovery and manual `/compact` therefore never pass through plugin code at all. Consequences: the old wrapper's extra pre-abort check for overflow and its guard reset after an overflow success are gone. The host's overflow listener already skips aborted signals, and a successful overflow compaction rebuilds the surface, which the retry guard's material-change test already treats as a new candidate.
- **Model switches follow the policy.** The target route's policy threshold decides whether a switch compacts; when it must, the same selection and the native attempt budget (`compactionRetries + 1`) apply, judged against the policy threshold, and failure refuses the switch with the host's error. Switches ignore (and never start) the background retry cooldown, wait for an in-flight background check instead of being dropped, and fall back to the untouched native check when the route cannot be priced or compaction is needed but another transaction is open. Below threshold an open transaction does not block the switch. In policy mode, dry-run skips these native fallbacks as well, so it cannot compact or refuse a switch through them. `dryRun`, `mode: stock` routes and `status` (`via: "model-switch"`) cover them too. Without this, a switch would have compacted at the stock threshold regardless of the policy.
- **Seven fingerprints** (was five): the new `compactPressure`, plus `compactIfNeeded` (what reaches the seam) and `_registerAutomaticCompaction` (which listener calls what, including the model-switch hook) as verified-but-unbridged wiring. The adapter registry moved to ABI v2 (`…global-adapter.v2`) so a stale copy from 0.2.2 can never share a manager with this seam. `mode: stock` routes now run the untouched native `compactPressure` through the bridge (the 0.2.2 adapter would have thrown `this.compactPressure is not a function` there on this host).
- **Admission.** DSH `^0.2.2-rc.1` (was `^0.2.1-rc.1`; earlier generations keep v0.2.2), Cordis `~4.0.4 || ~4.1.0`, schemastery `~3.18.4 || ~3.19.0`. The two Cordis seams this plugin touches (`cordis.original`, `ctx.root`) read identically in 4.0.5 and 4.1.0 and the real-host suite passes on 4.1.0, although much of Cordis' internals was rewritten; a 4.2 host still needs review.
- **Tests.** 77 dependency-free tests (was 63) and 48 real-host tests (was 34), including route-aware switch scenarios against the real Basic listener and a drift test that plants a foreign function over each of the seven verified methods in turn. The new host and unit tests were mutation-checked: disabling the switch bypass, the bridge entry, the guard exemption, the refusal, the native fallback, the attempt budget, the in-flight rule or dry-run each fails at least one test.
- No change to `config.policy` fields, defaults (`thresholdRatio 0.9`, `outputReserveCap 0`, `headroomTokens 0`, `pruneToolResults false`) or the status/reset commands.
- Verified on DSH 0.2.2-rc.1 (Cordis 4.1.0, Node 24.21.0, installed ASAR in Electron Node mode): `npm run compat:host` passes all 17 checks.

## 0.2.2 — 2026-10-17

Fix the recurring "incompatible after every DSH upgrade" failure for good. DSH 0.2.1-rc.2 changed no compaction code—its published `dsh-compaction*` tarballs differ from rc.1 only in `package.json` version strings, and all five Basic method fingerprints still match—yet the host rejected the plugin before importing it. Three stacked exact-version gates were the whole problem; all three are gone.

- **Manifest layer:** declare `engines.dsh: ^0.2.1-rc.1`. The host evaluates `engines.dsh` alone (prereleases included) when it exists, so the whole 0.2.x host line is admitted instead of one exact build. The `dsh-*` peers use the same range and Cordis uses `~4.0.4`; `scripts/check.mjs` now rejects an exact host build instead of demanding one.
- **Runtime layer:** `src/host-version.js` is the single source for range admission (dependency-free semver compare). Version numbers now only select the host generation; they no longer have to be re-pinned per rc.
- **Activation layer (unchanged strictness):** the five Basic method fingerprints remain the real contract, renamed to the version-neutral `VERIFIED_BASIC_METHOD_HASHES` because the identical implementation spans 0.2.0-rc.2 → 0.2.1-rc.2.
- **Fail-safe instead of fail-stop:** the default global entry no longer imports the root backend (shared schema moved to `src/policy-fields.js`), and converts any `UnsupportedHostError`—range, fingerprint, descriptor or foreign wrapper—into an inert disable: stock Basic stays untouched, a warning is logged, and `/compaction-policy-global status` reports `enabled: false` / `unsupported-host`. A future host that really moves a seam degrades to stock compaction instead of breaking startup. The opt-in root backend still throws loudly.
- Add `npm run compat:host`: a one-command post-upgrade report (admitted versions, seam shape, all five fingerprints) so the next bump can be classified—label-only vs. real seam change—before touching code.
- Verified on the installed DSH 0.2.1-rc.2 host: compat probe passes, real-host suite 34/34 (including a new fingerprint-drift-stays-inert regression), dependency-free tests 63/63.
- No policy behavioral change on a verified host: threshold arithmetic, selection, retry guard, dry run and status reporting are untouched.

## 0.2.1 — 2026-10-03

- Keep exactly one default component: `dsh-compaction-policy/global`.
- Remove the legacy compatibility component, preset-list filtering, old preset registration code and `/legacy` / `/preset` exports, together with their dedicated dependencies and tests.
- Do not preserve restoration support for the earlier experimental `compaction-policy` preset identity. Existing logs are not deleted or rewritten; use an existing normal preset for new sessions.
- Retain the 90% summary-first policy, original native transactions, output/reasoning settings and reversible global integration unchanged.
- Add a single-component packaging regression check. Desktop upgrades require a full application restart to avoid stale module-export caches.

## 0.2.0 — 2026-10-03

- Make the default bundle load the exported global adapter; installation no longer requires selecting a separate preset.
- Trigger proactive compaction at 90% of the resolved context window by default, without double-subtracting the main output cap or lowering reasoning/output settings.
- Use native summary transactions rather than first pruning tool-result middles on the new proactive path; keep native manual and confirmed-overflow recovery.
- Pin host versions and captured-method fingerprints; preserve original engine/listener identity, isolate runtime roots, drain in-flight work and restore methods safely on disposal.
- Preserve the historical `compaction-policy` identity with a shipped-standard/official-Basic compatibility declaration hidden from normal selection. A legacy default or broken declaration stays visible for diagnosis. No session logs or identities are rewritten.
- Retain advanced v0.1 backend/preset exports, but remove their selectable preset from the default bundle. Existing live v0.1 generations require natural restoration or restart; obsolete profile overrides must be removed explicitly.
- Add release-assembly checks and actual registry/Loader tests for cold replay, mounted scopes, child identity, hidden rosters, default safety and restoration.

Experimental: real-host tests use synthetic sessions and a scripted LLM; they do not establish live GUI rendering or real-model summary quality. Desktop installations are managed through Desktop, not the standalone CLI.

## 0.1.0 — 2026-10-03

Initial experimental release, pinned to DSH 0.2.0-rc.2.

- Separate proactive output reservation from the actual main-request output cap.
- Use useful, whole-message prefix selection with a soft retained-tail target and a minimum non-checkpoint content weight.
- Limit the new pressure path to one summary transaction per step.
- Back off repeated failed candidates with bounded exponential cooldown and material-change detection.
- Preserve official summary budgets, routing, transactions, manual `/compact`, pruner integration and generation-gated overflow recovery.
- Add content-free status/reset diagnostics.
- Add a separate preset assembled from the host's shipped standard without changing the default.
- Protect the final automatic transaction boundary against cancellation; recognize the host's ABORTED error code.
- Include dependency-free tests, real-host in-memory contract tests and bilingual documentation.

Not yet validated by a real-model long-run or a live GUI plugin installation. No npm publication or automatic deployment is part of this release.
