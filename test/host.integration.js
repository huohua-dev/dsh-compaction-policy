// Uses the installed DSH libraries, in-memory sessions and a scripted LLM.
// No host boot, server, credentials, actual session logs, or network requests.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Context } from '@deepseek-ai/cordis';
import TokenMeter from '@deepseek-ai/dsh-token-meter';
import { BasicCompactionEngine } from '@deepseek-ai/dsh-compaction-basic';
import ToolResultPruner from '@deepseek-ai/dsh-compaction-tool-result-pruner';
import { toolPairingBalancedBefore, toolPairingBalancedAfter } from '@deepseek-ai/dsh-compaction';
import Engine from '../src/index.js';
import { selectRange } from '../src/selection.js';
import { mountSessionLayer, createSession, watchAppends } from './host-session.js';

async function context(config = {}) {
  const ctx = new Context();
  const state = { requests: [], flushes: 0, output: '## Current work\nSynthetic checkpoint. Continue the task.', finish: { kind: 'stop' }, logs: [], projections: [], models: {} };
  ctx.provide('logger', { info: (s) => state.logs.push(s), warn: (s) => state.logs.push(s) });
  ctx.provide('sessions', { async flush() { state.flushes++; } });
  await mountSessionLayer(ctx);
  // Observe projection registrations without replacing the real registry.
  const register = ctx.sessionProjections.register.bind(ctx.sessionProjections);
  ctx.sessionProjections.register = (definition) => { state.projections.push(definition.key); return register(definition); };
  ctx.provide('llm', {
    async resolveModelInfo(provider, model) { return state.models[`${provider}/${model}`] ?? { context: { contextWindow: 262144 }, defaultMaxTokens: 131072 }; },
    imageRequestPricing() { return undefined; },
    async *stream(options) {
      state.requests.push(options);
      yield { type: 'text-delta', index: 0, text: state.output };
      yield { type: 'finish', reason: state.finish };
      if (state.afterStream) state.afterStream();
    },
  });
  const meter = new TokenMeter(ctx);
  // The meter registers its projections in its async Service.init; Basic (0.3.0-rc.1+) registers its
  // answered-route projection in its constructor. The policy must add none of its own.
  state.projectionsBeforeEngine = state.projections.length;
  const validation = Engine.Config['~standard'].validate(config);
  assert(!validation.issues, JSON.stringify(validation.issues));
  new Engine(ctx, validation.value);
  const engine = ctx.compaction; // The real realm proxy, not the constructor's return value.
  const session = createSession(ctx, 'synthetic-policy-test');
  session.append('turn/start', { turn: 1 });
  session.append('system/message', { message: { role: 'system', content: [{ type: 'text', text: 'Synthetic host test system.' }] } }, { surfaceOp: 'append' });
  session.append('user/message', { role: 'user', content: [{ type: 'text', text: 'history '.repeat(120000) }] }, { surfaceOp: 'append' });
  session.append('user/message', { role: 'user', content: [{ type: 'text', text: 'latest user instruction' }] }, { surfaceOp: 'append' });
  session.append('request/header', { header: { config: { provider: 'test-local', model: 'test-model', reasoningEffort: 'max', maxTokens: 131072 } }, reason: 'synthetic test' });
  const agent = { session, options: { provider: 'test-local', model: 'test-model', reasoningEffort: 'max', maxTokens: 131072 },
    async runMaintenance(callback) { return callback(new AbortController().signal); } };
  return { ctx, state, meter, engine, session, agent, signal: new AbortController().signal };
}
const events = (session, type) => session.snapshotEvents().filter((e) => e.type === type);
// DSH 0.3.0-rc.1 assistant messages carry the route that produced them (Basic's answered-route projection reads it).
const answeredBy = { kind: 'model', provider: 'test-local', model: 'test-model' };

