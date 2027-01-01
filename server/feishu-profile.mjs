import { isPolicyRestriction } from './feishu-policy.mjs';
import { verificationTransportCode } from './feishu-monitor.mjs';
import { randomUUID } from 'node:crypto';
import { recordTrace } from './connection-trace.mjs';

// Port of merge02-04@4811d52: a unique App ID must update its named profile.
// Credentials always go through stdin; never change the CLI default selection.
export async function saveFeishuProfile(binding, appId, secret, diagnostics = {}) {
  async function execute(step,args,options) {
    diagnostics.credentialStep=step;
    const raw=await binding.run(args,options);
    let value=raw;
    if (typeof raw==='string' && raw.trimStart().startsWith('{')) value=JSON.parse(raw);
    if (value?.ok===false || value?.success===false || value?.error ||
        (value?.code!=null && Number(value.code)!==0) || isPolicyRestriction(value))
      throw Object.assign(new Error('Credential command rejected'),{cause:value,response:{data:value}});
    return value;
  }
  const selected = binding.applicationSnapshot();
  const validName = name => typeof name === 'string' && /^[A-Za-z0-9_-]{1,80}$/.test(name);
  const existingSelected = selected?.appId === appId && validName(selected.profile);
  let profile = existingSelected ? selected.profile : `research-${randomUUID()}`;
  const write = async command => {
    await execute(command[0]==='config' ? 'config_init' : 'profile_add',[...command, '--name', profile, '--app-id', appId, '--app-secret-stdin', '--brand', 'feishu'], { input: secret + '\n' });
    recordTrace(binding.store,'feishu.credentials.saved',{phase:'credential_storage',status:'completed',profile,appId});
  };
  if (existingSelected) {
    await write(['config', 'init']);
    return profile;
  }
  try { await write(['profile', 'add']); }
  catch (error) {
    if (isPolicyRestriction(error)) throw error;
    const text = [error?.message, error?.stdout, error?.stderr, error?.cause?.message].filter(Boolean).join('\n');
    if (!/already used by profile|unique app-id|already exists/i.test(text)) throw error;
    diagnostics.profileConflict=true;
    const list=()=>execute('profile_list',['profile','list']);
    let raw;
    try { raw=await list(); }
    catch (failure) {
      if (isPolicyRestriction(failure) || !verificationTransportCode(failure)) throw failure;
      diagnostics.lookupRetried=true;
      raw=await list();
    }
    recordTrace(binding.store,'feishu.profile.lookup',{phase:'profile_lookup',status:'completed',appId});
    const profiles = typeof raw === 'string' ? JSON.parse(raw) : raw;
    const matches = Array.isArray(profiles) ? profiles.filter(p => p?.appId === appId) : [];
    if (matches.length!==1 || !validName(matches[0].name)) throw error;
    profile = matches[0].name;
    await write(['config', 'init']);
  }
  return profile;
}
