import test from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/db.js';
import { attachMongo } from '../src/mongo.js';

function fakeClient() {
  const data = {};
  const collection = (n) => {
    const m = (data[n] ??= new Map());
    return {
      find: () => ({ toArray: async () => [...m].map(([_id, v]) => ({ _id, ...v })) }),
      bulkWrite: async (ops) => ops.forEach((o) => (o.replaceOne
        ? m.set(o.replaceOne.filter._id, o.replaceOne.replacement) : m.delete(o.deleteOne.filter._id))),
    };
  };
  return { connect: async () => {}, close: async () => {}, db: () => ({ collection }) };
}

test('accounts and suit keys survive a restart', async () => {
  const client = fakeClient();
  const first = openDb(':memory:');
  const m1 = await attachMongo(first, '', client);
  const uid = first.createUser('a@b.co', 'A', 'hash', 1);
  first.createSession('tok', uid, 1, 9e12);
  const did = first.createDevice(uid, 'Suit', 'keyhash', 'ap_123', false, 1, null);
  await m1.close();

  const second = openDb(':memory:');
  const m2 = await attachMongo(second, '', client);
  assert.equal(second.userByEmail('a@b.co').pw, 'hash');
  assert.equal(second.sessionByHash('tok').uid, uid);
  assert.equal(second.deviceByKeyHash('keyhash').id, did);

  second.deleteUser(uid);
  await m2.close();
  const third = openDb(':memory:');
  await attachMongo(third, '', client);
  assert.equal(third.userByEmail('a@b.co'), null);
  assert.equal(third.deviceByKeyHash('keyhash'), null);
});
