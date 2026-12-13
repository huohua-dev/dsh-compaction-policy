// Fingerprint-verified compatibility adapter, NOT a public DSH strategy API.
// It changes one dynamically-dispatched method; no Service is constructed,
// no second event listener is added and no preset/session is recomposed.
// Host version numbers only admit a generation (see host-version.js); the
// method fingerprints below decide whether the policy may activate.
import { createHash } from 'node:crypto';
import { createPolicyEngine } from './engine.js';
import { resolveConfig } from './policy.js';

const KEY = Symbol.for('dsh-compaction-policy.global-adapter.v3');
// The single patched seam. DSH funnels both automatic triggers into
// BasicCompactionEngine#compactPressure: the between-step check reaches it
// through compactIfNeeded('pressure'), and the model-switch check calls it
// directly with the header of the newly selected route (since DSH 0.3.0-rc.1
// from the `agent/pre-step` listener, before the step commits its input).
// Confirmed-overflow recovery and manual compaction never pass through it, so
// they stay untouched by construction.
export const PATCHED_METHOD = 'compactPressure';
// Originals the policy facade reaches through `super` (via a frozen bridge).
const BRIDGED = [PATCHED_METHOD, 'compactRegion', 'regionDependencies', 'summarize', 'compactNow'];
// Verified but never called by the policy. They decide WHO reaches the patched
// method (compactIfNeeded dispatches the pressure trigger to it and runs
// overflow itself; _registerAutomaticCompaction wires the listeners, including
// the model-switch hook), so a change to either is a change to the seam.
const WIRING = ['compactIfNeeded', '_registerAutomaticCompaction'];
const CHECKED = [...BRIDGED, ...WIRING];
// Per-engine state the bridged originals read through `this`, forwarded onto
// every policy call so `super` sees the live engine's values. `ctx` is taken
// from the receiver instead (caller-context injection). `answeredRoute` is the
// projection handle Basic#summarize awaits since DSH 0.3.0-rc.1 (registered in
// the Basic constructor); without it the summary target cannot be resolved.
const ENGINE_STATE = ['config', 'answeredRoute'];
const raw = value => value?.[Symbol.for('cordis.original')] ?? value;
// Cordis 4.2 removed `ctx.root` (reading it throws without an inject); the
// root context is `ctx[Context.root]`, the global symbol `cordis.root`. Read it
// by symbol so this module needs no Cordis import.
const ROOT = Symbol.for('cordis.root');
const rootOf = ctx => raw(ctx?.[ROOT]);
const withEngineState = (call, ctx, engine) => {
  call.ctx = ctx;
  for (const name of ENGINE_STATE) call[name] = engine[name];
  return call;
};
const hash = fn => createHash('sha256').update(Function.prototype.toString.call(fn)).digest('hex');

/** Marks a host/environment mismatch that must disable the policy, not the host. */
export class UnsupportedHostError extends Error {
  constructor(message, options) {
    super(message, options);
    this.name = 'UnsupportedHostError';
    this.code = 'DSH_COMPACTION_POLICY_UNSUPPORTED_HOST';
  }
}

// Verified against the shipped Basic implementation of DSH 0.3.0-rc.1 (its
// dsh-compaction-basic lib is byte-identical in 0.2.3-alpha.4 / 0.3.0-alpha.1).
// The name is version-neutral on purpose: an upstream build whose methods still
// fingerprint identically needs no plugin change, whatever its version label
// says. Against DSH 0.2.2-rc.1 (plugin 0.2.3) two methods were re-read:
// `summarize` now resolves its target from the answered-route projection
// (ENGINE_STATE above), and `_registerAutomaticCompaction` moved the
// model-switch check from a prepended `agent/request` listener into
// `agent/pre-step`, still calling compactPressure(agent, header, signal, true).
// The other five methods are unchanged since 0.2.2-rc.1.
export const VERIFIED_BASIC_METHOD_HASHES = Object.freeze({
  compactIfNeeded: 'e636f930c50bcb06d280923ff970acde8645921826d6ea6ce07a8a8301736d4d',
  compactPressure: 'b54fea7b67c72f32a563384d0c00d0025337df2f7e7905b091df8eae78863212',
  compactRegion: 'a247e99c98e56c0236fae5eaa00a2de25f2bff26f8069fb8f637b759cf5a4efa',
  regionDependencies: '808f10f4e9550664dfd4054f624deb2b45283bef7fb6541fbce9f41a9a7dea13',
  summarize: '3554bfe576defb0522e5674602c5c8539c79e97f8ebe67c25b0fc3e84e7b8d96',
  compactNow: '5c34231543f1d21c8e77404aae5f1b0bca4fbbce0514f8ae7fd6cb3bf7a4240a',
  _registerAutomaticCompaction: '9f1c76605d2b386ee96881c78ec736a5fb71ce613d21f1c24ac1b9416eb20c2a',
});

