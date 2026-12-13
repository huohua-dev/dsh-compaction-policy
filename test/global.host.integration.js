import test from 'node:test';
import assert from 'node:assert/strict';
import { Context } from '@deepseek-ai/cordis';
import TokenMeter from '@deepseek-ai/dsh-token-meter';
import ToolResultPruner from '@deepseek-ai/dsh-compaction-tool-result-pruner';
import { BasicCompactionEngine as Basic } from '@deepseek-ai/dsh-compaction-basic';
import { toolPairingBalancedBefore, toolPairingBalancedAfter } from '@deepseek-ai/dsh-compaction';
import { createPolicyEngine } from '../src/engine.js';
import { installGlobalAdapter as install, VERIFIED_BASIC_METHOD_HASHES, GLOBAL_DEFAULTS } from '../src/global-adapter.js';
import GlobalPlugin, { HOST_VERSIONS } from '../src/global.js';
import { mountSessionLayer, createSession, watchAppends } from './host-session.js';

// compactPressure is the one patched seam; every other host method must keep its identity.
const original = Basic.prototype.compactPressure;
const originalDescriptor = Object.getOwnPropertyDescriptor(Basic.prototype, 'compactPressure');
const untouched = Object.fromEntries(['compactIfNeeded', 'compactRegion', 'regionDependencies', 'summarize', 'compactNow', '_registerAutomaticCompaction']
  .map(name => [name, Basic.prototype[name]]));
const inputs = { BasicCompactionEngine: Basic, toolPairingBalancedBefore, toolPairingBalancedAfter, expectedHashes: VERIFIED_BASIC_METHOD_HASHES };
const config = { ...GLOBAL_DEFAULTS, retainTokens: 0 };
const events = (s, type) => s.snapshotEvents().filter(e => e.type === type);
async function fixture({ Engine = Basic, isPolicy = false, auto = true, words = 120000, ctx = new Context() } = {}) {
  const state = { requests: [], output: '## Current work\nSynthetic native checkpoint.', projections: [], logs: [], hooks: [], flushes: 0, models: {} };
  ctx.provide('logger', { info: s => state.logs.push(s), warn: s => state.logs.push(s) });
  ctx.provide('sessions', { async flush() { state.flushes++; } });
  await mountSessionLayer(ctx);
  // Observe projection registrations without replacing the real registry.
  const register = ctx.sessionProjections.register.bind(ctx.sessionProjections);
  ctx.sessionProjections.register = d => { state.projections.push(d.key); return register(d); };
  ctx.provide('llm', {
    async resolveModelInfo(provider, model) {
      if (state.resolveWait) await state.resolveWait;
      return state.models[`${provider}/${model}`] ?? { context: { contextWindow: 262144 }, defaultMaxTokens: 131072 };
    },
    imageRequestPricing() { return undefined; },
    async *stream(options) {
      state.requests.push(options);
      // `outputFor(n)` fixes request n's text when it STARTS, so a gated request cannot pick up a later change.
      const text = state.outputFor ? state.outputFor(state.requests.length) : state.output;
      state.started?.();
      if (state.streamWait) await state.streamWait;
      yield { type: 'text-delta', index: 0, text };
      yield { type: 'finish', reason: { kind: 'stop' } };
      state.afterStream?.();
    },
  });
  const meter = new TokenMeter(ctx);
  // Observe registrations without modifying the host implementation.
  const on = ctx.on.bind(ctx);
  ctx.on = function(name, ...args) { state.hooks.push(name); return on(name, ...args); };
  const engine = new Engine(ctx, isPolicy ? { basic: { auto, retainTokens: 0 }, retainTokens: 0 } : { auto, retainTokens: 0 });
  const session = createSession(ctx, 'synthetic-runtime-adapter');
  session.append('turn/start', { turn: 1 });
  session.append('system/message', { message: { role: 'system', content: [{ type: 'text', text: 'Synthetic.' }] } }, { surfaceOp: 'append' });
  session.append('user/message', { role: 'user', content: [{ type: 'text', text: 'history '.repeat(words) }] }, { surfaceOp: 'append' });
  session.append('user/message', { role: 'user', content: [{ type: 'text', text: 'latest instruction' }] }, { surfaceOp: 'append' });
  session.append('request/header', { header: { config: { provider: 'synthetic', model: 'model', maxTokens: 131072, reasoningEffort: 'max' } }, reason: 'proof' });
  const agent = { ctx, session, options: { provider: 'synthetic', model: 'model', maxTokens: 131072, reasoningEffort: 'max' }, async runMaintenance(cb) { return cb(new AbortController().signal); } };
  return { ctx, state, engine, service: ctx.compaction, meter, session, agent, signal: new AbortController().signal };
}
function enable(f, policy = config) { return install({ ...inputs, ctx: f.ctx, policy }); }
// The host's own model-switch hook (DSH 0.3.0-rc.1: the `agent/pre-step` listener, for the
// step's selected route): it prices the header of the NEWLY SELECTED route and refuses the
// switch when compaction fails. It resolves to the selection when the step may proceed.
const switchTo = (f, model, signal = f.signal) => {
  const selection = { provider: 'synthetic', model, reasoningEffort: 'max' };
  return f.ctx.waterfall('agent/pre-step', { agent: f.agent, signal, modelSelection: selection }, () => selection);
};
const smallWindow = { context: { contextWindow: 100000 }, defaultMaxTokens: 4096 };
// DSH 0.3.0-rc.1 assistant messages carry the route that produced them (Basic's answered-route projection reads it).
const answeredBy = { kind: 'model', provider: 'synthetic', model: 'model' };
// The ordinary between-step check: the step keeps the committed route, so Basic runs its pressure dispatch.
const preStep = (f, signal = f.signal) => f.ctx.waterfall('agent/pre-step', { agent: f.agent, signal,
  modelSelection: { provider: 'synthetic', model: 'model', reasoningEffort: 'max' } }, () => 'next');
