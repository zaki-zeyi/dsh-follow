import { displayError, tr, workbenchFetch } from './locale.mjs';
import { RepairButton } from './RepairButton.jsx';
import React, { useEffect, useRef, useState } from 'react';
import { BindingDialog, OnDemandBinding, canRebind } from './ReleaseFeishuBinding.jsx';
import { LarkCliSetup } from './LarkCliSetup.jsx';
import { DiagnosticsToggle } from './FeishuDiagnostics.jsx';
import { feishuStatusRequestTimeout } from '../server/feishu-status-timeouts.mjs';

async function request(path, options = {}) {
  const response = await workbenchFetch(`/api/${path}`, { cache: 'no-store', signal: AbortSignal.timeout(25000), ...options });
  const value = await response.json();
  if (!response.ok) throw new Error(value.error ?? tr('无法检查飞书绑定'));
  return value;
}
async function readConfig(query = '') {
  const config = await request('config' + query);
  if (typeof config?.cloudOnly !== 'boolean') throw new Error(tr('无法确认工作台运行模式'));
  return config;
}
async function resolveFeishuRoot(config) {
  const root = config.feishuRoot;
  if (!config.cloudOnly || !root || root.folderToken || root.folderUrl || !config.documentScope) return config;
  const resolved = await readConfig('?resolveRootFor=' + encodeURIComponent(config.documentScope));
  return resolved.feishuRoot?.folderToken ? resolved : { ...config, feishuRootError: resolved.feishuRootError, feishuRootErrorCode:resolved.feishuRootErrorCode };
}
async function readIdentity({ restoring = false } = {}) {
  // A saved application's first status may wait for its private CLI download.
  const timeout = feishuStatusRequestTimeout + (restoring ? 150_000 : 0);
  const binding = await request('feishu-binding', { signal: AbortSignal.timeout(timeout) });
  if (typeof binding?.bound !== 'boolean' || (binding.bound && (binding.available === false || binding.authenticated === false))) throw new Error(tr('无法确认飞书绑定状态'));
  return binding;
}