/** Hash one host method exactly as the activation gate does. */
export function methodHash(fn) {
  return typeof fn === 'function' ? hash(fn) : null;
}

/**
 * Structural + fingerprint contract for the host seams the policy subclasses
 * and bridges. Throws UnsupportedHostError; never mutates the host.
 */
export function assertBasicCompactionContract({ BasicCompactionEngine: Basic, toolPairingBalancedBefore,
  toolPairingBalancedAfter }, expectedHashes = VERIFIED_BASIC_METHOD_HASHES) {
  if (typeof Basic !== 'function' || Basic.prototype === null || typeof Basic.prototype !== 'object') {
    throw new UnsupportedHostError('compaction-policy: BasicCompactionEngine is not a constructable host class');
  }
  if (typeof toolPairingBalancedBefore !== 'function' || typeof toolPairingBalancedAfter !== 'function') {
    throw new UnsupportedHostError('compaction-policy: host tool-pairing helpers are missing');
  }
  const originals = {};
  for (const name of CHECKED) {
    const method = Basic.prototype[name];
    if (typeof method !== 'function' || hash(method) !== expectedHashes[name]) {
      throw new UnsupportedHostError(`compaction-policy: ${name} differs from the verified host; refusing an unknown version or foreign method patch`);
    }
    originals[name] = method;
  }
  return originals;
}

export const GLOBAL_DEFAULTS = Object.freeze({
  thresholdRatio: .9,
  // The unoccupied 10% is the proactive reserve. Do not subtract the output
  // cap AGAIN; it remains unchanged on real requests (not a guarantee of fit).
  outputReserveCap: 0,
  headroomTokens: 0,
  pruneToolResults: false,
});

function waitForPending(pending, signal) {
  if (!signal) return pending.catch(() => {});
  return new Promise((resolve, reject) => {
    const onAbort = () => { signal.removeEventListener('abort', onAbort); reject(signal.reason); };
    const done = () => {
      signal.removeEventListener('abort', onAbort);
      if (signal.aborted) reject(signal.reason); else resolve();
    };
    signal.addEventListener('abort', onAbort, { once: true });
    if (signal.aborted) onAbort();
    pending.then(done, done);
  });
}

function registry() {
  let value = globalThis[KEY];
  if (value === undefined) {
    value = { abi: 3, managers: new WeakMap() };
    Object.defineProperty(globalThis, KEY, { value, configurable: false, writable: false });
  }
  if (value?.abi !== 3 || !(value.managers instanceof WeakMap)) throw new UnsupportedHostError('compaction-policy: incompatible adapter registry');
  return value.managers;
}

/** Install for one Cordis runtime root. Existing/future EXACT official Basic
 * engines are eligible; custom subclasses/instance overrides are left alone.
 * dispose() deactivates immediately and drains our in-flight calls before
 * restoration. An unrelated wrapper is never overwritten on disposal.
 */
