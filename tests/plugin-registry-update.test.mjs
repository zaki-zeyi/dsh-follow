import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';

const source = readFileSync(new URL('../plugin/client.js', import.meta.url), 'utf8');
const baseName = 'dsh-industry-research';
const updateSlot = 'industry-research.registry-update';
const available = (version, fields) => ({ version, bundle: true, prerelease: false, ...fields });
const listed = (...versions) => ({ ok: true, value: { status: 'listed', versions } });
const refused = problem => ({ ok: true, value: { status: 'refused', problem } });
const text = node => typeof node === 'string' ? node : (node?.children ?? []).map(text).join('');
const flush = async () => { for (let i = 0; i < 12; i++) await Promise.resolve(); };

function fixture({ name = baseName, access = true, navigation = true, remote = true, listVersions = () => listed() } = {}) {
  const rows = new Map(), listeners = new Map(), calls = [], opens = [], fetches = [];
  const react = { createElement: (type, props, ...children) => ({ type, props, children }) };
  let active, loaded, timerCount = 0;
  for (const method of ['useState', 'useRef', 'useEffect']) react[method] = (...args) => active[method](...args);
  function renderInScope(component, props) {
    const values = [], effects = [];
    let i = 0;
    const hooks = {
      useState(initial) {
        const key = i++;
        if (!(key in values)) values[key] = initial;
        return [values[key], value => { values[key] = typeof value === 'function' ? value(values[key]) : value; }];
      },
      useRef(initial) { const key = i++; return values[key] ??= { current: initial }; },
      useEffect(fn) { effects.push(fn); },
    };
    const render = () => { i = 0; effects.length = 0; active = hooks; return component(props); };
    return { render, mount() { render(); const disposers = effects.map(fn => fn()); return () => disposers.forEach(fn => fn?.()); } };
  }
  function on(event, fn) { listeners.set(event, fn); return () => listeners.delete(event); }
  const pluginNavigation = { openBundle(packageName) { opens.push(packageName); } };
  const slots = { inject(_name, fn) { return fn(); }, register(options, row) { rows.set(options.name, { options, row }); return () => rows.delete(options.name); } };
  const remotes = { $on: on, pluginManager: {
    listVersions(packageName, options, signal) { calls.push({ packageName, options, signal }); return listVersions(packageName, options, signal); },
    updateBundle() { assert.fail('the notice must not update the plugin'); },
    installBundle() { assert.fail('the notice must not install the plugin'); },
  } };
  const window = { __ModuleLoader__: { load(value) { loaded = value; } }, location: { origin: 'https://host.example', protocol: 'https:' } };
  // npm packaging replaces this registration ID, including for a custom scope.
  const scoped = source.replace(/^  id: 'dsh-industry-research',/m, `  id: '${name}',`);
  runInNewContext(scoped, {
    window, AbortController,
    fetch(path) { fetches.push(path); return Promise.resolve({ ok: true, json: async () => ({ state: 'ready', url: 'http://127.0.0.1:5088' }) }); },
    setTimeout() { return ++timerCount; }, clearTimeout() {},
  });
  loaded.factory(() => react).apply({ slots, inject(deps, callback) {
    assert.deepEqual(Array.from(deps), ['slots', 'pluginNavigation', 'remote', 'remote.pluginManager', 'remoteAccess']);
    if (!navigation || !remote) return;
    callback({ slots, remote: remotes, on, get(key) { return key === 'pluginNavigation' ? pluginNavigation : undefined; },
      remoteAccess: { whenAccess(method, cb) { assert.equal(method, 'pluginManager/listVersions'); if (access) return cb(); } },
    });
  } });
  const panel = renderInScope(rows.get('main').row, { renderSlot: slot => rows.get(slot)?.row() });
  const noticeEntry = rows.get(updateSlot)?.row();
  const notice = noticeEntry ? renderInScope(noticeEntry.type, noticeEntry.props) : null;
  return { calls, opens, fetches, listeners, notice, panel, noticeEntry, get timerCount() { return timerCount; } };
}