const switchRefused = (pattern) => (error) => error.name === 'LlmError' && error.code === 'MODEL_SWITCH_COMPACTION_FAILED' && pattern.test(error.message);
function deferred() { let resolve; const promise = new Promise(r => resolve = r); return { promise, resolve }; }

// node:test top-level tests run sequentially by default; global prototype mutation
// is contained to this single subprocess and always restored in finally blocks.
test('existing Basic listener receives native policy; no service/listener/projection duplication', async () => {
  const f = await fixture(); const hooks = [...f.state.hooks], projections = [...f.state.projections];
  const before = structuredClone(f.session.requestHeader());
  const installed = enable(f);
  try {
    assert.equal(await preStep(f), 'next');
    assert.equal(f.state.requests.length, 1);
    assert.equal(events(f.session, 'compaction/start').length, 1);
    assert.equal(events(f.session, 'compaction/summary').length, 1);
    assert.equal(events(f.session, 'compaction/end').length, 1);
    const e = events(f.session, 'compaction/summary')[0];
    assert.equal(e.data.llmStreamCall, true);
    assert.equal(e.data.maxTokens, 65536);
    const body = f.session.eventAt(e.seq + 1);
    assert.equal(body.data.source.kind, 'compact-checkpoint');
    assert.equal(body.data.source.compactionId, e.data.compactionId);
    assert.match(body.data.content[0].text, /<compacted-summary>/);
    assert.deepEqual(f.state.hooks, hooks);
    assert.deepEqual(f.state.projections, projections);
    assert.equal(f.ctx.compaction[Symbol.for('cordis.original')], f.engine);
    assert.deepEqual(f.session.requestHeader(), before);
    assert.equal(f.agent.options.maxTokens, 131072);
    assert.equal(f.state.requests[0].maxTokens, 65536);
  } finally { assert.equal(await installed.dispose(), 'restored'); }
  assert.deepEqual(Object.getOwnPropertyDescriptor(Basic.prototype, 'compactPressure'), originalDescriptor);
});

test('only the pressure seam is patched; overflow, manual and summary methods keep host identity', async () => {
  const f = await fixture(); const installed = enable(f);
  try {
    assert.notEqual(Basic.prototype.compactPressure, original);
    for (const [name, method] of Object.entries(untouched)) assert.equal(Basic.prototype[name], method, name);
  } finally { await installed.dispose(); }
  assert.equal(Basic.prototype.compactPressure, original);
});

test('future Basic, Cordis realm proxy, and independent runtime isolation', async () => {
  const root = new Context();
  const installed = install({ ...inputs, ctx: root, policy: config });
  try {
    const f = await fixture({ ctx: root, words: 50000 });
    const other = await fixture({ words: 50000 });
    assert(f.meter.measure(f.session).totalTokens > 65536);
    assert(f.meter.measure(f.session).totalTokens < 235929);
    assert.equal(await f.service.compactIfNeeded(f.agent, 'pressure', f.signal), null);
    assert.equal(f.state.requests.length, 0);
    await other.service.compactIfNeeded(other.agent, 'pressure', other.signal);
    assert.equal(other.state.requests.length, 1);
  } finally { await installed.dispose(); }
});

test('separate roots can own different policies; disabling one leaves the other enabled', async () => {
  const a = await fixture({ words: 50000 }), b = await fixture({ words: 50000 });
  const ia = enable(a), ib = enable(b, { ...config, thresholdRatio: .3 });
  try {
    assert.equal(await a.engine.compactIfNeeded(a.agent, 'pressure', a.signal), null);
    assert(await b.engine.compactIfNeeded(b.agent, 'pressure', b.signal));
    assert.equal(await ia.dispose(), 'active-other-roots');
    assert.notEqual(Basic.prototype.compactPressure, original);
  } finally { await ia.dispose(); await ib.dispose(); }
  assert.equal(Basic.prototype.compactPressure, original);
});

test('custom subclass and current Policy subclass super bypass adapter without recursion', async () => {
  class Custom extends Basic { async compactIfNeeded(...args) { this.calls = (this.calls ?? 0) + 1; return super.compactIfNeeded(...args); } }
  const a = await fixture({ Engine: Custom, words: 50000 }); const ia = enable(a);
  try { assert(await a.engine.compactIfNeeded(a.agent, 'pressure', a.signal)); assert.equal(a.engine.calls, 1); } finally { await ia.dispose(); }
  class SeamOverride extends Basic { async compactPressure(...args) { this.seen = true; return super.compactPressure(...args); } }
  const c = await fixture({ Engine: SeamOverride, words: 50000 }); const ic = enable(c);
  try { assert(await c.engine.compactIfNeeded(c.agent, 'pressure', c.signal)); assert.equal(c.engine.seen, true); } finally { await ic.dispose(); }
  const Policy = createPolicyEngine(inputs);
  const b = await fixture({ Engine: Policy, isPolicy: true, words: 50000 }); const ib = enable(b);
  try {
    assert.equal(await b.engine.compactIfNeeded(b.agent, 'pressure', b.signal), null);
    assert.equal(b.engine.status(b.session).thresholdTokens, 222822);
    assert.equal(b.state.requests.length, 0);
    assert(await b.engine.compactIfNeeded(b.agent, 'context-overflow', b.signal));
  } finally { await ib.dispose(); }
});

