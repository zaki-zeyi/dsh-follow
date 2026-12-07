import React, { useEffect, useState } from 'react';
import { Library } from 'lucide-react';
import { StartupBinding } from './ReleaseFeishuBinding.jsx';
import { LarkCliSetup } from './LarkCliSetup.jsx';

async function request(path, options = {}) {
  const response = await fetch(`/api/${path}`, { cache: 'no-store', signal: AbortSignal.timeout(25000), ...options });
  const value = await response.json();
  if (!response.ok) throw new Error(value.error ?? '无法检查飞书绑定');
  return value;
}

// Own the mount boundary: even deep links, background polling and tab caches
// must wait until the service has confirmed access to this workspace.
export function FeishuStartupGate({ workspace }) {
  const [attempt, setAttempt] = useState(0);
  const [gate, setGate] = useState({ phase: 'checking' });
  function retry() { setGate({ phase: 'checking' }); setAttempt(n => n + 1); }
  useEffect(() => {
    let live = true;
    async function inspect() {
      const config = await request('config');
      if (typeof config?.cloudOnly !== 'boolean') throw new Error('无法确认工作台运行模式');
      if (!config.cloudOnly) return { phase: 'ready', config };
      let binding = await request('feishu-binding');
      if (live && binding?.bound === false && binding.code === 'LARK_CLI_NOT_FOUND') {
        try {
          const cli = await request('feishu-cli');
          if (live && cli.autoInstallEligible === true) {
            setGate({ phase: 'installing' });
            await request('feishu-cli', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}', signal: AbortSignal.timeout(180000) });
          }
          // A newly usable CLI may already hold a valid account. Never infer
          // authorization from successful installation or start registration here.
          if (live && (cli.autoInstallEligible === true || cli.status === 'ready')) binding = await request('feishu-binding');
        } catch (error) { return { phase: 'error', error: error.message, cli: true }; }
      }
      if (typeof binding?.bound !== 'boolean') throw new Error('无法确认飞书绑定状态');
      if (binding.bound) return { phase: 'ready', config, binding };
      if (binding.code === 'APP_MISMATCH_OR_MISSING') return { phase: 'binding', binding };
      if (binding.available === false) return { phase: 'error', error: binding.error ?? '无法检查飞书授权', cli: true };
      if (!live) return;
      if (binding.flowId && binding.authorizationUrl) return { phase: 'binding', binding };
      const registration = await request('feishu-registration');
      if (!['idle', 'initializing', 'awaiting_scan', 'saving', 'completed', 'expired', 'failed'].includes(registration?.status)) throw new Error('无法确认应用绑定进度');
      return { phase: 'binding', binding, registration };
    }
    inspect().then(next => { if (live) setGate(next); }).catch(error => {
      if (live) setGate({ phase: 'error', error: error.message });
    });
    return () => { live = false; };
  }, [attempt]);

  async function finish(binding) {
    // Application registration may have changed all publication scope keys.
    setGate({ phase: 'checking' });
    try { setGate({ phase: 'ready', config: await request('config'), binding }); }
    catch (error) { setGate({ phase: 'error', error: error.message }); }
  }
  if (gate.phase === 'ready') return workspace(gate.config, gate.binding);
  return <main className="binding-gate" aria-label="飞书绑定">
    <header className="binding-gate-brand"><span aria-hidden="true">研</span>信息追踪平台</header>
    {gate.phase === 'binding' ? <StartupBinding binding={gate.binding} registration={gate.registration} onBound={finish} onRetry={retry}/> :
      <section className="binding-gate-card modal"><Library aria-hidden="true"/><h1>{gate.phase === 'error' ? '无法确认飞书绑定' : '正在检查飞书绑定'}</h1>
        {gate.phase === 'error' ? <><p role="alert">{gate.error}</p>{gate.cli && <LarkCliSetup/>}<button className="primary" onClick={retry}>重新检查绑定</button></> : <p role="status">{gate.phase === 'installing' ? '正在准备飞书 CLI，完成后将重新检查当前账号…' : '确认账号状态后进入工作台…'}</p>}
      </section>}
  </main>;
}
