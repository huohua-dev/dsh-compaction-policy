import { resolveConfig, resolvePolicy, resolveBudget, headerTarget } from './policy.js';
import { selectRange, describeCandidate, digest, hasActiveCompaction } from './selection.js';
import { RetryGuard } from './guard.js';

const isCancellation = (error, signal) => signal?.aborted || error?.name === 'AbortError' || error?.code === 'ABORTED';
const shrinkFailure = (error) => error instanceof Error
  && /^summary is not smaller than the shadowed content \(/.test(error.message);

/** Inject the *host's* classes. This factory also makes offline, dependency-free
 * contract tests possible without vendoring any DSH implementation.
 *
 * The strategy seam is Basic's `compactPressure(agent, header, signal,
 * requireBelowThreshold)`. Both automatic entries converge on it: the
 * between-step pressure check reaches it through `compactIfNeeded` with
 * `requireBelowThreshold === false`, and the model-switch check (DSH 0.3.0-rc.1:
 * the `agent/pre-step` listener, for the step's newly selected route) calls it
 * directly with that route's header and `true`. Confirmed overflow recovery
 * (`compactIfNeeded('context-overflow')`) and manual /compact never pass
 * through it, so this class deliberately does not override `compactIfNeeded`:
 * those paths run exactly as the host ships them and bypass every proactive
 * guard by construction.
 */
export function createPolicyEngine({ BasicCompactionEngine, toolPairingBalancedBefore, toolPairingBalancedAfter }, { now = Date.now } = {}) {
  const guard = new RetryGuard();
  const inFlight = new WeakSet();
  const decisions = new WeakMap();
  const summaryFailures = new WeakSet();
  const operationSignals = new WeakMap();
  const pairing = { before: toolPairingBalancedBefore, after: toolPairingBalancedAfter };

  return class PolicyCompactionEngine extends BasicCompactionEngine {
    constructor(ctx, source = {}) {
      const resolved = resolveConfig(source);
      // Keep all official listeners, including overflow recovery. These are
      // independent settings: pressure headroom never lowers the summary cap.
      super(ctx, resolved.basic);
      this.policyConfig = resolved;
      this._registerPolicyCommand();
    }

    _record(session, decision) {
      const previous = decisions.get(session);
      const next = { ...decision, at: now() };
      decisions.set(session, next);
      // Content-free and transition-only. Context grows every step; that alone
      // must not spam the log or inject more model-visible instructions.
      if (previous?.reason !== next.reason || previous?.thresholdTokens !== next.thresholdTokens) {
        this.ctx.logger?.info(`[compaction-policy] ${JSON.stringify(next)}`);
      }
      return next;
    }

    status(session) { return decisions.get(session) ?? { reason: 'not-measured' }; }
    reset(session) {
      guard.reset(session);
      return this._record(session, { reason: 'retry-guard-reset' });
    }

    _registerPolicyCommand() {
      const commands = this.ctx.get('commands');
      if (!commands) return;
      const engine = this;
      this.ctx.effect(function* () {
        yield commands.register({
          name: 'compaction-policy',
          description: 'Show the compaction policy decision, or reset its pressure retry guard.',
          handler(invocation) {
            const session = invocation.agent?.session;
            if (!session) return { kind: 'error', text: 'No session is available.' };
            const verb = invocation.rawInput.trim();
            if (verb === 'reset') engine.reset(session);
            else if (verb !== '' && verb !== 'status') return { kind: 'error', text: 'Usage: /compaction-policy [status|reset]' };
            return { kind: 'success', text: JSON.stringify(engine.status(session), null, 2) };
          },
        });
      }, 'compaction-policy command');
    }

    /**
     * Policy replacement for Basic's pressure check. `header` is the request
     * envelope being priced: the session's latest header for the between-step
     * check, the newly selected route's one for a model switch
     * (`requireBelowThreshold`).
     */
    async compactPressure(agent, header, signal, requireBelowThreshold) {
      signal?.throwIfAborted();
      const session = agent.session;
      const target = headerTarget(header);
      // Unroutable envelopes are not ours to interpret: native Basic decides.
      if (!target) return super.compactPressure(agent, header, signal, requireBelowThreshold);
      const policy = resolvePolicy(this.policyConfig, target);
      if (policy.mode === 'stock') {
        this._record(session, { ...target, via: requireBelowThreshold ? 'model-switch' : 'pressure', reason: 'stock-policy' });
        return super.compactPressure(agent, header, signal, requireBelowThreshold);
      }
      if (inFlight.has(session)) {
        if (!requireBelowThreshold) return null;
        // A switch must get a definitive answer; guessing "nothing to do" could
        // send an over-full prompt to a smaller window.
        throw new Error('compaction-policy: a pressure compaction is already in progress for this session');
      }
      inFlight.add(session);
      try {
        return await this._policyPressure(agent, header, target, policy, requireBelowThreshold === true, signal);
      } finally {
        inFlight.delete(session);
      }
    }

    async _policyPressure(agent, header, target, policy, forced, signal) {
      const session = agent.session;
      const via = forced ? 'model-switch' : 'pressure';
      const sessionHeaderKey = digest(session.requestHeader() ?? null);
      const info = await this.ctx.llm.resolveModelInfo(target.provider, target.model, signal);
      signal?.throwIfAborted();
      // Model resolution can yield. Never evaluate a new request with the old
      // route's window, nor summarize an obsolete surface snapshot. (A switch
      // prices a proposed envelope that is deliberately not the session's.)
      if (!forced && digest(session.requestHeader() ?? null) !== sessionHeaderKey) {
        this._record(session, { ...target, via, reason: 'request-changed-during-resolution' });
        return null;
      }
      let budget;
      try {
        budget = resolveBudget(policy, info.context?.contextWindow, header.config.maxTokens ?? info.defaultMaxTokens ?? 0);
      } catch (error) {
        this._record(session, { ...target, via, reason: 'invalid-pressure-budget', message: error.message });
        // The policy cannot price this route. A background check just skips;
        // a model switch falls back to the native check, which also refuses a
        // route whose capacity is unknown instead of inventing one. Dry-run
        // only observes: it never lets even the native check compact or refuse.
        return forced && !this.policyConfig.dryRun ? super.compactPressure(agent, header, signal, true) : null;
      }
      const meter = this.ctx.tokenMeter;
      let measurement = meter.measure(session, header);
      const record = (reason, extra = {}) => this._record(session, {
        ...target, ...budget, via, pressureTokens: measurement.totalTokens, reason, ...extra,
      });
      if (!Number.isFinite(measurement.totalTokens) || measurement.totalTokens < 0) throw new Error('invalid token-meter total');
      if (measurement.totalTokens < budget.thresholdTokens) {
        record('below-threshold');
        return null;
      }
      if (hasActiveCompaction(session)) {
        record('compaction-busy');
        // Only reached above the target threshold, where the switch needs a
        // compaction: native Basic refuses it while another transaction is
        // open. (Below the threshold nothing has to compact, so the open
        // transaction is irrelevant and the switch proceeds.) Dry-run observes.
        return forced && !this.policyConfig.dryRun ? super.compactPressure(agent, header, signal, true) : null;
      }
      if (!this.policyConfig.dryRun && policy.pruneToolResults) {
        this.ctx.get('toolResultPruner')?.pruneSession(session);
        signal?.throwIfAborted();
        measurement = meter.measure(session, header);
        if (measurement.totalTokens < budget.thresholdTokens) { record('pruning-sufficient'); return null; }
      }
      const selectionPolicy = { ...policy, retainTokens: budget.retainTokens };
      const selection = selectRange(session, measurement, selectionPolicy, pairing);
      if (!selection.range) {
        record(selection.reason);
        if (forced && !this.policyConfig.dryRun) throw this._noRangeError(measurement, budget);
        return null;
      }
      const range = selection.range;
      const rangeStats = {
        startSeq: range.start, endSeq: range.end, selectedTokens: range.regionTokens,
        freshTokens: range.freshTokens, retainedTokens: range.retainedTokens,
      };
      // Only the background check is rate-limited. A switch is a deliberate
      // user action that must end below the target threshold or be refused.
      const candidate = forced ? null : describeCandidate(session, measurement, range, header, policy, this.config);
      if (!forced) {
        const gate = guard.check(session, candidate, policy, now());
        if (!gate.allowed) { record('retry-cooldown', { ...rangeStats, retryAt: gate.retryAt }); return null; }
      }
      if (this.policyConfig.dryRun) { record('dry-run', rangeStats); return null; }
      signal?.throwIfAborted();
      record('summarizing', rangeStats);
      if (forced) return this._switchCompaction(agent, header, target, selectionPolicy, budget, range, rangeStats, measurement, signal);
      try {
        // One LLM compaction transaction per pressure step. No immediate
        // second pass over the checkpoint we just created.
        const result = await this.compactRegion(range.start, range.end, agent, signal);
        guard.reset(session);
        const after = meter.measure(session, header);
        record(after.totalTokens < budget.thresholdTokens ? 'compacted' : 'compacted-still-above-threshold', {
          ...rangeStats, pressureAfterTokens: after.totalTokens,
        });
        return result;
      } catch (error) {
        if (!isCancellation(error, signal) && (summaryFailures.has(error) || shrinkFailure(error))) {
          const failure = guard.failed(session, candidate, policy, now());
          record('summary-failed', { ...rangeStats, retryAt: failure.retryAt, consecutiveFailures: failure.count });
        } else {
          record(isCancellation(error, signal) ? 'cancelled' : 'transaction-failed', rangeStats);
        }
        throw error; // Preserve the host's logging and failure vocabulary.
      }
    }

    /**
     * Model-switch compaction: the same attempt budget as native Basic, but
     * judged against the policy threshold of the *target* route. Failure
     * propagates (the host refuses the switch); it never feeds the retry guard.
     */
    async _switchCompaction(agent, header, target, selectionPolicy, budget, first, rangeStats, startMeasurement, signal) {
      const session = agent.session;
      const meter = this.ctx.tokenMeter;
      let measurement = startMeasurement;
      const record = (reason, extra = {}) => this._record(session, {
        ...target, ...budget, via: 'model-switch', pressureTokens: measurement.totalTokens, reason, ...extra,
      });
      const override = this.config?.modelPolicies?.find((row) => row.provider === target.provider && row.model === target.model);
      const attempts = (override?.compactionRetries ?? this.config?.compactionRetries ?? 1) + 1;
      let range = first;
      for (let attempt = 1; ; attempt++) {
        let result;
        try {
          result = await this.compactRegion(range.start, range.end, agent, signal);
        } catch (error) {
          record(isCancellation(error, signal) ? 'cancelled' : 'switch-compaction-failed', rangeStats);
          throw error;
        }
        measurement = meter.measure(session, header);
        if (measurement.totalTokens < budget.thresholdTokens) {
          guard.reset(session);
          record('compacted', { ...rangeStats, pressureAfterTokens: measurement.totalTokens });
          return result;
        }
        if (attempt >= attempts) {
          record('switch-still-above-threshold', rangeStats);
          throw new Error(`compaction still above threshold after ${attempts} compaction attempts (${measurement.totalTokens} estimated tokens >= threshold ${budget.thresholdTokens})`);
        }
        const next = selectRange(session, measurement, selectionPolicy, pairing);
        if (!next.range) {
          record(next.reason);
          throw this._noRangeError(measurement, budget);
        }
        range = next.range;
      }
    }

    _noRangeError(measurement, budget) {
      return new Error(`no safe compaction range can reduce context below threshold (${measurement.totalTokens} estimated tokens >= threshold ${budget.thresholdTokens})`);
    }

    async compactRegion(start, end, agent, signal) {
      const session = agent.session;
      if (operationSignals.has(session)) throw new Error('compaction-policy: a region transaction is already in progress');
      operationSignals.set(session, signal);
      try {
        return await super.compactRegion(start, end, agent, signal);
      } finally {
        operationSignals.delete(session);
      }
    }

    regionDependencies() {
      const dependencies = super.regionDependencies();
      const meter = dependencies.meter;
      // The host validates whole-surface stability synchronously immediately before
      // committing. Check cancellation at that existing seam too: a check only
      // after summarize() misses a later microtask before the transaction resumes.
      // Return the exact host prices; neither the singleton nor its data changes.
      return {
        ...dependencies,
        meter: {
          measure(session, ...args) {
            operationSignals.get(session)?.throwIfAborted();
            return meter.measure(session, ...args);
          },
          estimateMessage: (...args) => meter.estimateMessage(...args),
        },
      };
    }

    async summarize(input, agent, signal) {
      try {
        const result = await super.summarize(input, agent, signal);
        // Guard the await boundary even if an adapter ignored cancellation.
        signal?.throwIfAborted();
        return result;
      } catch (error) {
        if (!isCancellation(error, signal) && error !== null && typeof error === 'object') summaryFailures.add(error);
        throw error;
      }
    }

    async compactNow(agent, signal, sourceCommandId) {
      // A deliberate human request is never blocked by pressure cooldown.
      const result = await super.compactNow(agent, signal, sourceCommandId);
      if (result !== null) guard.reset(agent.session);
      return result;
    }
  };
}
