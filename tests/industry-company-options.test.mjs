import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { Store } from '../server/store.mjs';
import { DEFAULT_COMPANIES, addCompanyOption, companyOptions, industryInputSchema, preferences, preferencesSchema } from '../server/industry.mjs';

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
  assert.deepEqual(addCompanyOption(store, { name: '后续公司' }), { companies: [...before.companies, '后续公司'] });
});
