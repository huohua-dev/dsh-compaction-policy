import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture, FakeSession } from './helpers.js';
const run = (f, trigger = 'pressure', signal = f.signal) => f.engine.compactIfNeeded(f.agent, trigger, signal);
// The host's model-switch hook prices the PROPOSED header for the target route and requires
// the result to end below that route's threshold (requireBelowThreshold === true).
const sw = (f, header = f.agent.session.requestHeader(), signal = f.signal) => f.engine.compactPressure(f.agent, header, signal, true);
const NINETY = { thresholdRatio: .9, outputReserveCap: 0, headroomTokens: 0, pruneToolResults: false };
const surface = (session, ...prices) => { prices.forEach((tokens, index) => session.add(index === 0 ? 'system/message' : 'user/message', tokens)); return session; };

test('threshold boundary and immutable main request/agent options/model info', async () => {
  const f = fixture();
  const before = structuredClone({ header: f.session.header, options: f.agent.options });
  f.session.forcedPressure = 222821;
  assert.equal(await run(f), null); assert.equal(f.state.calls, 0);
  f.session.forcedPressure = 222822;
  assert(await run(f)); assert.equal(f.state.calls, 1);
  assert.deepEqual({ header: f.session.header, options: f.agent.options }, before);
  assert.equal(f.engine.config.maxTokens, 65536);
  assert.equal(f.engine.status(f.session).reason, 'compacted-still-above-threshold');
});
test('one successful transaction per step, and only-summary is skipped', async () => {
  const f = fixture(); f.session.forcedPressure = 250000;
  await run(f); assert.equal(f.state.calls, 1);
  await run(f); assert.equal(f.state.calls, 1);
  assert.equal(f.engine.status(f.session).reason, 'insufficient-fresh-history');
});
test('100 tail appends do not reset failure cooldown; probes back off exponentially', async () => {
  const f = fixture(); f.state.summary = async () => 'NO_SHRINK';
  await assert.rejects(run(f), /not smaller/);
  for (let i = 0; i < 100; i++) { f.session.add('user/message', 1); await run(f); }
  assert.equal(f.state.calls, 1);
  assert.equal(f.engine.status(f.session).reason, 'retry-cooldown');
  f.state.now = 60000; await assert.rejects(run(f)); assert.equal(f.state.calls, 2);
  f.state.now = 179999; await run(f); assert.equal(f.state.calls, 2);
  f.state.now = 180000; await assert.rejects(run(f)); assert.equal(f.state.calls, 3);
});
test('stream failures also back off, but commit failures and cancellation do not poison the guard', async () => {
  const f = fixture(); f.state.summary = async () => { throw new Error('synthetic network failure'); };
  await assert.rejects(run(f)); await run(f); assert.equal(f.state.calls, 1);
  f.engine.reset(f.session);
  f.state.summary = async () => 'COMMIT_ERROR';
  await assert.rejects(run(f)); await assert.rejects(run(f)); assert.equal(f.state.calls, 3);
  assert.equal(f.engine.status(f.session).reason, 'transaction-failed');
});
test('model route changes clear unrelated failure scope', async () => {
  const f = fixture(); f.state.summary = async () => 'NO_SHRINK';
  await assert.rejects(run(f)); f.session.header.config.model = 'other';
  await assert.rejects(run(f)); assert.equal(f.state.calls, 2);
});
test('projected candidate content change can retry while unrelated tail cannot', async () => {
  const f = fixture(); f.state.summary = async () => 'NO_SHRINK'; await assert.rejects(run(f));
  f.session.events[1].data.content[0].text = 'materially changed';
  await assert.rejects(run(f)); assert.equal(f.state.calls, 2);
});
test('two sessions with identical seqs do not share failures', async () => {
  const f = fixture(); f.state.summary = async () => 'NO_SHRINK'; await assert.rejects(run(f));
  const other = fixture();
  await assert.rejects(f.engine.compactIfNeeded(other.agent, 'pressure', other.signal));
  assert.equal(f.state.calls, 2); await run(f); assert.equal(f.state.calls, 2);
});
test('same-session reentrancy makes only one in-flight attempt', async () => {
  const f = fixture(); let finish;
  f.state.summary = () => new Promise((resolve) => { finish = resolve; });
  const first = run(f);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(await run(f), null); assert.equal(f.state.calls, 1);
  finish('done'); await first;
});
test('route mutation across model resolution yields instead of mixing requests', async () => {
  const f = fixture();
  f.ctx.llm.resolveModelInfo = async () => { f.session.header.config.model = 'new-model'; return { context: { contextWindow: 16384 } }; };
  await run(f); assert.equal(f.state.calls, 0);
  assert.equal(f.engine.status(f.session).reason, 'request-changed-during-resolution');
});
test('abort before, during resolution, and ignored by summarizer cannot commit', async () => {
  for (const phase of ['before', 'resolve', 'summary']) {
    const f = fixture(); const controller = new AbortController();
    if (phase === 'before') controller.abort();
    if (phase === 'resolve') f.ctx.llm.resolveModelInfo = async () => { controller.abort(); return { context: { contextWindow: 262144 } }; };
    if (phase === 'summary') f.state.summary = async () => { controller.abort(); return 'ignored abort'; };
    await assert.rejects(run(f, 'pressure', controller.signal), { name: 'AbortError' });
    assert.equal(f.session.surface.replaceGeneration, 0);
    assert.equal(f.session.events.filter((e) => e.type === 'compaction/start').length,
      f.session.events.filter((e) => e.type === 'compaction/end').length);
  }
});
test('pruner runs only above the threshold and outside dry-run; remeasurement can skip LLM', async () => {
  const f = fixture(); let pruned = 0;
  f.state.toolResultPruner = { pruneSession(s) { pruned++; s.forcedPressure = 1; } };
  f.session.forcedPressure = 1; await run(f); assert.equal(pruned, 0);
  f.session.forcedPressure = 250000; await run(f); assert.equal(pruned, 1); assert.equal(f.state.calls, 0);
  assert.equal(f.engine.status(f.session).reason, 'pruning-sufficient');
  const dry = fixture({ dryRun: true }); dry.state.toolResultPruner = { pruneSession() { assert.fail('dry-run mutated history'); } };
  const count = dry.session.seq; await run(dry); assert.equal(dry.session.seq, count);
  assert.equal(dry.engine.status(dry.session).reason, 'dry-run');
});
test('summary-first pressure never prunes tools and still delegates real overflow', async () => {
  const f = fixture({ pruneToolResults: false, thresholdRatio: .9, outputReserveCap: 0, headroomTokens: 0 });
  f.state.toolResultPruner = { pruneSession() { assert.fail('summary-first pressure must not prune'); } };
  f.session.forcedPressure = 235928;
  await run(f); assert.equal(f.state.calls, 0);
  f.session.forcedPressure = 235929;
  await run(f); assert.equal(f.state.calls, 1);
  assert.equal(f.engine.status(f.session).thresholdTokens, 235929);
});
test('an active durable lock prevents pruning and model calls', async () => {
  const f = fixture(); f.session.log('compaction/start');
  f.state.toolResultPruner = { pruneSession() { assert.fail('must not mutate active compaction'); } };
  await run(f); assert.equal(f.state.calls, 0); assert.equal(f.engine.status(f.session).reason, 'compaction-busy');
});
test('stock mode delegates; exact model override opts in', async () => {
  const f = fixture({ mode: 'stock', modelPolicies: [{ provider: 'local', model: 'model', mode: 'policy' }] });
  f.session.header.config.provider = 'other'; await run(f); assert.deepEqual(f.state.stock, ['pressure']);
  f.session.header.config.provider = 'local'; await run(f); assert.equal(f.state.calls, 1);
});
test('manual compact bypasses cooldown, forwards command id and flushes', async () => {
  const f = fixture(); f.state.summary = async () => 'NO_SHRINK'; await assert.rejects(run(f));
  f.state.summary = async () => 'manual summary';
  assert(await f.engine.compactNow(f.agent, f.signal, 'command-test'));
  assert.equal(f.state.manual, 'command-test'); assert.equal(f.state.flushes, 1);
});
test('status/reset command is content-free and invalid capacity is visible', async () => {
  const f = fixture(); f.ctx.llm.resolveModelInfo = async () => ({ context: { contextWindow: 100 } });
  await run(f); assert.equal(f.engine.status(f.session).reason, 'invalid-pressure-budget');
  const command = f.state.commands[0];
  const response = command.handler({ agent: f.agent, rawInput: 'status' });
  assert.equal(response.kind, 'success'); assert(!response.text.includes('synthetic 1'));
  command.handler({ agent: f.agent, rawInput: 'reset' });
  assert.equal(f.engine.status(f.session).reason, 'retry-guard-reset');
});
test('only-system/only-checkpoint histories do not call summarizer', async () => {
  const f = fixture(); f.agent.session = new FakeSession(); f.agent.session.forcedPressure = 250000;
  f.agent.session.add('system/message', 240000); f.agent.session.checkpoint(141); f.agent.session.add('user/message', 1);
  await run(f); assert.equal(f.state.calls, 0);
});

