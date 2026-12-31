import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FeishuBinding } from '../server/feishu-binding.mjs';
import { botPolicyMessage, isPolicyRestriction, policyCode, policyMessage } from '../server/feishu-policy.mjs';
import { applicationRunner } from './fixtures/fake-feishu-application.mjs';

test('21001 仅匹配明确的错误字段或带标签的错误码', () => {
  for (const error of [{code:21001}, {error:{code:'21001'}}, {cause:{response:{data:{code:21001}}}},
    {description:'错误码：21001'}, {message:'policy: access_denied (code=21001)'},
    {stdout:'{"ok":false,"error":{"code":21001}}'}]) assert.equal(isPolicyRestriction(error), true);
  for (const error of [{code:210010}, {code:'access_denied'}, {message:'timeout 21001 ms'},
    {message:'code: 121001'}, {message:'device_code=21001'}, {appId:'cli_21001'}, {stderr:'{"log_id":21001}'}])
    assert.equal(isPolicyRestriction(error), false);
});

test('应用登记遇到安全策略限制时保留绑定，隐藏 SDK 原始描述', async t => {
  const binding = new FeishuBinding({store:{setting:()=>({mode:'default'})}, run:async()=>{},
    registerApp:async()=>{ throw {code:'access_denied',description:'private-data 错误码: 21001'}; }});
  t.after(()=>binding.close());
  binding.registration.start();
  await binding.registration.work;
  const state = binding.registration.snapshot();
  assert.equal(state.failureCode, policyCode);
  assert.equal(state.error, policyMessage);
  assert.equal(state.status,'failed');
  assert.doesNotMatch(JSON.stringify(state),/private-data/);
});

test('21001 覆盖授权发起、确认和身份核验，不允许超时降级或泄露凭据', async t => {
  const cli = applicationRunner({defaultBound:false});
  let failure = 'start';
  const binding = new FeishuBinding({run:async(args,options)=>{
    if (failure === 'start' && args.includes('--no-wait')) return {ok:false,error:{code:21001}};
    if (args.includes('--device-code')) throw Object.assign(new Error('private-data'),{code:1,stderr:'{"error":{"code":"21001"}}'});
    if (failure === 'status') return {identities:{user:{status:'verify_failed',message:'code: 21001 timeout'}}};
    if (failure === 'bot') return {identities:{user:{available:false},bot:{error:{code:21001}}}};
    return cli.run(args,options);
  }});
  t.after(()=>binding.close());
  const restricted = error => error.code === policyCode && error.message === policyMessage;
  await assert.rejects(binding.start(),restricted);
  failure = null;
  const flow = await binding.start();
  await assert.rejects(binding.complete(flow.flowId),restricted);
  for (failure of ['status','bot']) {
    const bot=failure==='bot';
    const message=bot?botPolicyMessage:policyMessage;
    assert.deepEqual(await binding.status(),{bound:false,available:false,code:policyCode,error:message,...(bot?{policySource:'bot'}:{})});
    await assert.rejects(binding.requireBound(),{code:policyCode,message});
  }
});

test('飞书身份核验限制来源明确，只记录类别，已核验的用户不受机器人限制影响',async t=>{
  const records=[];
  let result;
  const store={setting:()=>({mode:'default'}),telemetry:{binding:()=> (_o,_p,details)=>records.push(details)}};
  const binding=new FeishuBinding({store,run:async()=>result});
  t.after(()=>binding.close());
  for(const source of ['bot','user','response']) {
    const denied={code:21001,message:'private'};
    result=source==='response'?denied:{identities:{[source]:denied}};
    await assert.rejects(binding.start({rebind:true}),{code:policyCode});
    assert.equal(records.at(-1).policySource,source);
    assert.doesNotMatch(JSON.stringify(records),/private/);
  }
  result={identities:{user:{verified:true},bot:{code:21001}}};
  assert.notEqual((await binding.status()).code,policyCode);
});
