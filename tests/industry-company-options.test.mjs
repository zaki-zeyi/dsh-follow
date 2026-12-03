import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { once } from 'node:events';
import { Store } from '../server/store.mjs';
import { createApp } from '../server/app.mjs';
import { fixture } from './helpers.mjs';
import { DEFAULT_RESEARCH_SOURCE } from '../server/industry-defaults.mjs';
import { DEFAULT_COMPANIES, addCompanyOption, removeCompanyOption, companyOptions, industryInputSchema, libraryKey, preferences, preferencesSchema, preferenceOptions, addPreferenceOption, removePreferenceOption } from '../server/industry.mjs';

test('company options keep the 17 built-ins and persist trimmed unique additions separately from preferences', t => {
  const dir = mkdtempSync(join(tmpdir(), 'industry-company-options-'));
  const path = join(dir, 'test.sqlite');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = new Store(path);
  const savedPreferences = { dimensions: ['自定义维度'], sources: ['自定义信源'] };
  const expected = { companies: [...DEFAULT_COMPANIES, '自定义公司', '另一家公司'] };
  try {
    assert.equal(DEFAULT_COMPANIES.length, 17);
    assert.deepEqual(companyOptions(store), { companies: DEFAULT_COMPANIES });
    store.saveSetting('industry-preferences', preferencesSchema.parse(savedPreferences));
    assert.deepEqual(addCompanyOption(store, { name: ` ${DEFAULT_COMPANIES[0]} ` }), { companies: DEFAULT_COMPANIES });
    assert.deepEqual(addCompanyOption(store, { name: ' 自定义公司 ' }), { companies: expected.companies.slice(0, -1) });
    assert.deepEqual(addCompanyOption(store, { name: '另一家公司' }), expected);
    assert.deepEqual(addCompanyOption(store, { name: '自定义公司' }), expected);
  } finally {
    store.close();
  }

  const reopened = new Store(path);
  try {
    assert.deepEqual(companyOptions(reopened), expected);
    assert.deepEqual(preferences(reopened), savedPreferences);
    assert.throws(() => industryInputSchema.parse({ ...savedPreferences, companies: [] }), z.ZodError);
  } finally {
    reopened.close();
  }
});

test('adding a company uses the research label rules and a strict request body', t => {
  const store = new Store(':memory:');
  t.after(() => store.close());
  const maxLabel = '公'.repeat(120);
  for (const body of [undefined, {}, [], { name: 1 }, { name: '   ' }, { name: `${maxLabel}司` }, { name: '公司\x7f名称' }, { name: '公司', extra: true }]) {
    assert.throws(() => addCompanyOption(store, body), z.ZodError);
  }
  assert.deepEqual(companyOptions(store), { companies: DEFAULT_COMPANIES });
  assert.deepEqual(addCompanyOption(store, { name: ` ${maxLabel} ` }), { companies: [...DEFAULT_COMPANIES, maxLabel] });
});

test('the full catalog fits the research input limit and duplicate adds still succeed at capacity', t => {
  const store = new Store(':memory:');
  t.after(() => store.close());
  const additions = Array.from({ length: 60 - DEFAULT_COMPANIES.length }, (_, index) => `测试公司 ${index + 1}`);
  for (const name of additions) addCompanyOption(store, { name });
  const expected = { companies: [...DEFAULT_COMPANIES, ...additions] };
  assert.equal(industryInputSchema.parse({ ...expected, dimensions: ['维度'], sources: ['信源'] }).companies.length, 60);
  assert.throws(() => addCompanyOption(store, { name: '超出上限' }), { status: 400, code: 'COMPANY_OPTIONS_LIMIT' });
  assert.deepEqual(addCompanyOption(store, { name: ` ${additions[0]} ` }), expected);
  assert.deepEqual(companyOptions(store), expected);
});

test('a failed catalog update rolls back and keeps earlier companies', t => {
  const store = new Store(':memory:');
  t.after(() => store.close());
  const before = addCompanyOption(store, { name: '保留公司' });
  const failingStore = {
    setting: key => store.setting(key),
    transaction: fn => store.transaction(fn),
    saveSetting(key, value) {
      store.saveSetting(key, value);
      throw new Error('模拟写入失败');
    },
  };
  assert.throws(() => addCompanyOption(failingStore, { name: '不保存公司' }), /模拟写入失败/);
  assert.deepEqual(companyOptions(store), before);
  assert.throws(() => removeCompanyOption(failingStore, { name: DEFAULT_COMPANIES[0] }), /模拟写入失败/);
  assert.deepEqual(companyOptions(store), before);
  assert.deepEqual(addCompanyOption(store, { name: '后续公司' }), { companies: [...before.companies, '后续公司'] });
});