// ---- model-switch check (DSH 0.2.2-rc.1+ compactPressure(..., requireBelowThreshold = true)) ----

test('switch: below the TARGET route threshold nothing runs, even where the native check would compact', async () => {
  const f = fixture(NINETY); // 252,000 tokens (251,000 history + 1,000 envelope); the native threshold is far lower than 90%
  f.ctx.llm.resolveModelInfo = async (provider, model) => ({ context: { contextWindow: model === 'big' ? 400000 : 262144 }, defaultMaxTokens: 32768 });
  const header = { ...f.session.header, config: { provider: 'local', model: 'big' } };
  assert.equal(await sw(f, header), null); assert.equal(f.state.calls, 0); assert.deepEqual(f.state.stock, []);
  const status = f.engine.status(f.session);
  assert.equal(status.reason, 'below-threshold'); assert.equal(status.via, 'model-switch'); assert.equal(status.thresholdTokens, 360000);
  assert.equal(status.model, 'big'); // the proposed route, not the committed one
});

test('switch: over the target threshold compacts once and reports the transaction', async () => {
  const f = fixture(NINETY); // 252,000 >= 235,929
  assert(await sw(f)); assert.equal(f.state.calls, 1);
  const status = f.engine.status(f.session);
  assert.equal(status.reason, 'compacted'); assert.equal(status.via, 'model-switch');
  assert(status.pressureAfterTokens < status.thresholdTokens);
});