test('host schema, realm proxy and inherited stock services load on 0.3.0-rc.1', async () => {
  const f = await context();
  assert(f.engine instanceof BasicCompactionEngine);
  assert.equal(f.engine.policyConfig.defaults.thresholdRatio, .85);
  assert.equal(f.engine.config.maxTokens, 65536);
  assert.equal(f.engine.config.headroomTokens, 65536); // New pressure headroom did not leak into Basic.
  // Only Basic's own answered-route projection; no projection of the policy's own.
  assert.deepEqual(f.state.projections.slice(f.state.projectionsBeforeEngine), ['compactionAnsweredRoute']);
  assert.throws(() => new Engine(new Context(), { unknownSetting: true }), /unknown key/);
});

test('real Session + TokenMeter + Basic summary transaction preserve budgets and provenance', async () => {
  const f = await context();
  const headerBefore = structuredClone(f.session.requestHeader());
  const before = f.meter.measure(f.session).totalTokens;
  assert(before > 222822);
  const result = await f.engine.compactIfNeeded(f.agent, 'pressure', f.signal);
  assert(result);
  assert.equal(f.state.requests.length, 1);
  const request = f.state.requests[0];
  assert.equal(request.maxTokens, 65536);
  assert.equal(request.purpose, 'compaction');
  assert.equal(request.reasoningEffort, undefined);
  assert.deepEqual(f.session.requestHeader(), headerBefore);
  assert.equal(f.agent.options.maxTokens, 131072);
  assert(f.meter.measure(f.session).totalTokens < before);
  const summary = events(f.session, 'compaction/summary')[0];
  const replacement = f.session.eventAt(summary.seq + 1);
  assert.equal(replacement.type, 'user/message');
  assert.equal(replacement.data.source.kind, 'compact-checkpoint');
  assert.equal(replacement.data.source.compactionId, summary.data.compactionId);
  assert(replacement.sourceEventSeqs.includes(result.startSeq));
  assert.deepEqual(summary.data.shadowedSeqs, result.shadowedSeqs);
  assert.equal(events(f.session, 'compaction/start').length, 1);
  assert.equal(events(f.session, 'compaction/end').length, 1);
  assert.equal(f.session.eventAt(f.session.surface.nodes[0]).type, 'system/message');
  assert(toolPairingBalancedBefore(f.session, replacement.seq));
  assert(toolPairingBalancedAfter(f.session, replacement.seq));
});

test('real summary-shrink failure closes the bracket and suppresses repeated calls', async () => {
  const f = await context(); f.state.output = 'b'.repeat(1000000);
  const before = [...f.session.surface.nodes];
  await assert.rejects(f.engine.compactIfNeeded(f.agent, 'pressure', f.signal), /not smaller/);
  for (let i = 0; i < 10; i++) {
    f.session.append('user/message', { role: 'user', content: [{ type: 'text', text: 'tiny tail' }] }, { surfaceOp: 'append' });
    await f.engine.compactIfNeeded(f.agent, 'pressure', f.signal);
  }
  assert.equal(f.state.requests.length, 1);
  assert.deepEqual(f.session.surface.nodes.slice(0, before.length), before);
  assert.equal(events(f.session, 'compaction/summary').length, 0);
  assert.equal(events(f.session, 'compaction/start').length, events(f.session, 'compaction/end').length);
});

