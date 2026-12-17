// Live updates for open pages: signals that something changed, and the
// server-sent event stream that carries them to the browser. In memory, which
// suits the single server this app runs on; several would need a shared channel.
const { EventEmitter } = require('events');

const HEARTBEAT_MS = 25000;
const COALESCE_MS = 300;
// In place of a competition id: follows every logged change on the site.
const SITE = 'site';

const newEmitter = () => {
  const emitter = new EventEmitter();
  // Every open page listens, so there may be many.
  emitter.setMaxListeners(0);
  return emitter;
};

// A competition changed: open court screens update. One per app.
function createLiveUpdates() {
  const emitter = newEmitter();
  return {
    notify(competitionId) {
      if (competitionId) emitter.emit(`competition:${competitionId}`);
      // Any change at all, a competition's or not: public pages are built again (SITE).
      emitter.emit(`competition:${SITE}`);
    },
    // Calls `listener` on each change to the competition. Returns a function that stops it.
    subscribe(competitionId, listener) {
      const event = `competition:${competitionId}`;
      emitter.on(event, listener);
      return () => emitter.off(event, listener);
    },
    listenerCount(competitionId) {
      return emitter.listenerCount(`competition:${competitionId}`);
    },
  };
}

// Built pages and files every visitor of a competition gets alike (screens, the
// bout list PDF), shared until the competition changes and at most maxAgeMs.
// get(key, build) returns the kept copy or calls build(keep), where keep(value)
// stores it unless the competition changed meanwhile. Per app, in memory.
const MAX_SHARED_COPIES = 100;
function sharedCopies(app, competitionId, maxAgeMs) {
  const store = app.locals.sharedCopies || (app.locals.sharedCopies = new Map());
  let entry = store.get(competitionId);
  if (!entry) {
    entry = { items: new Map(), version: 0 };
    app.locals.live.subscribe(competitionId, () => {
      entry.version += 1;
      entry.items.clear();
    });
    store.set(competitionId, entry);
  }
  return {
    get(key, build) {
      const hit = entry.items.get(key);
      if (hit && Date.now() - hit.at < maxAgeMs) return hit.value;
      const version = entry.version;
      return build((value) => {
        if (entry.version !== version) return;
        // Bounded, since a visitor chooses the address: the oldest copy goes first.
        entry.items.delete(key);
        if (entry.items.size >= MAX_SHARED_COPIES) entry.items.delete(entry.items.keys().next().value);
        entry.items.set(key, { value, at: Date.now() });
      });
    },
  };
}

// A user's notifications changed: their nav badge updates. Kept per database,
// since notices are added where only the database is at hand.
const userEmitters = new WeakMap();
const usersOf = (db) => {
  if (!userEmitters.has(db)) userEmitters.set(db, newEmitter());
  return userEmitters.get(db);
};

function signalUsers(db, userIds) {
  new Set(userIds).forEach((id) => usersOf(db).emit(`user:${id}`));
}

// Calls `listener` on each change for the user. Returns a function that stops it.
function onUserNotice(db, userId, listener) {
  usersOf(db).on(`user:${userId}`, listener);
  return () => usersOf(db).off(`user:${userId}`, listener);
}

// Opens a server-sent event stream: `subscribe(onChange)` starts listening and
// returns a stop function, and `send()` writes an event. A burst of changes
// becomes one send. Comments keep the connection open through proxies, and the
// browser reconnects on its own (after 5 s), then catches up from what it's sent.
function eventStream(req, res, subscribe, send) {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  res.write('retry: 5000\n\n');
  let pending = null;
  const unsubscribe = subscribe(() => {
    if (pending) return;
    pending = setTimeout(() => {
      pending = null;
      send();
    }, COALESCE_MS);
  });
  const heartbeat = setInterval(() => res.write(': still here\n\n'), HEARTBEAT_MS);
  req.on('close', () => {
    clearInterval(heartbeat);
    clearTimeout(pending);
    unsubscribe();
  });
}

module.exports = { SITE, createLiveUpdates, signalUsers, onUserNotice, eventStream, sharedCopies };
