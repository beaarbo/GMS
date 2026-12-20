// In-memory cache for data that is read on nearly every request but rarely changes
// (site settings, logo and icon versions, competition dates).
//
// It can't go stale: openDb calls watchWrites, which counts every write made through
// the connection, and any write empties the whole cache. So a change shows on the very
// next request, at the price of rebuilding a few small reads after each write. Like
// live.js, this suits one server process; a second process writing to the same file
// would need a shared signal.

function watchWrites(db) {
  if (db.writeCount !== undefined) return db;
  db.writeCount = 0;
  const bump = () => { db.writeCount += 1; };
  const prepare = db.prepare.bind(db);
  db.prepare = (sql) => {
    const statement = prepare(sql);
    // Readers (SELECT, read-only PRAGMA) can't change anything.
    if (!statement.reader) {
      const run = statement.run.bind(statement);
      statement.run = (...args) => { bump(); return run(...args); };
    } else if (/\bRETURNING\b/i.test(sql)) {
      ['get', 'all', 'iterate'].forEach((name) => {
        const read = statement[name].bind(statement);
        statement[name] = (...args) => { bump(); return read(...args); };
      });
    }
    return statement;
  };
  const exec = db.exec.bind(db);
  db.exec = (sql) => { bump(); return exec(sql); };
  // A transaction that rolls back undoes writes after they were counted, and a read in
  // between could have cached them: count its end too, committed or not.
  const transaction = db.transaction.bind(db);
  db.transaction = (fn) => {
    const run = transaction(fn);
    const ending = (call) => (...args) => { try { return call(...args); } finally { bump(); } };
    const wrapped = ending(run);
    ['deferred', 'immediate', 'exclusive'].forEach((kind) => { wrapped[kind] = ending(run[kind]); });
    wrapped.default = wrapped;
    return wrapped;
  };
  return db;
}

// The value for `key`, built once per run of reads. Callers get a copy, so changing
// what they're given can't change what the next caller sees. Without watchWrites (a
// connection opened some other way) nothing is cached.
function cached(db, key, build) {
  if (db.writeCount === undefined) return build();
  if (!db.readCache || db.readCache.writeCount !== db.writeCount) {
    db.readCache = { writeCount: db.writeCount, values: new Map() };
  }
  const { values } = db.readCache;
  if (!values.has(key)) values.set(key, build());
  return structuredClone(values.get(key));
}

module.exports = { watchWrites, cached };