test('real tool pruning reduces pressure without summary markers or model calls, preserving original log', async () => {
  const f = await context();
  new ToolResultPruner(f.ctx);
  const s = createSession(f.ctx, 'synthetic-pruning-only'); f.agent.session = s;
  s.append('turn/start', { turn: 1 });
  s.append('user/message', { role: 'user', content: [{ type: 'text', text: 'h'.repeat(600000) }] }, { surfaceOp: 'append' });
  s.append('request/header', { header: f.session.requestHeader(), reason: 'synthetic' });
  s.append('step/start', { turn: 1, step: 1 });
  const call = { type: 'tool-call', id: 'large-tool', name: 'read', arguments: '{}' };
  s.append('assistant/message', { turn: 1, step: 1, message: { role: 'assistant', source: answeredBy, content: [call] },
    stream: [{ type: 'chunk', time: 0, chunk: { type: 'block-end', index: 0, block: call } },
      { type: 'chunk', time: 1, chunk: { type: 'finish', reason: { kind: 'tool-calls' } } }] }, { surfaceOp: 'append' });
  const originalText = 'a'.repeat(300000);
  const original = s.append('tool/result', { turn: 1, step: 1, message: {
    role: 'tool', source: { kind: 'tool', callId: 'large-tool' }, toolCallId: 'large-tool',
    content: [{ type: 'text', text: originalText }] } }, { surfaceOp: 'append' });
  s.append('step/end', { turn: 1, step: 1 });
  const before = f.meter.measure(s).totalTokens;
  assert(before >= 222822);
  assert.equal(await f.engine.compactIfNeeded(f.agent, 'pressure', f.signal), null);
  const after = f.meter.measure(s).totalTokens;
  assert(after < 222822); assert(after < before);
  assert.equal(f.engine.status(s).reason, 'pruning-sufficient');
  assert.equal(f.state.requests.length, 0);
  assert.equal(events(s, 'compaction/prune').length, 1);
  for (const type of ['compaction/start', 'compaction/summary', 'compaction/end']) assert.equal(events(s, type).length, 0);
  assert.equal(s.eventAt(original.seq).data.message.content[0].text, originalText);
  assert(!s.surface.nodes.includes(original.seq));
  const replacement = events(s, 'tool/result').at(-1);
  assert.deepEqual(replacement.sourceEventSeqs, [original.seq]);
  assert.match(replacement.data.message.content[0].text, /tool result middle pruned/);
  assert(toolPairingBalancedAfter(s, replacement.seq));
  await f.engine.compactIfNeeded(f.agent, 'pressure', f.signal);
  assert.equal(events(s, 'compaction/prune').length, 1);
  assert.equal(f.state.requests.length, 0);
});

test('real max-token termination is not accepted as a checkpoint', async () => {
  const f = await context(); f.state.finish = { kind: 'max-tokens' };
  await assert.rejects(f.engine.compactIfNeeded(f.agent, 'pressure', f.signal), /truncated/);
  assert.equal(events(f.session, 'compaction/summary').length, 0);
  assert.equal(f.engine.status(f.session).reason, 'summary-failed');
});

test('real ABORTED finish is cancellation, not a poisoned retry guard', async () => {
  const f = await context(); f.state.finish = { kind: 'aborted', failure: { code: 'ABORTED', message: 'synthetic cancellation' } };
  await assert.rejects(f.engine.compactIfNeeded(f.agent, 'pressure', f.signal));
  assert.equal(f.engine.status(f.session).reason, 'cancelled');
  f.state.finish = { kind: 'stop' };
  assert(await f.engine.compactIfNeeded(f.agent, 'pressure', f.signal));
  assert.equal(f.state.requests.length, 2);
});

test('abort at multiple microtask boundaries after stream completion never commits after cancellation', async () => {
  for (let ticks = 1; ticks <= 12; ticks++) {
    const f = await context(); const controller = new AbortController(); let committedAfterAbort = false;
    watchAppends(f.session, 'compaction/summary', () => { if (controller.signal.aborted) committedAfterAbort = true; });
    f.state.afterStream = () => {
      let remaining = ticks;
      const tick = () => { if (--remaining === 0) controller.abort(); else queueMicrotask(tick); };
      queueMicrotask(tick);
    };
    try { await f.engine.compactIfNeeded(f.agent, 'pressure', controller.signal); }
    catch (error) { assert.equal(error.name, 'AbortError'); }
    assert.equal(committedAfterAbort, false, `abort at microtask ${ticks}`);
    assert.equal(events(f.session, 'compaction/start').length, events(f.session, 'compaction/end').length);
  }
});

