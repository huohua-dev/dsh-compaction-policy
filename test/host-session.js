// Host-only test support for the real-host suites (imported only by the
// *.integration.js files, which run against DSH_HOST_ROOT). Since DSH 0.3.0-rc.1
// a Session is constructed over Session data, its request header is a state the
// Session Store registers on `ctx.sessionData`, and `sessionProjections` registers
// through that same service. Everything here is in memory: no persistence, no
// store publication, no session/event emission (the Sessions stay detached).
import { Session, SessionStore } from '@deepseek-ai/dsh-session-store';
import { SessionDataService, ArraySessionData } from '@deepseek-ai/dsh-session-data';
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection';
import { buildSessionHeader, checkSessionLog } from '@deepseek-ai/dsh-session';

/**
 * Mount the real Session data layer on `ctx`: `sessionData`, the Session Store's
 * state definitions (request header/context, tool history) and the
 * `sessionProjections` registry. The store lives in an isolated child so the
 * caller keeps providing its own `sessions` stub (flush counting).
 * Await it: state registration completes asynchronously.
 */
export async function mountSessionLayer(ctx) {
  new SessionDataService(ctx);
  new SessionStore(ctx.isolate('sessions'));
  new SessionProjectionRegistry(ctx);
  await new Promise((resolve) => setImmediate(resolve));
}

/** A fresh detached Session over writable array data bound to `ctx.sessionData`. */
export function createSession(ctx, id) {
  const data = new ArraySessionData(checkSessionLog(id, buildSessionHeader(id), undefined, undefined, 'create'), ctx.sessionData);
  return Session.fromData(data, { mode: 'create' });
}

/**
 * Observe single-event appends of one type while preserving both `append`
 * overloads (single event and batch array), as the DSH upgrade guide for
 * `Session.append` replacements requires.
 */
export function watchAppends(session, type, onAppend) {
  session.append = new Proxy(session.append, {
    apply(target, thisArg, args) {
      const types = Array.isArray(args[0]) ? args[0].map((entry) => entry[0]) : [args[0]];
      if (types.includes(type)) onAppend();
      return Reflect.apply(target, session, args);
    },
  });
}