test('switch: failure surfaces natively and neither poisons nor inherits the background-check guard', async () => {
  const f = fixture(NINETY); f.state.summary = async () => 'NO_SHRINK';
  await assert.rejects(sw(f), /not smaller/); await assert.rejects(sw(f), /not smaller/);
  assert.equal(f.state.calls, 2); // no cooldown between deliberate switches
  assert.equal(f.engine.status(f.session).reason, 'switch-compaction-failed');
  f.state.summary = async () => 'ok';
  assert(await run(f)); assert.equal(f.state.calls, 3); // ...and the background check was never put on cooldown
  const g = fixture(NINETY); g.state.summary = async () => 'NO_SHRINK';
  await assert.rejects(run(g)); assert.equal(await run(g), null); assert.equal(g.state.calls, 1); // cooldown holds the background check
  g.state.summary = async () => 'ok';
  assert(await sw(g)); assert.equal(g.state.calls, 2); // ...but never a switch
});

test('switch: retries inside the native attempt budget, judged against the target threshold', async () => {
  const build = (extra = {}) => {
    const f = fixture({ ...NINETY, retainTokens: 40000, ...extra });
    f.ctx.llm.resolveModelInfo = async () => ({ context: { contextWindow: 60000 }, defaultMaxTokens: 1000 }); // threshold 54,000
    f.agent.session = surface(new FakeSession(), 1000, 30000, 30000, 30000, 3000); // 95,000
    f.state.checkpointTokens = 30000; // the first summary still leaves 65,000: above the threshold
    return f;
  };
  const f = build();
  assert(await sw(f)); assert.equal(f.state.calls, 2); // 95,000 -> 65,000 -> 35,000
  assert.equal(f.engine.status(f.agent.session).reason, 'compacted');
  const single = build({ basic: { compactionRetries: 0 } }); // one attempt, like native compactionRetries: 0
  await assert.rejects(sw(single), /still above threshold after 1 compaction attempts/); assert.equal(single.state.calls, 1);
  assert.equal(single.engine.status(single.agent.session).reason, 'switch-still-above-threshold');
});