// Guest library cards are local and public. All account data stays behind the
// private workspace gate; guests receive no cached config, identity or store keys.
const identityFields = ['appId', 'openId'];
const scopeFields = ['cloudOnly', 'documentScope', 'publicationScope', 'topicScope', 'internalDirectoryName'];
const differs = (fields, a, b) => fields.some(key => a?.[key] !== b?.[key]);
const checking = { ready: false, config: { cloudOnly: true } };
const guest = { ...checking, sharedCards: true };
export function FeishuStartupGate({ workspace }) {
  const [access, setAccess] = useState(checking), [dialog, setDialog] = useState(null);
  const [startupError, setStartupError] = useState('');
  const [notice, setNotice] = useState('');
  const tab = useRef(null), generation = useRef(0), pending = useRef(null);
  const focusAfterDialog = useRef(null);
  const current = id => generation.current === id;
  async function inspect({ previousView } = {}) {
    const id = ++generation.current;
    setStartupError('');
    // A manual rebind/replace may have just changed accounts, or failed.
    // Detach the old scope even if the following checks fail or time out.
    if (access.ready && previousView) tab.current = previousView.tab;
    setAccess(checking);
    try {
      const mode = await readConfig();
      if (!current(id)) return;
      const binding = mode.cloudOnly ? await readIdentity({ restoring: true }) : null;
      if (!current(id)) return;
      if (mode.cloudOnly && !binding.bound) {
        setAccess(guest);
        if (['FEISHU_CHECK_TIMEOUT', 'FEISHU_CHECK_NETWORK_ERROR'].includes(binding.code)) setStartupError(binding.error);
        return;
      }
      let config = mode.cloudOnly ? await readConfig() : mode;
      if (!current(id)) return;
      if (differs(scopeFields, mode, config)) throw new Error(tr('工作台配置在验证期间已更改，请重新检查绑定'));
      config = await resolveFeishuRoot(config);
      if (!current(id)) return;
      const changed = differs(identityFields, access.binding, binding) || differs(scopeFields, access.config, config);
      if (access.ready && changed) location.hash = '';
      // Restore local filters only to the same verified workspace and tab, never to the guest preview.
      const restoredView = access.ready && !changed && previousView?.tab === tab.current ? previousView : null;
      setAccess({ ready:true, epoch:id, config, binding, restoredView });
    } catch (error) { if (current(id)) { setAccess(guest); setStartupError(error.message); } }
  }
  useEffect(() => { void inspect(); return () => { generation.current++; pending.current = null; }; }, []);

  function cancel() {
    if (dialog) focusAfterDialog.current = pending.current?.trigger;
    generation.current++; pending.current = null; setDialog(null);
    // Cancel never confirms an identity or resumes private workspace reads.
    setAccess(current => current.ready ? current : guest);
  }
  useEffect(() => {
    if (dialog || !focusAfterDialog.current) return;
    const trigger = focusAfterDialog.current;
    focusAfterDialog.current = null;
    const frame = requestAnimationFrame(() => {
      if (!pending.current && trigger.isConnected) trigger.focus();
    });
    return () => cancelAnimationFrame(frame);
  }, [dialog]);
  useEffect(() => {
    const changed = () => {
      if (pending.current?.intent === 'task-link' && pending.current.hash !== location.hash) cancel();
    };
    window.addEventListener('hashchange', changed);
    return () => window.removeEventListener('hashchange', changed);
  }, []);
  async function finish(id, binding, config, confirmedIdentity) {
    // Read fresh publication/document scopes after registration. A successful
    // installation, app selection or QR acknowledgement alone is not access.
    const previous = config;
    if (binding || !config) config = await readConfig();
    if (!current(id) || !pending.current) return;
    if (binding) config = await resolveFeishuRoot(config);
    if (!current(id) || !pending.current) return;
    const { intent, proceed, expected } = pending.current;
    const changed = (previous && differs(scopeFields, previous, config)) ||
      (confirmedIdentity && identityFields.some(key => confirmedIdentity[key] != null && confirmedIdentity[key] !== binding?.[key])) ||
      (expected && (differs(identityFields, expected.binding, binding) || differs(scopeFields, expected.config, config)));
    if (intent === 'task-link' && pending.current.hash !== location.hash) { cancel(); return; }
    pending.current = null; setDialog(null); setStartupError('');
    if (changed) {
      // Never replay an operation selected for another account or directory.
      setNotice(tr('飞书账号、应用或目录已更改。已刷新工作台，请重新选择操作。'));
      location.hash = '';
      setAccess({ ready:true, epoch:id, config, binding });
    } else if (proceed) proceed();
    else {
      if (intent !== 'task-link' && intent !== 'bind') location.hash = '';
      setAccess({ ready:true, epoch:id, config, binding, intent });
    }
  }
  function fail(id, error, cli = false) {
    if (!current(id) || !pending.current) return;
    pending.current.proceed = null;
    setAccess(guest); setDialog({ phase:'error', error:error.message, cli });
  }
  async function preflight() {
    const id = ++generation.current;
    let cliHelp = false;
    try {
      setStartupError('');
      if (!pending.current.proceed) setDialog({phase:'checking'});
      const config = await readConfig();
      if (!current(id)) return;
      if (!config.cloudOnly) { await finish(id, null, config); return; }
      let binding = await readIdentity({ restoring: true });
      if (!current(id)) return;
      if (binding.bound) { await finish(id, binding, config); return; }
      pending.current.proceed = null; setAccess(guest); setDialog({phase:'checking'});
      if (['LARK_CLI_NOT_FOUND','LARK_CLI_INCOMPATIBLE'].includes(binding.code)) {
        cliHelp = true;
        const cli = await request('feishu-cli');
        if (!current(id)) return;
        if (cli.autoInstallEligible === true) {
          setDialog({phase:'installing',managedVersion:cli.managed && cli.expectedVersion,version:cli.status === 'incompatible' ? cli.version : undefined});
          await request('feishu-cli', {method:'POST', headers:{'Content-Type':'application/json'}, body:'{}', signal:AbortSignal.timeout(180000)});
        }
        if (!current(id)) return;
        if (cli.autoInstallEligible === true || cli.status === 'ready') {
          setDialog({phase:'checking'});
          binding = await readIdentity();
          cliHelp = ['LARK_CLI_NOT_FOUND','LARK_CLI_INCOMPATIBLE'].includes(binding.code);
        }
        if (!current(id)) return;
        if (binding.bound) { await finish(id, binding); return; }
      }
      if (binding.available === false && !canRebind(binding.code)) {
        throw new Error(binding.error ?? tr('无法检查飞书授权'));
      }
      let registration;
      if (!canRebind(binding.code) && !(binding.flowId && binding.authorizationUrl)) {
        registration = await request('feishu-registration');
        if (!['idle','initializing','awaiting_scan','saving','completed','expired','failed'].includes(registration?.status)) throw new Error(tr('无法确认应用绑定进度'));
      }
      if (current(id)) setDialog({phase:'binding', id, binding, registration});
    } catch (error) { fail(id, error, cliHelp); }
  }
  function requireFeishu(intent, proceed, expected) {
    if (pending.current) return;
    if (access.ready && !access.config.cloudOnly) { proceed?.(); return; }
    setNotice('');
    pending.current = { intent, hash:intent === 'task-link' ? location.hash : null, trigger:document.activeElement, expected:access.ready ? expected : null, proceed:access.ready ? proceed : null };
    void preflight();
  }
  async function confirmed(flowId, confirmedIdentity) {
    if (!current(flowId) || !pending.current) return;
    const id = ++generation.current;
    setDialog({phase:'checking'});
    try {
      const binding = await readIdentity();
      if (!binding.bound) throw new Error(binding.error ?? tr('个人授权尚未确认，请重新检查绑定'));
      await finish(id, binding, undefined, confirmedIdentity);
    } catch (error) { fail(id, error); }
  }
  return <>
    <div inert={dialog ? true : undefined}>{workspace({
      key:access.ready ? access.epoch : 'guest', restricted:!access.ready, cacheSession:access.epoch,
      initialConfig:access.config, initialBinding:access.binding, initialIntent:access.intent,
      sharedCards:access.sharedCards === true && !dialog,
      initialTab:tab.current, restoredView:access.restoredView, onTabChange:next => { if (pending.current && !dialog) cancel(); tab.current = next; },
      requireFeishu, startupError, onCheck:inspect, notice,
    })}</div>
    {dialog?.phase === 'binding' ? <OnDemandBinding key={dialog.id} binding={dialog.binding} registration={dialog.registration} onClose={cancel} onRetry={preflight} onBound={identity => confirmed(dialog.id, identity)}/> : dialog &&
      <BindingDialog key={dialog.phase} title={dialog.phase === 'error' ? tr('无法确认飞书绑定') : tr('正在检查飞书绑定')} onClose={cancel}>
        {dialog.phase === 'error' ? <><p role="alert">{displayError(dialog.error)}<RepairButton area="feishu"/></p>{dialog.cli && <LarkCliSetup/>}<button className="primary" onClick={preflight}>{tr("重新检查绑定")}</button><DiagnosticsToggle/></> : <p role="status">{dialog.phase === 'installing'
          ? dialog.managedVersion ? tr`正在下载并校验工作台专用飞书 CLI ${dialog.managedVersion}，保留本机已有版本。完成后会自动检查原账号。` : dialog.version ? tr('飞书 CLI ')+dialog.version+tr(' 不兼容，正在安装工作台专用版本。原有安装将保留，完成后自动重新检查绑定。') : tr('正在准备飞书 CLI，完成后将重新检查当前账号…')
          : tr('正在确认当前飞书账号…')}</p>}
      </BindingDialog>}
  </>;
}