test('facade mode=stock and overflow use captured super; original overflow listener authorizes retry', async () => {
  const f = await fixture({ words: 50000 }); const installed = enable(f, { ...config, mode: 'stock' });
  try { assert(await f.engine.compactIfNeeded(f.agent, 'pressure', f.signal)); } finally { await installed.dispose(); }
  const g = await fixture({ words: 50000 }); const ig = enable(g);
  try {
    assert.equal(await g.engine.compactIfNeeded(g.agent, 'pressure', g.signal), null);
    assert.deepEqual(await g.ctx.waterfall('agent/request-error', { agent: g.agent, failure: { code: 'CONTEXT_WINDOW_EXCEEDED' }, signal: g.signal }, () => ({ kind: 'original-error' })), { kind: 'retry' });
    assert.equal(g.state.requests.length, 1);
  } finally { await ig.dispose(); }
});

test('stock auto:false and manual method remain untouched', async () => {
  const f = await fixture({ auto: false }); const installed = enable(f);
  try {
    assert(!f.state.hooks.includes('agent/pre-step'));
    assert.equal(await preStep(f), 'next');
    assert.equal(f.state.requests.length, 0);
    f.session.append('turn/end', { turn: 1 });
    assert(await f.service.compactNow(f.agent, f.signal, 'proof-command'));
    assert.equal(f.state.flushes, 1);
    assert.equal(events(f.session, 'compaction/summary')[0].data.sourceCommandId, 'proof-command');
  } finally { await installed.dispose(); }
});

test('duplicate installation, pin mismatch, unknown wrapper fail closed', async () => {
  const f = await fixture();
  // Every fingerprint is a hard gate: the seam, the dispatcher and the listener wiring alike.
  for (const name of Object.keys(VERIFIED_BASIC_METHOD_HASHES)) {
    assert.throws(() => install({ ...inputs, ctx: f.ctx, policy: config, expectedHashes: { ...VERIFIED_BASIC_METHOD_HASHES, [name]: 'wrong' } }), new RegExp(`${name} differs from`), name);
  }
  const installed = enable(f);
  try { assert.throws(() => enable(f), /already installed/); } finally { await installed.dispose(); }
  function foreign(...args) { return original.apply(this, args); }
  Basic.prototype.compactPressure = foreign;
  try { assert.throws(() => enable(f), /foreign method patch/); assert.equal(Basic.prototype.compactPressure, foreign); } finally { Basic.prototype.compactPressure = original; }
});

test('out-of-order rollback does not clobber a foreign wrapper; inactive tombstone then CAS restore', async () => {
  const f = await fixture({ words: 50000 }); const installed = enable(f);
  const wrapped = Basic.prototype.compactPressure;
  let foreignCalls = 0;
  function foreign(...args) { foreignCalls++; return wrapped.apply(this, args); }
  Basic.prototype.compactPressure = foreign;
  assert.equal(await installed.dispose(), 'inactive-foreign-wrapper-retained');
  try {
    assert.equal(Basic.prototype.compactPressure, foreign);
    assert.throws(() => enable(f), /foreign wrapper above/);
    assert(await f.engine.compactIfNeeded(f.agent, 'pressure', f.signal));
    assert.equal(foreignCalls, 1);
    Basic.prototype.compactPressure = wrapped; // Simulate foreign disposer popping itself.
    await f.engine.compactIfNeeded(f.agent, 'pressure', f.signal);
    assert.equal(Basic.prototype.compactPressure, original);
  } finally { Basic.prototype.compactPressure = original; }
});

test('unload drains admitted summary without abort and serializes same-session pressure calls', async () => {
  const f = await fixture(); const gate = deferred(), started = deferred();
  f.state.streamWait = gate.promise; f.state.started = started.resolve;
  const installed = enable(f);
  const pending = f.engine.compactIfNeeded(f.agent, 'pressure', f.signal);
  await started.promise;
  assert.equal(await f.engine.compactIfNeeded(f.agent, 'pressure', f.signal), null);
  const cancelled = new AbortController(); cancelled.abort();
  await assert.rejects(f.engine.compactIfNeeded(f.agent, 'pressure', cancelled.signal), { name: 'AbortError' });
  // A model-switch check must wait for its own answer instead of being dropped like a
  // duplicate background check, and cancellation still wins while it waits.
  const queuedController = new AbortController();
  const queued = f.engine.compactPressure(f.agent, f.session.requestHeader(), queuedController.signal, true);
  queuedController.abort();
  await assert.rejects(queued, { name: 'AbortError' }); // Must reject BEFORE releasing the running summary.
  const disposing = installed.dispose(); let disposed = false; disposing.then(() => disposed = true);
  assert.throws(() => enable(f), /already installed.*draining/);
  const stockAfter = f.engine.compactIfNeeded(f.agent, 'pressure', f.signal);
  await Promise.resolve(); assert.equal(disposed, false);
  gate.resolve();
  assert(await pending);
  assert.equal(await stockAfter, null);
  assert.equal(await disposing, 'restored');
  assert.equal(f.signal.aborted, false);
  assert.equal(f.state.requests.length, 1);
  assert.equal(events(f.session, 'compaction/summary').length, 1);
});

