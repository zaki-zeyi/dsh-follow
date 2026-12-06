import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createFeishuOsCredentials } from '../server/feishu-os-credentials.mjs';

const namespace = 'a'.repeat(64), key = 'cli_fixture:ou_example';
const isStoreError = error => error.code === 'FEISHU_OS_CREDENTIALS_UNAVAILABLE' && !error.cause;

function fake() {
  const data = new Map(), calls = [];
  class AsyncEntry {
    constructor(service, user, options) { this.user = user; calls.push({ service, user, options }); }
    async getPassword() { return data.get(this.user) ?? null; }
    async setPassword(value) { data.set(this.user, value); }
    async deleteCredential() { return data.delete(this.user); }
  }
  return { data, calls, load: async () => ({ AsyncEntry }) };
}

const read = async (provider, name = key) => {
  let value;
  await provider.modify(name, previous => { value = previous; });
  return value;
};

test('uses one opaque entry and requires durable Linux Secret Service', async () => {
  const f = fake();
  const opts = { load: f.load, platform: 'linux' };
  const provider = createFeishuOsCredentials(namespace, opts);
  assert.equal(await read(provider), undefined);
  await provider.modify(key, () => ({ token: 'fixture', expires: 123 }));
  const newInstance = createFeishuOsCredentials(namespace, opts);
  assert.deepEqual(await read(newInstance), { token: 'fixture', expires: 123 });
  assert.equal(await read(createFeishuOsCredentials('b'.repeat(64), opts)), undefined);
  assert.equal(await read(newInstance, 'cli_fixture:ou_other'), undefined);
  assert.equal(f.data.size, 1);
  assert.ok(f.calls.every(call => /^[a-f0-9]{64}$/.test(call.user) && !JSON.stringify(call).includes('ou_example')));
  assert.ok(f.calls.every(call => call.options.linux.store === 'secret-service'));
  await newInstance.modify(key, () => null);
  assert.equal(await read(provider), undefined);
});

test('serializes overlapping read-modify-write operations for the same leased runtime', async () => {
  const { load } = fake();
  const a = createFeishuOsCredentials(namespace, { load });
  const b = createFeishuOsCredentials(namespace, { load });
  await Promise.all(Array.from({ length: 10 }, (_, index) => (
    (index % 2 ? a : b).modify(key, prior => ({ generation: (prior?.generation ?? 0) + 1 }))
  )));
  assert.deepEqual(await read(a), { generation: 10 });
});

test('locked provider, invalid records, and interrupted writes never fall back or echo platform errors', async () => {
  const f = fake();
  await assert.rejects(createFeishuOsCredentials(namespace, { load: async () => { throw new Error('private upstream error'); } }).modify(key, () => ({})), isStoreError);
  const provider = createFeishuOsCredentials(namespace, { load: f.load });
  await provider.modify(key, () => ({ grant: 'original-credential' }));
  const user = f.calls[0].user;
  class Locked {
    async getPassword() { throw new Error('platform raw value: original-credential'); }
  }
  await assert.rejects(createFeishuOsCredentials(namespace, { load: async () => ({ AsyncEntry: Locked }) }).modify(key, () => ({})),
    error => isStoreError(error) && !error.message.includes('original-credential'));
  assert.deepEqual(await read(provider), { grant: 'original-credential' });
  f.data.set(user, 'malformed-record');
  await assert.rejects(provider.modify(key, () => ({})), isStoreError);
  assert.equal(f.data.get(user), 'malformed-record');
});