test('real manual /compact transaction is idle maintenance, flushes, and keeps command correlation', async () => {
  const f = await context();
  f.session.append('turn/end', { turn: 1 });
  const result = await f.engine.compactNow(f.agent, f.signal, 'synthetic-command');
  assert(result); assert.equal(f.state.flushes, 1);
  assert.equal(events(f.session, 'compaction/start')[0].data.turn, null);
  assert.equal(events(f.session, 'compaction/summary')[0].data.sourceCommandId, 'synthetic-command');
  assert.equal(f.session.eventAt(result.summarySeq + 1).data.source.sourceCommandId, 'synthetic-command');
});

test('real overflow listener authorizes retry only after durable surface progress, even after pressure cooldown', async () => {
  const f = await context(); f.state.output = 'x'.repeat(1000000);
  await assert.rejects(f.engine.compactIfNeeded(f.agent, 'pressure', f.signal));
  f.state.output = 'Small recovery checkpoint';
  const outcome = await f.ctx.waterfall('agent/request-error', { agent: f.agent, failure: { code: 'CONTEXT_WINDOW_EXCEEDED' }, signal: f.signal }, () => ({ kind: 'original-error' }));
  assert.deepEqual(outcome, { kind: 'retry' });
  assert(f.session.surface.replaceGeneration > 0);
  assert.equal(f.state.requests.length, 2);
  const second = await f.ctx.waterfall('agent/request-error', { agent: f.agent, failure: { code: 'CONTEXT_WINDOW_EXCEEDED' }, signal: f.signal }, () => ({ kind: 'original-error' }));
  assert.deepEqual(second, { kind: 'original-error' }); // maxOverflowRetries stayed authoritative.
});

test('real overflow failure without a replacement never requests a retry', async () => {
  const f = await context(); f.state.output = 'x'.repeat(1000000);
  const outcome = await f.ctx.waterfall('agent/request-error', { agent: f.agent, failure: { code: 'CONTEXT_WINDOW_EXCEEDED' }, signal: f.signal }, () => ({ kind: 'original-error' }));
  assert.deepEqual(outcome, { kind: 'original-error' });
  assert.equal(f.session.surface.replaceGeneration, 0);
});

test('real parallel tool unit is indivisible; a latest assistant in an open step stays verbatim', async () => {
  const f = await context(); const s = createSession(f.ctx, 'synthetic-tool-pairing'); f.agent.session = s;
  s.append('turn/start', { turn: 1 });
  s.append('system/message', { message: { role: 'system', content: [{ type: 'text', text: 'system' }] } }, { surfaceOp: 'append' });
  s.append('request/header', { header: f.session.requestHeader(), reason: 'synthetic' });
  s.append('step/start', { turn: 1, step: 1 });
  s.append('user/message', { role: 'user', source: { kind: 'compact-checkpoint', compactionId: 'synthetic-previous' }, content: [{ type: 'text', text: 'tiny old checkpoint' }] }, { surfaceOp: 'append' });
  const content = [{ type: 'reasoning', text: 'reasoning '.repeat(96000) },
    { type: 'tool-call', id: 'call-a', name: 'read', arguments: '{"file_path":"a"}' },
    { type: 'tool-call', id: 'call-b', name: 'read', arguments: '{"file_path":"b"}' }];
  const stream = content.map((block, index) => ({ type: 'chunk', time: index, chunk: { type: 'block-end', index, block } }));
  stream.push({ type: 'chunk', time: 3, chunk: { type: 'finish', reason: { kind: 'tool-calls' } } });
  const assistant = s.append('assistant/message', { turn: 1, step: 1, message: { role: 'assistant', source: answeredBy, content }, stream }, { surfaceOp: 'append' });
  const results = [];
  for (const id of ['call-b', 'call-a']) results.push(s.append('tool/result', { turn: 1, step: 1,
    message: { role: 'tool', toolCallId: id, toolName: 'read', content: [{ type: 'text', text: 'result' }] } }, { surfaceOp: 'append' }));
  s.append('step/end', { turn: 1, step: 1 });
  s.append('step/start', { turn: 1, step: 2 });
  const latest = s.append('assistant/message', { turn: 1, step: 2,
    message: { role: 'assistant', source: answeredBy, content: [{ type: 'text', text: 'current unfinished step' }] },
    stream: [{ type: 'chunk', time: 4, chunk: { type: 'text-delta', index: 0, text: 'current unfinished step' } }] }, { surfaceOp: 'append' });
  const selection = selectRange(s, f.meter.measure(s), { retainTokens: 20000, minFreshTokens: 2048 },
    { before: toolPairingBalancedBefore, after: toolPairingBalancedAfter }).range;
  assert(selection);
  const selected = s.surface.nodes.slice(selection.startIndex, selection.endIndex + 1);
  assert(selected.includes(assistant.seq));
  assert(results.every((result) => selected.includes(result.seq)));
  assert(!selected.includes(latest.seq));
  const result = await f.engine.compactIfNeeded(f.agent, 'pressure', f.signal);
  assert(result); assert(s.surface.nodes.includes(latest.seq));
  assert.equal(s.eventAt(latest.seq).data.message.content[0].text, 'current unfinished step');
});