test('switch: no safe range is refused with the native wording, also after a first attempt', async () => {
  const f = fixture(NINETY); f.agent.session = surface(new FakeSession(), 1000, 300000); // one user node: nothing older to summarize
  await assert.rejects(sw(f), /no safe compaction range can reduce context below threshold/); assert.equal(f.state.calls, 0);
  assert.equal(f.engine.status(f.agent.session).reason, 'no-older-history');
  const g = fixture(NINETY); g.ctx.llm.resolveModelInfo = async () => ({ context: { contextWindow: 100000 }, defaultMaxTokens: 1000 });
  g.agent.session = surface(new FakeSession(), 1000, 70000, 40000); g.state.checkpointTokens = 60000; // 102,000 left: only the checkpoint remains
  await assert.rejects(sw(g), /no safe compaction range/); assert.equal(g.state.calls, 1);
  assert.equal(g.engine.status(g.agent.session).reason, 'insufficient-fresh-history');
});

test('switch: unusable policy budget, live lock and stock routes defer to the native check', async () => {
  const unusable = fixture(NINETY); unusable.ctx.llm.resolveModelInfo = async () => ({}); // capacity unknown: never invent a window
  assert.equal(await sw(unusable), null); assert.deepEqual(unusable.state.stock, ['model-switch']);
  assert.equal(await run(unusable), null); assert.deepEqual(unusable.state.stock, ['model-switch']); // the background check only skips
  assert.equal(unusable.engine.status(unusable.session).reason, 'invalid-pressure-budget');
  const busy = fixture(NINETY); busy.session.log('compaction/start');
  assert.equal(await sw(busy), null); assert.deepEqual(busy.state.stock, ['model-switch']); assert.equal(busy.state.calls, 0);
  const stock = fixture({ ...NINETY, mode: 'stock' });
  assert.equal(await sw(stock), null); assert.deepEqual(stock.state.stock, ['model-switch']);
  assert.equal(stock.engine.status(stock.session).via, 'model-switch');
});

test('switch: dry-run observes only; an in-flight background check makes a switch fail instead of guessing', async () => {
  const dry = fixture({ ...NINETY, dryRun: true }); const count = dry.session.seq;
  assert.equal(await sw(dry), null); assert.equal(dry.session.seq, count); assert.equal(dry.state.calls, 0);
  assert.equal(dry.engine.status(dry.session).reason, 'dry-run');
  const f = fixture(NINETY); let finish;
  f.state.summary = () => new Promise((resolve) => { finish = resolve; });
  const background = run(f);
  await new Promise((resolve) => setImmediate(resolve));
  await assert.rejects(sw(f), /already in progress/);
  finish('done'); await background;
});

test('switch: cancellation before or during resolution never opens a transaction', async () => {
  for (const phase of ['before', 'resolve']) {
    const f = fixture(NINETY); const controller = new AbortController();
    if (phase === 'before') controller.abort();
    else f.ctx.llm.resolveModelInfo = async () => { controller.abort(); return { context: { contextWindow: 262144 } }; };
    await assert.rejects(sw(f, undefined, controller.signal), { name: 'AbortError' });
    assert.equal(f.state.calls, 0); assert.equal(f.session.surface.replaceGeneration, 0);
  }
});

test('an unroutable envelope is native, and the policy does not override compactIfNeeded (overflow stays host code)', async () => {
  const f = fixture(NINETY);
  assert.equal(await f.engine.compactPressure(f.agent, { config: {} }, f.signal, false), null);
  assert.deepEqual(f.state.stock, ['pressure']);
  assert.equal(Object.hasOwn(Object.getPrototypeOf(f.engine), 'compactIfNeeded'), false);
});

// ---- review hardening: what gets priced, boundaries, per-route budgets, lock and dry-run edges ----

test('switch: the PROPOSED envelope is what the meter prices, before and after compaction', async () => {
  // The target route prices the same history higher (tools/images): 252,000 + 20,000 crosses 235,929
  // although the committed header alone does not. A policy that priced the session's own header would
  // wave the switch through and send an over-full prompt to the new route.
  const f = fixture(NINETY); f.session.prices.set(f.session.surface.nodes[1], 200000); // 211,000 history -> 212,000 own
  const proposed = { ...f.session.header, config: { ...f.session.header.config, surcharge: 30000 } }; // 242,000 on the target
  assert(f.session.measure().totalTokens < 235929);
  assert(await sw(f, proposed)); assert.equal(f.state.calls, 1);
  assert(f.state.measured.length >= 2); assert(f.state.measured.every((header) => header === proposed), 'every measurement used the proposed envelope');
  assert(f.state.logs.some((line) => line.includes('"reason":"summarizing"') && line.includes('"pressureTokens":242000')), 'priced 242,000 on the target before compacting');
  assert.equal(f.engine.status(f.session).pressureAfterTokens, 42100); // 12,100 history + 30,000 target surcharge: still the proposed envelope afterwards
  // And the committed header does not leak the surcharge into the background check.
  const g = fixture(NINETY); g.session.prices.set(g.session.surface.nodes[1], 200000);
  assert.equal(await run(g), null); assert(g.state.measured.length >= 1);
  assert(g.state.measured.every((header) => header === g.session.header), 'the background check prices the committed envelope');
});