test('shows the native manager candidate and only opens the exact registered bundle detail', async () => {
  const name = '@custom-scope/dsh-industry-research';
  const f = fixture({ name, listVersions: () => listed(
    available('0.14.3', { prerelease: true }), available('0.14.2', { deprecated: 'deprecated' }),
    available('0.14.1', { bundle: false }), available('0.14.0', { incompatible: {} }),
    available('0.13.60'), available('0.13.59'),
  ) });
  const unmount = f.notice.mount();
  await flush();
  const notice = f.notice.render(), [button] = notice.children;
  assert.equal(notice.props.role, 'status');
  assert.equal(button.type, 'button');
  assert.equal(button.props.type, 'button');
  assert.match(text(button), /发现新版本 v0\.13\.60.*查看插件详情/);
  assert.deepEqual(f.calls.map(call => call.packageName), [name]);
  assert.equal(f.calls[0].signal.aborted, false);
  assert.deepEqual(Object.keys(f.calls[0].options), []);
  assert.deepEqual(f.fetches, []);
  assert.equal(f.timerCount, 0);
  assert.deepEqual(f.opens, []);
  button.props.onClick();
  assert.deepEqual(f.opens, [name]);
  assert.equal(f.calls.length, 1);
  const stopPanel = f.panel.mount();
  await flush();
  const [noticeEntry, iframe] = f.panel.render().children;
  assert.equal(noticeEntry.type, f.noticeEntry.type);
  assert.equal(iframe.type, 'iframe');
  assert.deepEqual(f.fetches, ['/industry-research/status']);
  stopPanel();
  unmount();
});

test('hides the notice if DSH cannot report a usable registry update', async () => {
  for (const response of [listed(), listed(available('1.0.0-beta.2', { prerelease: true })), refused('not-updatable'),
    refused('network'), { ok: false, error: {} }, new Error('transport unavailable')]) {
    const f = fixture({ listVersions: () => { if (response instanceof Error) throw response; return response; } });
    const unmount = f.notice.mount();
    await flush();
    assert.equal(f.notice.render(), null);
    assert.equal(f.calls.length, 1);
    assert.equal(f.timerCount, 0);
    unmount();
  }
});

test('no navigation, remote, or access leaves the workbench usable without the notice', async () => {
  for (const flags of [{ navigation: false }, { remote: false }, { access: false }]) {
    const f = fixture(flags);
    assert.equal(f.notice, null);
    const unmount = f.panel.mount();
    await flush();
    const [emptyNotice, iframe] = f.panel.render().children;
    assert.equal(emptyNotice, undefined);
    assert.equal(iframe.type, 'iframe');
    assert.deepEqual(f.calls, []);
    unmount();
  }
});

test('refreshes only for host changes or resets and drops stale or unmounted responses', async () => {
  const answers = [];
  const f = fixture({ listVersions: () => new Promise(resolve => answers.push(resolve)) });
  const unmount = f.notice.mount();
  assert.equal(f.calls.length, 1);
  const changed = f.listeners.get('plugin-manager/changed');
  void changed();
  assert.equal(f.calls.length, 2);
  assert.equal(f.calls[0].signal.aborted, true);
  answers[1](listed(available('0.14.0')));
  answers[0](listed(available('0.13.59')));
  await flush();
  assert.match(text(f.notice.render()), /v0\.14\.0/);
  void f.listeners.get('connection/reset')();
  assert.equal(f.calls.length, 3);
  assert.equal(f.notice.render(), null);
  unmount();
  assert.equal(f.calls[2].signal.aborted, true);
  assert.equal(f.listeners.size, 0);
  answers[2](listed(available('0.14.2')));
  await flush();
  assert.equal(f.notice.render(), null);
  void changed();
  assert.equal(f.calls.length, 3);
  assert.equal(f.timerCount, 0);
});