test('real cancelled overflow never retries or advances the surface', async () => {
  const f = await context(); const controller = new AbortController(); controller.abort();
  const outcome = await f.ctx.waterfall('agent/request-error', { agent: f.agent, failure: { code: 'CONTEXT_WINDOW_EXCEEDED' }, signal: controller.signal }, () => ({ kind: 'original-error' }));
  assert.deepEqual(outcome, { kind: 'original-error' }); assert.equal(f.state.requests.length, 0);
  assert.equal(f.session.surface.replaceGeneration, 0);
});

test('real model-switch hook of the policy backend prices the TARGET route with the policy threshold', async () => {
  // DSH 0.3.0-rc.1: Basic checks a switch in `agent/pre-step`, for the step's selected route.
  const switchTo = (f, model) => {
    const selection = { provider: 'test-local', model, reasoningEffort: 'max' };
    return f.ctx.waterfall('agent/pre-step', { agent: f.agent, signal: f.signal, modelSelection: selection }, () => selection);
  };
  // ~240K tokens. Window 400K: native threshold 203,392 would compact, the policy's 340,000 does not.
  const roomy = await context(); roomy.state.models['test-local/roomy'] = { context: { contextWindow: 400000 }, defaultMaxTokens: 131072 };
  assert.equal((await switchTo(roomy, 'roomy')).model, 'roomy');
  assert.equal(roomy.state.requests.length, 0);
  assert.equal(roomy.engine.status(roomy.session).via, 'model-switch');
  assert.equal(roomy.engine.status(roomy.session).reason, 'below-threshold');
  // Window 200K: the history no longer fits under 167,000, so the switch compacts natively, then proceeds.
  const tight = await context(); tight.state.models['test-local/tight'] = { context: { contextWindow: 200000 }, defaultMaxTokens: 131072 };
  assert.equal((await switchTo(tight, 'tight')).model, 'tight');
  assert.equal(tight.state.requests.length, 1);
  assert.equal(events(tight.session, 'compaction/summary').length, 1);
  assert.equal(tight.engine.status(tight.session).reason, 'compacted');
  // A failing summary refuses the switch with the host's error, leaving the surface unchanged.
  const refused = await context(); refused.state.models['test-local/tight'] = { context: { contextWindow: 200000 }, defaultMaxTokens: 131072 };
  refused.state.output = 'b'.repeat(1000000);
  await assert.rejects(switchTo(refused, 'tight'), (error) => error.code === 'MODEL_SWITCH_COMPACTION_FAILED' && /not smaller/.test(error.message));
  assert.equal(events(refused.session, 'compaction/summary').length, 0);
});