export function installGlobalAdapter({ BasicCompactionEngine: Basic, toolPairingBalancedBefore,
  toolPairingBalancedAfter, ctx, policy = {}, expectedHashes = VERIFIED_BASIC_METHOD_HASHES }) {
  const root = rootOf(ctx);
  if (!root) throw new UnsupportedHostError('compaction-policy: a Cordis runtime root is required');
  const config = resolveConfig({ ...GLOBAL_DEFAULTS, ...policy });
  if (Object.keys(config.basic).length) throw new Error('compaction-policy: global mode preserves each existing Basic config; basic overrides are not supported');
  const managers = registry();
  const verifiedOriginals = managers.has(Basic?.prototype)
    ? null
    : assertBasicCompactionContract({ BasicCompactionEngine: Basic, toolPairingBalancedBefore, toolPairingBalancedAfter }, expectedHashes);
  let manager = managers.get(Basic.prototype);
  if (!manager) {
    const descriptor = Object.getOwnPropertyDescriptor(Basic.prototype, PATCHED_METHOD);
    if (!descriptor?.writable || !descriptor.configurable) throw new UnsupportedHostError('compaction-policy: unsupported pressure method descriptor');
    const originals = verifiedOriginals;
    // Capture lexical super targets BEFORE changing the live prototype.
    // Neither this bridge nor its policy subclass may be constructed.
    class Bridge { constructor() { throw new Error('compaction-policy: method bridge cannot construct a service'); } }
    for (const name of BRIDGED) Object.defineProperty(Bridge.prototype, name, { value: originals[name] });
    Object.freeze(Bridge.prototype);
    manager = { descriptor, originals, roots: new Map(), wrapper: null, Bridge };
    const m = manager;
    m.restore = () => {
      if (m.roots.size) return 'active-other-roots';
      if (Object.getOwnPropertyDescriptor(Basic.prototype, PATCHED_METHOD)?.value !== m.wrapper) {
        return 'inactive-foreign-wrapper-retained';
      }
      Object.defineProperty(Basic.prototype, PATCHED_METHOD, m.descriptor);
      managers.delete(Basic.prototype);
      return 'restored';
    };
    m.wrapper = function (...args) {
      const receiver = this;
      const engine = raw(receiver);
      const exact = Object.getPrototypeOf(engine) === Basic.prototype && !CHECKED.some(name => Object.hasOwn(engine, name));
      const methodsUnchanged = CHECKED.every(name => name === PATCHED_METHOD || Basic.prototype[name] === m.originals[name]);
      const owner = exact && methodsUnchanged && m.roots.get(rootOf(engine.ctx));
      const [agent, , signal, forced] = args;
      if (!owner) { m.restore(); return m.originals[PATCHED_METHOD].apply(receiver, args); }
      // Preserve the async method's cancellation contract even when a second
      // pressure call would otherwise be deduplicated before facade dispatch.
      try { signal?.throwIfAborted(); } catch (error) { return Promise.reject(error); }
      const pending = owner.pending.get(agent.session);
      if (pending) {
        // A second background check while one runs has nothing to add. A model
        // switch needs its own answer, so it waits and then evaluates itself.
        if (owner.active && !forced) return Promise.resolve(null);
        return waitForPending(pending, signal).then(() => { signal?.throwIfAborted(); return m.wrapper.apply(receiver, args); });
      }
      if (!owner.active) return m.originals[PATCHED_METHOD].apply(receiver, args);
      let facade = owner.facades.get(engine);
      if (!facade) {
        const Policy = createPolicyEngine({ BasicCompactionEngine: m.Bridge, toolPairingBalancedBefore, toolPairingBalancedAfter });
        facade = Object.create(Policy.prototype);
        facade.policyConfig = owner.config;
        owner.facades.set(engine, facade);
      }
      // Retain caller-context injection, the exact existing summary config and
      // the engine's own answered-route projection.
      const call = withEngineState(Object.create(facade), receiver.ctx, engine);
      const promise = Promise.resolve().then(() => call.compactPressure(...args));
      owner.pending.set(agent.session, promise);
      owner.inFlight.add(promise);
      const cleanup = () => { owner.pending.delete(agent.session); owner.inFlight.delete(promise); };
      promise.then(cleanup, cleanup);
      return promise;
    };
    Object.defineProperty(Basic.prototype, PATCHED_METHOD, { ...descriptor, value: m.wrapper });
    managers.set(Basic.prototype, m);
  } else {
    if (Basic.prototype[PATCHED_METHOD] !== manager.wrapper) throw new UnsupportedHostError('compaction-policy: foreign wrapper above adapter; refusing another install');
    // Another package copy must agree on EVERY pinned original, not just ABI.
    for (const name of CHECKED) if (hash(manager.originals[name]) !== expectedHashes[name]
      || (name !== PATCHED_METHOD && Basic.prototype[name] !== manager.originals[name])) {
      throw new UnsupportedHostError(`compaction-policy: incompatible or changed host method ${name}`);
    }
  }
  if (manager.roots.has(root)) throw new Error('compaction-policy: already installed or draining in this runtime');
  const owner = { active: true, config, facades: new WeakMap(), pending: new WeakMap(), inFlight: new Set() };
  manager.roots.set(root, owner);
  let disposal;
  return {
    status(engine, session) {
      const original = raw(engine);
      if (!original || Object.getPrototypeOf(original) !== Basic.prototype || CHECKED.some(name => Object.hasOwn(original, name))) {
        return { reason: 'not-an-unmodified-official-basic-engine' };
      }
      if (rootOf(original.ctx) !== root) return { reason: 'outside-runtime' };
      if (CHECKED.some(name => name !== PATCHED_METHOD && Basic.prototype[name] !== manager.originals[name])) {
        return { reason: 'host-method-changed-after-activation' };
      }
      return owner.facades.get(original)?.status(session) ?? { reason: 'not-measured' };
    },
    reset(engine, session) {
      const original = raw(engine);
      const facade = owner.facades.get(original);
      if (!facade) return;
      return withEngineState(Object.create(facade), engine.ctx, original).reset(session);
    },
    dispose() {
      if (disposal) return disposal;
      owner.active = false;
      disposal = (async () => {
        await Promise.allSettled([...owner.inFlight]);
        manager.roots.delete(root);
        return manager.restore();
      })();
      return disposal;
    },
  };
}