test('policy retry guard survives calls and never touches confirmed overflow (native path)', async () => {
  const f = await fixture(); f.state.output = 'x'.repeat(1000000); const installed = enable(f);
  try {
    await assert.rejects(f.engine.compactIfNeeded(f.agent, 'pressure', f.signal), /not smaller/);
    for (let i = 0; i < 4; ++i) assert.equal(await f.service.compactIfNeeded(f.agent, 'pressure', f.signal), null);
    assert.equal(f.state.requests.length, 1);
    f.state.output = 'Recovered checkpoint';
    assert(await f.engine.compactIfNeeded(f.agent, 'context-overflow', f.signal));
    assert.equal(f.state.requests.length, 2);
  } finally { await installed.dispose(); }
});

test('native final-measurement signal guard: 12 post-stream cancellation boundaries', async () => {
  for (let ticks = 1; ticks <= 12; ticks++) {
    const f = await fixture(); const c = new AbortController(); const installed = enable(f);
    let committedAfterAbort = false;
    watchAppends(f.session, 'compaction/summary', () => { if (c.signal.aborted) committedAfterAbort = true; });
    f.state.afterStream = () => { let n = ticks; const tick = () => --n === 0 ? c.abort() : queueMicrotask(tick); queueMicrotask(tick); };
    try {
      try { await f.engine.compactIfNeeded(f.agent, 'pressure', c.signal); } catch (e) { assert.equal(e.name, 'AbortError'); }
      assert.equal(committedAfterAbort, false, `ticks=${ticks}`);
      assert.equal(events(f.session, 'compaction/start').length, events(f.session, 'compaction/end').length);
    } finally { await installed.dispose(); }
  }
});

test('pre-aborted pressure and model-switch checks never open a native transaction', async () => {
  const f = await fixture(); const installed = enable(f); const c = new AbortController(); c.abort();
  try {
    await assert.rejects(f.engine.compactIfNeeded(f.agent, 'pressure', c.signal), { name: 'AbortError' });
    await assert.rejects(f.engine.compactPressure(f.agent, f.session.requestHeader(), c.signal, true), { name: 'AbortError' });
    assert.equal(events(f.session, 'compaction/start').length, 0);
    assert.equal(f.state.requests.length, 0);
  } finally { await installed.dispose(); }
});

test('90% boundary is policy-only: 234K stays, 236K summarizes with same 128K output config', async () => {
  for (const [words, shouldSummarize] of [[117000, false], [118000, true]]) {
    const f = await fixture({ words }); const installed = enable(f);
    try {
      const measured = f.meter.measure(f.session).totalTokens;
      assert.equal(measured >= 235929, shouldSummarize);
      const result = await f.engine.compactIfNeeded(f.agent, 'pressure', f.signal);
      assert.equal(result !== null, shouldSummarize);
      assert.equal(f.session.requestHeader().config.maxTokens, 131072);
    } finally { await installed.dispose(); }
  }
});

test('isolated preset-like realms under same runtime root are both covered without rebinding', async () => {
  const root = new Context();
  const realm = () => ['compaction', 'tokenMeter', 'sessionProjections', 'sessionData', 'sessions', 'llm', 'logger'].reduce((ctx, name) => ctx.isolate(name), root);
  const a = await fixture({ ctx: realm(), words: 50000 });
  const installed = install({ ...inputs, ctx: root, policy: config });
  try {
    const b = await fixture({ ctx: realm(), words: 50000 });
    assert.notEqual(a.engine, b.engine);
    assert.equal(a.ctx[Context.root], b.ctx[Context.root]);
    assert.equal(await a.service.compactIfNeeded(a.agent, 'pressure', a.signal), null);
    assert.equal(await b.service.compactIfNeeded(b.agent, 'pressure', b.signal), null);
    assert.equal(a.state.requests.length + b.state.requests.length, 0);
  } finally { await installed.dispose(); }
});

test('own foreign transaction hook is respected, not silently adapted', async () => {
  const f = await fixture({ words: 50000 }); let calls = 0;
  f.engine.compactRegion = async () => { calls++; return 'custom-region'; };
  const installed = enable(f);
  try {
    await assert.rejects(f.engine.compactIfNeeded(f.agent, 'pressure', f.signal), /still above threshold/);
    assert(calls > 0); // Stock retries; policy would have returned null below 90%.
  } finally { await installed.dispose(); }
});

test('global default emits native summary without pruning tool middles even with real pruner installed', async () => {
  const f = await fixture(); new ToolResultPruner(f.ctx);
  const s = f.session;
  s.append('step/start', { turn: 1, step: 1 });
  const block = { type: 'tool-call', id: 'retained-read', name: 'read', arguments: '{}' };
  s.append('assistant/message', { turn: 1, step: 1, message: { role: 'assistant', source: answeredBy, content: [block] },
    stream: [{ type: 'chunk', time: 0, chunk: { type: 'block-end', index: 0, block } },
      { type: 'chunk', time: 1, chunk: { type: 'finish', reason: { kind: 'tool-calls' } } }] }, { surfaceOp: 'append' });
  const text = 'retain this latest tool output '.repeat(2000);
  const result = s.append('tool/result', { turn: 1, step: 1, message: { role: 'tool',
    source: { kind: 'tool', callId: 'retained-read' }, toolCallId: 'retained-read',
    content: [{ type: 'text', text }] } }, { surfaceOp: 'append' });
  s.append('step/end', { turn: 1, step: 1 });
  const installed = enable(f);
  try {
    assert(await f.service.compactIfNeeded(f.agent, 'pressure', f.signal));
    assert.equal(events(s, 'compaction/prune').length, 0);
    assert.equal(events(s, 'compaction/summary').length, 1);
    assert(s.surface.nodes.includes(result.seq));
    assert.equal(s.eventAt(result.seq).data.message.content[0].text, text);
  } finally { await installed.dispose(); }
});