test('switch: success needs the result strictly BELOW the threshold, like the native check', async () => {
  const exactly = fixture({ ...NINETY, basic: { compactionRetries: 0 } });
  exactly.state.summary = async () => { exactly.session.forcedPressure = 235929; return 'ok'; }; // == floor(262144 * .9)
  await assert.rejects(sw(exactly), /still above threshold after 1 compaction attempts \(235929 estimated tokens >= threshold 235929\)/);
  const below = fixture({ ...NINETY, basic: { compactionRetries: 0 } });
  below.state.summary = async () => { below.session.forcedPressure = 235928; return 'ok'; };
  assert(await sw(below)); assert.equal(below.engine.status(below.session).reason, 'compacted');
});

test('switch: a per-route compactionRetries override of the host config sets the attempt budget', async () => {
  const build = (modelPolicies) => {
    const f = fixture({ ...NINETY, retainTokens: 40000, basic: { compactionRetries: 1, modelPolicies } });
    f.ctx.llm.resolveModelInfo = async () => ({ context: { contextWindow: 60000 }, defaultMaxTokens: 1000 });
    f.agent.session = surface(new FakeSession(), 1000, 30000, 30000, 30000, 3000); f.state.checkpointTokens = 30000;
    return f;
  };
  const exact = build([{ provider: 'local', model: 'model', compactionRetries: 0 }]); // route says 1 attempt, default says 2
  await assert.rejects(sw(exact), /after 1 compaction attempts/); assert.equal(exact.state.calls, 1);
  const other = build([{ provider: 'local', model: 'someone-else', compactionRetries: 0 }]); // not this route: default applies
  assert(await sw(other)); assert.equal(other.state.calls, 2);
});

test('switch: an open transaction only matters when a compaction would be needed', async () => {
  const below = fixture(NINETY); below.session.log('compaction/start'); // stale marker, history under the threshold
  below.session.forcedPressure = 100000;
  assert.equal(await sw(below), null); assert.deepEqual(below.state.stock, []); assert.equal(below.engine.status(below.session).reason, 'below-threshold');
  const above = fixture(NINETY); above.session.log('compaction/start');
  assert.equal(await sw(above), null); assert.deepEqual(above.state.stock, ['model-switch']); // native decides (and refuses)
});

test('switch: dry-run never reaches the native check, even for a route the policy cannot price or a busy session', async () => {
  const unusable = fixture({ ...NINETY, dryRun: true }); unusable.ctx.llm.resolveModelInfo = async () => ({});
  assert.equal(await sw(unusable), null); assert.deepEqual(unusable.state.stock, []);
  assert.equal(unusable.engine.status(unusable.session).reason, 'invalid-pressure-budget');
  const busy = fixture({ ...NINETY, dryRun: true }); busy.session.log('compaction/start');
  assert.equal(await sw(busy), null); assert.deepEqual(busy.state.stock, []); assert.equal(busy.engine.status(busy.session).reason, 'compaction-busy');
  const noRange = fixture({ ...NINETY, dryRun: true }); noRange.agent.session = surface(new FakeSession(), 1000, 300000);
  assert.equal(await sw(noRange), null); assert.equal(noRange.state.calls, 0); // observed, not refused
});

test('cancellation observed after model resolution rejects even when nothing would compact', async () => {
  for (const check of [(f, signal) => run(f, 'pressure', signal), (f, signal) => sw(f, undefined, signal)]) {
    const f = fixture(NINETY); f.session.forcedPressure = 1000; // far below the threshold: only the post-resolution check can notice
    const controller = new AbortController();
    f.ctx.llm.resolveModelInfo = async () => { controller.abort(); return { context: { contextWindow: 262144 } }; };
    await assert.rejects(check(f, controller.signal), { name: 'AbortError' });
    assert.equal(f.state.calls, 0);
  }
});
