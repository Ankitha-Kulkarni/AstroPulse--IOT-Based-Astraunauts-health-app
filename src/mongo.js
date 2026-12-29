/**
 * Keeps accounts, logins and suits in MongoDB so they survive restarts.
 * SQLite is still what the app reads; it is refilled from MongoDB at startup
 * and every account change is copied back.
 */
const TABLES = [['users', 'id'], ['devices', 'id'], ['sessions', 'token_hash']];   // parents first
const CHANGES = ['createUser', 'setPassword', 'deleteUser', 'createSession', 'deleteSession',
  'deleteOtherSessions', 'createDevice', 'updateDevice', 'setDeviceKey', 'deleteDevice'];

export async function attachMongo(repo, uri, client) {
  if (!client) {
    const { MongoClient } = await import('mongodb');
    client = new MongoClient(uri);
  }
  await client.connect();
  const mongo = client.db('astropulse');
  const saved = new Map();   // table -> Map(id -> JSON of what MongoDB holds)

  for (const [table, pk] of TABLES) {
    const seen = new Map();
    for (const { _id, ...row } of await mongo.collection(table).find().toArray()) {
      const cols = Object.keys(row);
      repo.db.prepare(`INSERT OR REPLACE INTO ${table}(${cols.join(',')}) VALUES(${cols.map(() => '?').join(',')})`)
        .run(...cols.map((c) => row[c]));
      seen.set(row[pk], JSON.stringify(row));
    }
    saved.set(table, seen);
  }

  async function copy() {
    for (const [table, pk] of TABLES) {
      const before = saved.get(table);
      const now = new Map();
      const ops = [];
      for (const r of repo.db.prepare(`SELECT * FROM ${table}`).all()) {
        const row = { ...r };
        const json = JSON.stringify(row);
        now.set(row[pk], json);
        if (before.get(row[pk]) !== json) ops.push({ replaceOne: { filter: { _id: row[pk] }, replacement: row, upsert: true } });
      }
      for (const id of before.keys()) if (!now.has(id)) ops.push({ deleteOne: { filter: { _id: id } } });
      if (ops.length) await mongo.collection(table).bulkWrite(ops);
      saved.set(table, now);
    }
  }

  let queue = Promise.resolve();
  const flush = () => (queue = queue.then(copy).catch((e) => console.error('MongoDB save failed:', e.message)));
  for (const name of CHANGES) {
    const original = repo[name];
    repo[name] = (...args) => { const result = original(...args); flush(); return result; };
  }
  return { flush, close: async () => { await flush(); await client.close(); } };
}