test('invalid global config and non-pressure foreign method patches leave host untouched', async () => {
  const f = await fixture();
  for (const policy of [{ pruneToolResults: 'false' }, { basic: { maxTokens: 1 } }, { thresholdRatio: 2 }]) {
    assert.throws(() => enable(f, policy));
    assert.equal(Basic.prototype.compactPressure, original);
  }
  const summarize = Basic.prototype.summarize;
  Basic.prototype.summarize = async () => 'foreign';
  try { assert.throws(() => enable(f), /summarize differs/); }
  finally { Basic.prototype.summarize = summarize; }
  assert.equal(Basic.prototype.compactPressure, original);
});

test('a later foreign summary method is respected and status exposes fallback instead of stale policy', async () => {
  const f = await fixture({ words: 50000 }); const installed = enable(f);
  const summarize = Basic.prototype.summarize; let foreignCalls = 0;
  try {
    await f.service.compactIfNeeded(f.agent, 'pressure', f.signal);
    assert.equal(installed.status(f.service, f.session).thresholdTokens, 235929);
    Basic.prototype.summarize = function (...args) { foreignCalls++; return summarize.apply(this, args); };
    assert(await f.service.compactIfNeeded(f.agent, 'pressure', f.signal));
    assert.equal(foreignCalls, 1);
    assert.equal(installed.status(f.service, f.session).reason, 'host-method-changed-after-activation');
  } finally { Basic.prototype.summarize = summarize; await installed.dispose(); }
});

test('actual Cordis plugin activation and disposal preserve service identity and clean command', async () => {
  const f = await fixture({ words: 50000 }); const commands = [];
  f.ctx.provide('commands', { register(command) { commands.push(command); return () => commands.splice(commands.indexOf(command), 1); } });
  f.ctx.provide('agentPresets', { serviceFor(agent, name) { assert.equal(name, 'compaction'); return f.service; } });
  const fiber = f.ctx.plugin(GlobalPlugin, {});
  try {
    await fiber;
    assert.notEqual(Basic.prototype.compactPressure, original);
    assert.equal(commands.length, 1);
    assert.equal(f.ctx.compaction[Symbol.for('cordis.original')], f.engine);
    await f.service.compactIfNeeded(f.agent, 'pressure', f.signal);
    const response = commands[0].handler({ agent: f.agent, rawInput: 'status' });
    assert.equal(response.kind, 'success');
    const status = JSON.parse(response.text);
    assert.equal(status.reason, 'below-threshold');
    assert.equal(status.thresholdTokens, 235929);
    assert.equal(status.requestedOutputTokens, 131072);
    assert.equal(commands[0].handler({ agent: f.agent, rawInput: 'invalid' }).kind, 'error');
    const reset = commands[0].handler({ agent: f.agent, rawInput: 'reset' });
    assert.equal(reset.kind, 'success');
    assert.equal(JSON.parse(reset.text).reason, 'retry-guard-reset');
  } finally { await fiber.dispose(); }
  assert.equal(commands.length, 0);
  assert.equal(Basic.prototype.compactPressure, original);
});

test('actual Cordis plugin stays loaded but inert when any verified Basic method drifts', async () => {
  // Future host upgrades that really move a seam - the patched method itself, the
  // dispatcher, the summary hook or the listener wiring - must degrade to stock
  // compaction with a diagnosable status, not fail plugin startup.
  for (const drifted of Object.keys(VERIFIED_BASIC_METHOD_HASHES)) {
    const f = await fixture({ words: 50000 }); const commands = [];
    f.ctx.provide('commands', { register(command) { commands.push(command); return () => commands.splice(commands.indexOf(command), 1); } });
    f.ctx.provide('agentPresets', { serviceFor() { throw new Error('disabled status must not need an engine'); } });
    const real = Basic.prototype[drifted];
    const foreign = function foreignDrift() { return 'foreign'; };
    Basic.prototype[drifted] = foreign;
    let fiber;
    try {
      fiber = f.ctx.plugin(GlobalPlugin, {});
      await fiber;
      // Nothing was wrapped: the seam is either pristine or the foreign function we planted.
      assert.equal(Basic.prototype.compactPressure, drifted === 'compactPressure' ? foreign : original, drifted);
      assert.equal(commands.length, 1, drifted);
      const response = commands[0].handler({ agent: f.agent, rawInput: 'status' });
      assert.equal(response.kind, 'success', drifted);
      const status = JSON.parse(response.text);
      assert.equal(status.enabled, false, drifted);
      assert.equal(status.reason, 'unsupported-host', drifted);
      assert.match(status.message, new RegExp(`${drifted} differs from the verified host`), drifted);
      assert.deepEqual(status.hostVersions, HOST_VERSIONS, drifted);
      assert.equal(commands[0].handler({ agent: f.agent, rawInput: 'reset' }).kind, 'success', drifted);
    } finally {
      if (fiber) await fiber.dispose();
      Basic.prototype[drifted] = real;
    }
    assert.equal(commands.length, 0, drifted);
    assert.equal(Basic.prototype[drifted], real, drifted);
    assert.equal(Basic.prototype.compactPressure, original, drifted);
  }
});