test('legacy options migrate; tombstones survive reopening and never remove task, schedule or library data', t => {
  const dir = mkdtempSync(join(tmpdir(), 'industry-options-removal-'));
  const path = join(dir, 'test.sqlite');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const builtIn = DEFAULT_COMPANIES[0], custom = '既有自定义公司', imported = '仅入库公司';
  const root = { folderToken: 'TestRoot' };
  const docs = [builtIn, custom, imported].map((name, i) => ({ name, url: `https://example.feishu.cn/docx/doc${i}` }));
  const saved = { dimensions: ['技术路线', '既有自定义维度'], sources: ['企查查', '既有自定义信源'] };
  const research = { companies: [builtIn, custom], dimensions: saved.dimensions, sources: [DEFAULT_RESEARCH_SOURCE, ...saved.sources] };
  const schedule = { plans: { daily: { kind: 'daily', time: '09:00', research } } };
  const store = new Store(path);
  const task = { id: 'saved-task', createdAt: new Date().toISOString(), industry: research };
  try {
    store.save(task);
    store.saveSetting('industry-company-options', [` ${custom} `, {}, builtIn]);
    store.saveSetting('industry-preferences', preferencesSchema.parse(saved));
    store.saveSetting('briefing-schedule', schedule);
    store.saveSetting(libraryKey(root), { companies: docs });
    assert.deepEqual(companyOptions(store).companies, [...DEFAULT_COMPANIES, custom]);
    assert.deepEqual(preferenceOptions(store), { dimensions: saved.dimensions, sources: research.sources });
    const extras = docs.map(doc => doc.name);
    assert.ok(companyOptions(store, extras).companies.includes(imported));
    for (const name of [builtIn, custom, imported]) removeCompanyOption(store, { name: ` ${name} ` }, extras);
    for (const field of ['sources', 'dimensions']) for (const name of research[field]) removePreferenceOption(store, field, { name });
    assert.deepEqual(removePreferenceOption(store, 'sources', { name: DEFAULT_RESEARCH_SOURCE }), { dimensions: [], sources: [] });
  } finally { store.close(); }
  const reopened = new Store(path);
  try {
    assert.deepEqual(companyOptions(reopened, docs.map(doc => doc.name)), { companies: DEFAULT_COMPANIES.slice(1) });
    assert.deepEqual(preferenceOptions(reopened), { dimensions: [], sources: [] });
    assert.deepEqual(preferences(reopened), saved);
    assert.deepEqual(reopened.get(task.id), task);
    assert.deepEqual(reopened.setting('briefing-schedule'), schedule);
    assert.deepEqual(reopened.setting(libraryKey(root)), { companies: docs });
    assert.deepEqual(industryInputSchema.parse(research), { ...research, requirements: '' });
    for (const name of [builtIn, custom, imported]) addCompanyOption(reopened, { name });
    assert.deepEqual(companyOptions(reopened).companies, [...DEFAULT_COMPANIES, custom, imported]);
    for (const field of ['sources', 'dimensions']) for (const name of research[field]) addPreferenceOption(reopened, field, { name });
    assert.deepEqual(preferenceOptions(reopened), { dimensions: saved.dimensions, sources: research.sources });
  } finally { reopened.close(); }
});

test('additive chooser routes can empty a list, while the legacy GET/PUT/POST contracts stay intact', async t => {
  const f = fixture();
  const root = f.service.feishuSettings();
  const imported = '独立入库公司', url = 'https://example.feishu.cn/docx/Imported';
  f.store.saveSetting(libraryKey(root), { companies: [{ name: imported, url }] });
  const unexpectedCLI = () => { throw new Error('chooser options must not call Feishu'); };
  const server = createApp(f.service, { libraryRun: unexpectedCLI, analysisRun: unexpectedCLI }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => { await new Promise(resolve => server.close(resolve)); await f.close(); });
  const api = (path, method = 'GET', body) => fetch(`http://127.0.0.1:${server.address().port}/api/industry${path}`, {
    method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  const legacy = { dimensions: ['测试维度'], sources: ['测试来源'] };
  assert.deepEqual(await (await api('/preferences', 'PUT', legacy)).json(), legacy);
  assert.equal((await api('/preferences', 'PUT', { ...legacy, dimensions: [] })).status, 400);
  assert.deepEqual(await (await api('/preference-options')).json(), { ...legacy, sources: [DEFAULT_RESEARCH_SOURCE, ...legacy.sources] });
  assert.deepEqual(await (await api('/preference-options/dimensions', 'DELETE', { name: legacy.dimensions[0] })).json(), { dimensions: [], sources: [DEFAULT_RESEARCH_SOURCE, ...legacy.sources] });
  assert.deepEqual(await (await api('/preferences')).json(), legacy);
  assert.equal((await api('/preference-options/companies', 'DELETE', { name: '公司' })).status, 400);
  assert.equal((await api('/preference-options/sources', 'DELETE', { name: '来源', extra: true })).status, 400);
  assert.deepEqual(await (await api('/company-options')).json(), { companies: DEFAULT_COMPANIES });
  assert.deepEqual(await (await api('/company-options?includeDocuments=true')).json(), { companies: [...DEFAULT_COMPANIES, imported] });
  assert.deepEqual(await (await api('/company-options?includeDocuments=true', 'DELETE', { name: imported })).json(), { companies: DEFAULT_COMPANIES });
  assert.deepEqual(await (await api('/company-options?includeDocuments=true')).json(), { companies: DEFAULT_COMPANIES });
  assert.deepEqual(await (await api('/library')).json(), { companies: [{ name: imported, url }] });
  assert.deepEqual(await (await api('/company-options', 'POST', { name: imported })).json(), { companies: [...DEFAULT_COMPANIES, imported] });
  for (const name of [...DEFAULT_COMPANIES, imported]) removeCompanyOption(f.store, { name });
  assert.deepEqual(await (await api('/company-options')).json(), { companies: [] });
});