test('published package resolves global entry and rejects removed preset entrypoints', async () => {
  assert.equal((await import('dsh-compaction-policy/global')).default, GlobalPlugin);
  for (const entry of ['legacy', 'preset']) {
    await assert.rejects(import(`dsh-compaction-policy/${entry}`), { code: 'ERR_PACKAGE_PATH_NOT_EXPORTED' });
  }
});

// ---- DSH 0.2.2-rc.1+ model-switch compaction (0.3.0-rc.1: from `agent/pre-step`): the host prices the PROPOSED header for the
// target route before a switch. The 90% policy must govern it too, or switching models
// would compact at the stock (much lower) threshold the policy exists to avoid.

test('model switch: the policy threshold of the TARGET route decides; stock would have compacted', async () => {
  const control = await fixture({ words: 50000 }); // no adapter: native check, threshold min(.8W, W-131072-65536) = 65536
  assert.equal((await switchTo(control, 'other')).model, 'other');
  assert.equal(control.state.requests.length, 1);
  assert.equal(events(control.session, 'compaction/summary').length, 1);

  const f = await fixture({ words: 50000 }); const installed = enable(f);
  try {
    assert(f.meter.measure(f.session).totalTokens > 65536); // inside native pressure...
    assert.equal((await switchTo(f, 'other')).model, 'other');
    assert.equal(f.state.requests.length, 0); // ...but far below 90% of the target window
    assert.equal(f.session.surface.replaceGeneration, 0);
    const status = installed.status(f.service, f.session);
    assert.equal(status.reason, 'below-threshold');
    assert.equal(status.via, 'model-switch');
    assert.equal(status.thresholdTokens, 235929);
  } finally { await installed.dispose(); }
});

test('model switch to a smaller window compacts once it passes 90% of that window, then proceeds', async () => {
  const f = await fixture({ words: 50000 }); f.state.models['synthetic/small'] = smallWindow;
  const installed = enable(f);
  try {
    const before = f.meter.measure(f.session).totalTokens;
    assert(before > 90000 && before < 235929);
    assert.equal((await switchTo(f, 'small')).model, 'small');
    assert.equal(f.state.requests.length, 1);
    assert.equal(events(f.session, 'compaction/start').length, 1);
    assert.equal(events(f.session, 'compaction/summary').length, 1);
    assert.equal(events(f.session, 'compaction/end').length, 1);
    assert(f.meter.measure(f.session).totalTokens < 90000);
    const status = installed.status(f.service, f.session);
    assert.equal(status.reason, 'compacted');
    assert.equal(status.via, 'model-switch');
    assert.equal(status.thresholdTokens, 90000);
    assert.equal(f.session.requestHeader().config.model, 'model'); // the committed header is untouched
  } finally { await installed.dispose(); }
});

test('model switch is refused with the host error when compaction fails, and later checks still run', async () => {
  const f = await fixture({ words: 50000 }); f.state.models['synthetic/small'] = smallWindow;
  f.state.output = 'x'.repeat(1000000); // larger than the history: the native shrink check fails
  const installed = enable(f);
  try {
    await assert.rejects(switchTo(f, 'small'), switchRefused(/Cannot switch to synthetic\/small.*not smaller/s));
    assert.equal(events(f.session, 'compaction/summary').length, 0);
    assert.equal(events(f.session, 'compaction/start').length, events(f.session, 'compaction/end').length);
    assert.equal(f.state.requests.length, 1);
    assert.equal(installed.status(f.service, f.session).reason, 'switch-compaction-failed');
    // A deliberate switch is retried from scratch: no cooldown carried over from the failure.
    f.state.output = 'Recovered checkpoint';
    assert.equal((await switchTo(f, 'small')).model, 'small');
    assert.equal(f.state.requests.length, 2);
    assert.equal(events(f.session, 'compaction/summary').length, 1);
  } finally { await installed.dispose(); }
  // The background check still runs after a refused switch. (A switch prices a different envelope than the committed one, so the
  // guard's context key would already keep them apart; the unit test 'neither poisons nor inherits' pins the stronger no-write property.)
  const g = await fixture({ words: 50000 }); g.state.models['synthetic/small'] = smallWindow;
  g.state.output = 'x'.repeat(1000000);
  const ig = enable(g, { ...config, thresholdRatio: .3 }); // ~100K tokens is above 30% of the 262K route
  try {
    await assert.rejects(switchTo(g, 'small'), switchRefused(/not smaller/));
    g.state.output = 'Recovered checkpoint';
    assert(await g.engine.compactIfNeeded(g.agent, 'pressure', g.signal), 'the background check still runs');
    assert.equal(g.state.requests.length, 2);
    assert.notEqual(ig.status(g.service, g.session).reason, 'retry-cooldown');
  } finally { await ig.dispose(); }
});

test('model switch bypasses a background-check cooldown instead of inheriting it', async () => {
  const f = await fixture(); f.state.models['synthetic/small'] = smallWindow; // ~240K tokens: over 90% of both windows
  f.state.output = 'x'.repeat(1000000);
  const installed = enable(f);
  try {
    await assert.rejects(f.engine.compactIfNeeded(f.agent, 'pressure', f.signal), /not smaller/);
    assert.equal(await f.engine.compactIfNeeded(f.agent, 'pressure', f.signal), null); // cooled down
    assert.equal(f.state.requests.length, 1);
    f.state.output = 'Recovered checkpoint';
    assert.equal((await switchTo(f, 'small')).model, 'small'); // the switch is not rate limited
    assert.equal(f.state.requests.length, 2);
  } finally { await installed.dispose(); }
});

test('model switch dry-run observes without mutating history or refusing the switch', async () => {
  const f = await fixture({ words: 50000 }); f.state.models['synthetic/small'] = smallWindow;
  const installed = enable(f, { ...config, dryRun: true });
  try {
    const count = f.session.seq;
    assert.equal((await switchTo(f, 'small')).model, 'small');
    assert.equal(f.session.seq, count);
    assert.equal(f.state.requests.length, 0);
    const status = installed.status(f.service, f.session);
    assert.equal(status.reason, 'dry-run');
    assert.equal(status.via, 'model-switch');
  } finally { await installed.dispose(); }
});

test('a stock-mode route keeps the native switch check', async () => {
  const f = await fixture({ words: 50000 });
  const installed = enable(f, { ...config, modelPolicies: [{ provider: 'synthetic', model: 'native', mode: 'stock' }] });
  try {
    assert.equal((await switchTo(f, 'native')).model, 'native');
    assert.equal(f.state.requests.length, 1); // native threshold 65536 < ~100K tokens
    const status = installed.status(f.service, f.session);
    assert.equal(status.reason, 'stock-policy');
    assert.equal(status.via, 'model-switch');
  } finally { await installed.dispose(); }
});

test('a route with unknown capacity keeps the native refusal instead of an invented window', async () => {
  const f = await fixture({ words: 50000 }); f.state.models['synthetic/unknown'] = {};
  const installed = enable(f);
  try {
    await assert.rejects(switchTo(f, 'unknown'), switchRefused(/no context capacity for synthetic\/unknown/));
    assert.equal(f.state.requests.length, 0);
    assert.equal(installed.status(f.service, f.session).reason, 'invalid-pressure-budget');
  } finally { await installed.dispose(); }
});

test('switching to the same route never compacts, and a disposed adapter leaves the native switch check intact', async () => {
  const f = await fixture({ words: 50000 }); const installed = enable(f);
  try {
    assert.equal((await switchTo(f, 'model')).model, 'model'); // same provider/model: host skips the check
    assert.equal(f.state.requests.length, 0);
  } finally { assert.equal(await installed.dispose(), 'restored'); }
  assert.equal((await switchTo(f, 'other')).model, 'other'); // native again: threshold 65536 is exceeded
  assert.equal(f.state.requests.length, 1);
});

test('model switch prices the PROPOSED envelope: a usage-anchored session is re-estimated for a different route', async () => {
  // The latest provider usage (95,000 input tokens) belongs to the COMMITTED request envelope. The meter reuses
  // it only when the priced envelope equals that one; a switch prices a different route, so it must fall back
  // to the estimate (~80K here) and stay under the 100K route's 90,000 threshold. Pricing the committed header
  // instead would read 95,005 and compact needlessly.
  const f = await fixture({ words: 40000 }); f.state.models['synthetic/small'] = smallWindow;
  const block = { type: 'text', text: 'ok' };
  f.session.append('step/start', { turn: 1, step: 1 });
  f.session.append('assistant/message', { turn: 1, step: 1, message: { role: 'assistant', source: answeredBy, content: [block] }, usage: { inputTokens: 95000, outputTokens: 5 },
    stream: [{ type: 'chunk', time: 0, chunk: { type: 'block-end', index: 0, block } }, { type: 'chunk', time: 1, chunk: { type: 'finish', reason: { kind: 'stop' } } }] }, { surfaceOp: 'append' });
  f.session.append('step/end', { turn: 1, step: 1 });
  assert.equal(f.meter.measure(f.session).totalTokens, 95005); // the committed envelope reuses provider usage
  const installed = enable(f);
  try {
    assert.equal((await switchTo(f, 'small')).model, 'small');
    const status = installed.status(f.service, f.session);
    assert.equal(status.reason, 'below-threshold');
    assert(status.pressureTokens < 90000 && status.pressureTokens > 70000, String(status.pressureTokens));
    assert.equal(f.state.requests.length, 0);
    // A background check on the SAME usage-anchored history prices the committed envelope: 95,005 on a 100K route is over its 90,000.
    f.state.models['synthetic/model'] = smallWindow;
    assert(await f.engine.compactIfNeeded(f.agent, 'pressure', f.signal));
    assert.equal(f.state.requests.length, 1);
  } finally { await installed.dispose(); }
});

test('a queued model switch re-evaluates after the running background check instead of being dropped or trusting it', async () => {
  const setup = async () => {
    const f = await await fixture({ words: 50000 });
    f.state.models['synthetic/model'] = smallWindow; f.state.models['synthetic/small2'] = smallWindow;
    return f;
  };
  // A: the background check succeeds first; the switch then evaluates a compacted history and has nothing to do.
  const a = await setup(); const gate = deferred(), started = deferred(); a.state.streamWait = gate.promise; a.state.started = started.resolve;
  const ia = enable(a);
  try {
    const background = a.engine.compactIfNeeded(a.agent, 'pressure', a.signal);
    await started.promise;
    let settled = false; const queued = switchTo(a, 'small2').finally(() => { settled = true; });
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(settled, false, 'the switch waits for the running check');
    gate.resolve();
    assert(await background);
    assert.equal((await queued).model, 'small2');
    assert.equal(a.state.requests.length, 1, 'no second summary: the switch saw the compacted history');
    assert.equal(ia.status(a.service, a.session).via, 'model-switch');
  } finally { await ia.dispose(); }
  // B: the background check FAILS; the switch must run (and own) its compaction rather than inherit the failure.
  const b = await setup(); const gate2 = deferred(), started2 = deferred(); b.state.streamWait = gate2.promise; b.state.started = started2.resolve;
  b.state.outputFor = (n) => n === 1 ? 'x'.repeat(1000000) : 'Recovered checkpoint';
  const ib = enable(b);
  try {
    const background = b.engine.compactIfNeeded(b.agent, 'pressure', b.signal).then(() => 'ok', (error) => error.message);
    await started2.promise;
    const queued = switchTo(b, 'small2');
    await new Promise((resolve) => setTimeout(resolve, 20));
    b.state.streamWait = undefined; // the switch's own request must not wait on the gate
    gate2.resolve();
    assert.match(await background, /not smaller/);
    assert.equal((await queued).model, 'small2');
    assert.equal(b.state.requests.length, 2);
    assert.equal(events(b.session, 'compaction/summary').length, 1);
  } finally { await ib.dispose(); }
});

test('wiring drift after activation, and own-property overrides of the verified wiring, fall back to native', async () => {
  for (const name of ['compactIfNeeded', '_registerAutomaticCompaction']) {
    const f = await fixture({ words: 50000 }); const installed = enable(f);
    const real = Basic.prototype[name];
    try {
      assert.equal(await f.service.compactIfNeeded(f.agent, 'pressure', f.signal), null, name); // policy active: ~100K is far below 90%
      assert.equal(installed.status(f.service, f.session).reason, 'below-threshold', name);
      Basic.prototype[name] = function foreignWiring(...args) { return real.apply(this, args); };
      assert.equal(installed.status(f.service, f.session).reason, 'host-method-changed-after-activation', name);
      // The wrapper no longer owns calls: the native threshold (65,536) applies and compacts the ~100K history.
      assert(await f.service.compactPressure(f.agent, f.session.requestHeader(), f.signal, false), name);
      assert.equal(f.state.requests.length, 1, name);
    } finally { Basic.prototype[name] = real; await installed.dispose(); }
    assert.equal(Basic.prototype[name], real, name);
  }
  for (const name of ['compactIfNeeded', '_registerAutomaticCompaction']) {
    const f = await fixture({ words: 50000 }); const installed = enable(f);
    try {
      f.engine[name] = function ownOverride(...args) { return Object.getPrototypeOf(f.engine)[name].apply(this, args); };
      assert.equal(installed.status(f.service, f.session).reason, 'not-an-unmodified-official-basic-engine', name);
      assert(await f.service.compactPressure(f.agent, f.session.requestHeader(), f.signal, false), name); // native, not the 90% policy
    } finally { await installed.dispose(); }
  }
});

test('dry-run observes every model-switch fallback without compacting or refusing, and overflow stays native', async () => {
  const unknown = await fixture({ words: 50000 }); unknown.state.models['synthetic/unknown'] = {};
  const iu = enable(unknown, { ...config, dryRun: true });
  try {
    const count = unknown.session.seq;
    assert.equal((await switchTo(unknown, 'unknown')).model, 'unknown'); // native would have refused an unknown window
    assert.equal(unknown.session.seq, count); assert.equal(unknown.state.requests.length, 0);
    assert.equal(iu.status(unknown.service, unknown.session).reason, 'invalid-pressure-budget');
  } finally { await iu.dispose(); }
  const busy = await fixture({ words: 50000 }); busy.state.models['synthetic/small'] = smallWindow;
  busy.session.append('compaction/start', { compactionId: 'stale', turn: 1, shadowedSeqs: [], range: { start: 0, end: 0 } });
  const ib = enable(busy, { ...config, dryRun: true });
  try {
    const count = busy.session.seq;
    assert.equal((await switchTo(busy, 'small')).model, 'small');
    assert.equal(busy.session.seq, count); assert.equal(busy.state.requests.length, 0);
    assert.equal(ib.status(busy.service, busy.session).reason, 'compaction-busy');
  } finally { await ib.dispose(); }
  // Confirmed overflow recovery is host code and ignores the policy's dry-run entirely.
  const overflow = await fixture({ words: 50000 }); const io = enable(overflow, { ...config, dryRun: true });
  try {
    assert.deepEqual(await overflow.ctx.waterfall('agent/request-error', { agent: overflow.agent, failure: { code: 'CONTEXT_WINDOW_EXCEEDED' }, signal: overflow.signal }, () => ({ kind: 'original-error' })), { kind: 'retry' });
    assert.equal(overflow.state.requests.length, 1);
  } finally { await io.dispose(); }
});

test('all proof cleanup leaves exactly original prototype descriptor', () => {
  assert.deepEqual(Object.getOwnPropertyDescriptor(Basic.prototype, 'compactPressure'), originalDescriptor);
  for (const [name, method] of Object.entries(untouched)) assert.equal(Basic.prototype[name], method, name);
});
