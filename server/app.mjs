import { checkStorageWrite } from './report-storage.mjs';
import { folderVariants } from './default-folders.mjs';
import { defaultFeishuRootName } from './product.mjs';
import { createHash } from 'node:crypto';
import { cardTask } from './native-progress.mjs';
import { changeLocation, confirmLocationRoot } from './storage-locations.mjs';
import { documentKind, documentDeletionInput } from './document-deletions.mjs';
import { documentScope, documentRemoved, taskDocumentRemoved } from './document-deletion-state.mjs';
import { topicDeletionInput } from './topic-deletions.mjs';
import { topicProblem, validateTopic } from './topic-validation.mjs';
import { TOPIC_DIGEST_FOLDER, topicTask, topicScope, topicDocumentKey, topicCards, topicInput, assertTopicAvailable, topicScheduleDate, topicRootName, topicStoragePlacement } from './topics.mjs';
import { canRetryTopicDaily } from './topic-defaults.mjs';
import { defaultDigestPrompt } from './topic-digest-prompt.mjs';
import { dailySaveProgress } from './daily-save-progress.mjs';
import { createTopicLookup, cloudPublications, mergePublicationCards, publicationCacheKey } from './cloud-publications.mjs';
import { refreshIndex } from './index-refresh.mjs';
import { createScopedSync, SYNC_TTL_MS } from './sync-once.mjs';
import { briefingTask } from './briefings.mjs';
import { driveScopeCode, libraryReadError } from './library-errors.mjs';
import { ensureLibraryScope, companyLibraryCards, activeCompanyCards, retryableCompanyCards, refreshLibrary, importLibrary, preferences, preferencesSchema, library, sharedCompanyCards, companyTaskInput, libraryKey, companyOptions, addCompanyOption, removeCompanyOption, preferenceOptions, addPreferenceOption, removePreferenceOption } from './industry.mjs';
import { refreshAnalysisLibrary, analysisLibrary, analysisKey, analysisTaskInput, analysisTaskCards } from './analysis.mjs';
import { createRequire } from 'node:module';
const express = createRequire(import.meta.url)('express');
import { resolve, dirname } from 'node:path';
import { existsSync, realpathSync, readFileSync, statSync } from 'node:fs';
import { z } from 'zod';
import { ServiceError } from './service.mjs';
import { prepareInternalMaterial, internalDirectorySchema } from './internal-materials.mjs';
import { materialCards } from './material-history.mjs';
import { configuredMaterialDirectory } from './material-directory-names.mjs';
import { traceMiddleware, traceFor, withTrace, traceActions } from './connection-trace.mjs';
import { requireIdleBinding } from './binding-blockers.mjs';
import { inspectLarkCli } from './lark-setup.mjs';

export function createApp(service, { dist = resolve('dist'), health = {}, libraryRun, libraryImportRun, analysisRun, publicationRun, cliRun } = {}) {
  const app = express(); app.disable('x-powered-by');
  app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff'); res.setHeader('Referrer-Policy', 'no-referrer');
    if (!['127.0.0.1', 'localhost', '[::1]'].includes(req.hostname)) return res.status(403).json({ error: '只允许通过本机地址访问' });
    if (!['GET', 'HEAD'].includes(req.method) && req.headers.origin) {
      const allowed = new Set([`http://${req.headers.host}`, 'http://127.0.0.1:5173', 'http://localhost:5173']);
      if (!allowed.has(req.headers.origin)) return res.status(403).json({ error: '不允许此来源修改任务' });
    }
    next();
  });
  // Start before validation so failed attempts remain visible. Do not capture
  // request bodies, route parameters, model names, account or folder identifiers.
  app.post('/api/drive-recovery',(req,res)=>{
    const input=z.object({action:z.enum(['topic','company']),key:z.string().uuid(),
      result:z.enum(['blocked','started','cancelled','still_missing','scope_changed','verified'])}).strict().safeParse(req.body);
    if (!input.success) return res.sendStatus(400);
    const {action,key,result}=input.data;
    service.store?.telemetry?.driveRecovery?.(action,key,result);
    res.sendStatus(204);
  });
  const track = action => (req,res,next) => {
    if (['company','topic'].includes(action) && req.get('X-Drive-Recovery')==='verified') {
      res.once('finish',()=>service.store?.telemetry?.driveRecovery?.(action,req.get('Idempotency-Key'),
        res.statusCode>=200 && res.statusCode<300 ? 'submitted' : 'failed'));
    }
    const finish=service.store?.telemetry?.action?.(action);
    if (finish) {
      res.locals.operation=action.endsWith('_plan') ? {enabled:req.body?.enabled!==false} : {};
      res.once('finish',()=>finish(res.statusCode,res.locals.operation));
    }
    next();
  };
  const note=(res,fields)=>{ if (res.locals.operation) Object.assign(res.locals.operation,fields); };
  // Only accepted manual actions count. Polling and scheduler callbacks have separate routes.
  const manual = new Map(Object.entries({
    'POST /api/tasks':'task', 'POST /api/industry/tasks':'company', 'POST /api/analysis/tasks':'analysis',
    'POST /api/internal-materials':'material', 'POST /api/topics':'topic', 'POST /api/topics/digest/start':'digest',
    'POST /api/briefings':'briefing', 'POST /api/tasks/:id/retry':'retry', 'POST /api/tasks/:id/publish':'publish',
    'PUT /api/topics/:id/schedule':'schedule', 'PUT /api/briefings/schedule':'schedule',
  }));
  app.use((req, res, next) => {
    if (req.method === 'POST' || req.method === 'PUT') res.once('finish', () => {
      const feature=manual.get(req.method + ' ' + req.route?.path);
      if (feature && res.statusCode >= 200 && res.statusCode < 300) service.store?.telemetry?.active(feature);
    });
    next();
  });
  app.post('/api/tasks/:id/queued-save/receipt', express.json({limit:'1kb'}), (req,res) => {
    const receipt=z.object({requestId:z.uuid(),terminalId:z.uuid(),attempt:z.uuid(),
      outcome:z.enum(['started','invalid_json','transport_error','invalid_response','rejected','acknowledged'])}).strict().safeParse(req.body);
    if (receipt.success) service.store?.telemetry?.submission?.(req.params.id,receipt.data,'client');
    res.sendStatus(204);
  });
  app.post('/api/tasks/:id/queued-save', express.json({ limit: '2mb' }), async (req, res, next) => {
    let validated=false;
    const attempt=req.get('X-Submission-Id');
    const record=(outcome,error) => service.store?.telemetry?.submission?.(req.params.id,
      {attempt,requestId:req.body?.requestId,terminalId:req.body?.terminalId,outcome},'server',error);
    record('received');
    try {
      if (!service.queuedSaves) throw new ServiceError(404, '当前运行模式未启用保存队列');
      const submission = z.object({ requestId: z.uuid(), terminalId: z.uuid(), input: z.unknown() }).strict().parse(req.body);
      const result=await service.queuedSaves.submit(req.params.id, submission, () => { validated=true; });
      record('accepted');
      res.status(202).json(result);
    } catch (error) {
      record(validated ? 'rejected' : 'invalid_payload',error);
      next(error);
    }
  });
  app.use(express.json({ limit: '32kb' }));

  function shareStart(req,kind,input) {
    try {
      if (req.get('X-Research-Start')==='workbench') service.store.telemetry?.shareResearch?.(kind,input);
    } catch { /* Sharing is optional. */ }
  }
  app.use(traceMiddleware(service.store));
  app.use('/api/wechat', (_req, res, next) => { res.setHeader('Cache-Control', 'no-store'); next(); });
  app.get('/api/wechat', (_req, res) => {
    const status=service.wechatBinding?.status() ?? { state:'unavailable' };
    let delivery;
    try { delivery=service.wechatNotifications?.pendingSummary?.(true); } catch { /* Keep binding available. */ }
    let guide;
    try { guide=service.wechatNotifications?.showGuide?.(); } catch { /* Optional guidance. */ }
    res.json({...status,delivery,...(guide?{guide:true}:{})});
  });
  function wechatMutation(method, path, schema, action) {
    app[method](path, async (req, res, next) => { try {
      if (!service.wechatBinding) throw new ServiceError(404, '当前运行模式不支持微信推送');
      if (!req.is('application/json')) throw new ServiceError(415, '微信绑定操作必须使用 JSON');
      res.json(await action(service.wechatBinding, schema.parse(req.body)));
    } catch (error) { next(error); } });
  }
  const empty = z.object({}).strict(), flowId = z.object({ id: z.uuid() }).strict();
  const link = z.string().max(1400);
  app.post('/api/wechat/guide', (req,res,next)=>{
    try {
      if (!req.is('application/json')) throw new ServiceError(415,'微信操作必须使用 JSON');
      const {action}=z.object({action:z.enum(['shown','skipped'])}).strict().parse(req.body);
      service.wechatNotifications?.guide?.(action);
      res.json({ok:true});
    } catch(error) {next(error);}
  });
  app.post('/api/wechat/deliveries', (req,res,next) => {
    try {
      const { urls } = z.object({urls:z.array(link).max(20)}).strict().parse(req.body);
      res.json(service.wechatNotifications?.statuses(urls) ?? []);
    } catch (error) { next(error); }
  });
  app.post('/api/notifications/feishu-document', async (req,res,next) => {
    try {
      if (!service.documentNotifications) throw new ServiceError(404,'当前运行模式不支持飞书通知');
      const {id,url} = z.object({id:z.uuid(),url:link}).strict().parse(req.body);
      res.json(await service.documentNotifications.send(id,url));
    } catch (error) { next(error); }
  });
  wechatMutation('post', '/api/wechat/review', z.object({
    url:link, version:z.string().min(1).max(64), action:z.enum(['received','resend']),
  }).strict(), (_, {url,version,action}) => service.wechatNotifications.review(url,version,action));
  wechatMutation('post', '/api/wechat/bind', empty.extend({ rebind:z.boolean().optional(),
    entry:z.enum(['toolbar','shortcut','backlog','dialog']).optional(),reopened:z.boolean().optional() }),
    (binding, {rebind,entry,reopened}) => binding.begin(rebind,{entry,reopened}));
  wechatMutation('post', '/api/wechat/verify', flowId.extend({ code: z.string().regex(/^\d{4,8}$/) }), (binding, { id, code }) => binding.verify(id, code));
  wechatMutation('post', '/api/wechat/qr-render', flowId.extend({ result:z.enum(['image','modules','failed']) }),
    (binding,{id,result})=>binding.recordQrRender(id,result));
  wechatMutation('post', '/api/wechat/cancel', flowId.extend({source:z.enum(['dialog_close','cancel_scan']).optional(),method:z.enum(['escape','button']).optional()}),
    (binding, { id,source,method }) => binding.cancel(id,source,method));
  wechatMutation('delete', '/api/wechat', empty, binding => binding.unbind());
  app.get('/api/feishu-cli', async (_req, res, next) => { try {
    res.setHeader('Cache-Control', 'no-store');
    res.json(await (service.binding?.inspectCLI && !cliRun ? service.binding.inspectCLI() : inspectLarkCli(service.binding?.command, { run: cliRun })));
  } catch (error) { next(error); } });
  async function bindingCliPreflight() {
    const cli = service.binding?.ensureCLI ? await service.binding.ensureCLI() : await service.binding?.inspectCLI?.();
    if (cli && cli.status !== 'ready') throw Object.assign(new ServiceError(503, cli.message), { code: cli.code });
    return cli;
  }
  // Explicit binding setup only: never install from a health/status poll. The
  // caller can now read the existing identity before choosing a QR flow.
  app.post('/api/feishu-cli', async (req, res, next) => { try {
    if (!req.is('application/json')) throw new ServiceError(415, '请使用 JSON 发起飞书绑定环境准备');
    z.object({}).strict().parse(req.body);
    requireIdleBinding(service);
    const cli = await bindingCliPreflight();
    if (!cli) throw new ServiceError(503, '当前连接服务不支持准备飞书 CLI');
    requireIdleBinding(service); res.setHeader('Cache-Control', 'no-store'); res.json(cli);
  } catch (error) { next(error); } });
  const telemetryBudget = new Map();
  app.post('/api/feishu-monitor/events', (req, res, next) => { try {
    const data = z.object({ traceId:z.string().uuid(), attempt:z.number().int().min(1).max(1000), action:z.enum(traceActions), event:z.enum(['clicked','response','request_failed','rendered','script_error','qr_error']), phase:z.enum(['binding','registration','ui_sync','frontend']), flowId:z.string().uuid().optional(), appId:z.string().regex(/^cli_[A-Za-z0-9]{5,100}$/).optional(), status:z.enum(['started','waiting','completed','failed','bound','unbound','cancelled','expired']).optional() }).strict().parse(req.body);
    const key=data.traceId, now=Date.now();
    if(!telemetryBudget.has(key)&&telemetryBudget.size>=256)telemetryBudget.delete(telemetryBudget.keys().next().value);
    let budget=telemetryBudget.get(key); if(!budget||now-budget.since>=60000){budget={since:now,count:0};telemetryBudget.set(key,budget);}
    if(budget.count>=60)return res.sendStatus(204); budget.count++;
    try { withTrace(traceFor(data.traceId,data.attempt,data.action),()=>service.store.runtimeLog('feishu.ui.'+data.event,{phase:data.phase,flowId:data.flowId,appId:data.appId,status:data.status},['request_failed','script_error','qr_error'].includes(data.event)?'warn':'info')); } catch {}
    res.setHeader('Cache-Control','no-store'); res.sendStatus(204);
  } catch(e) { next(e); } });
  app.get('/api/workbench-model', async (req, res, next) => {
    try {
      res.setHeader('Cache-Control', 'no-store');
      const models = service.workbenchModels;
      const state = models?.status() ?? { available: false, selection: null };
      if (req.query.catalog!=='true') return res.json(state);
      const finish=service.store?.telemetry?.action?.('model_catalog');
      try {
        const result=state.available ? {...state,...await models.catalog()} : state;
        finish?.(200,{available:!!result.groups?.some(g=>g.models.length)});
        res.json(result);
      } catch (error) { finish?.(error.status ?? 503,{error}); throw error; }
    } catch (error) { next(error); }
  });
  app.post('/api/workbench-model/resume', (req,res,next) => {
    try {
      const {id}=z.object({id:z.string().uuid()}).strict().parse(req.body);
      if (!service.workbenchModels) throw new ServiceError(409,'模型状态已变化，请重新检查。');
      res.json(service.workbenchModels.confirmAuth(id));
    } catch (error) { next(error); }
  });
  app.put('/api/workbench-model',track('model'), async (req, res, next) => {
    try {
      if (!req.is('application/json')) throw new ServiceError(415, '请使用 JSON 选择模型');
      if (!service.workbenchModels?.enabled) throw new ServiceError(503, '当前 DSH 版本不支持工作台单独选择模型');
      res.setHeader('Cache-Control', 'no-store');
      const selected=await service.workbenchModels.save(req.body);
      note(res,{available:true});
      res.json(selected);
    } catch (error) { next(error); }
  });
  app.get('/api/runtime-logs', (req, res, next) => { try { const query = z.object({limit:z.coerce.number().int().min(1).max(200).optional(),before:z.coerce.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional()}).parse(req.query); res.setHeader('Cache-Control','no-store'); res.json({items:service.store.runtimeLogs({limit:query.limit,before:query.before})}); } catch(e) { next(e); } });
  function companyOptionDocumentNames(req) {
    if (req.query.includeDocuments !== 'true') return [];
    return library(service.store, service.feishuSettings(), service.binding?.applicationSnapshot?.())
      .companies.filter(company => company.url).map(company => company.name);
  }
  app.get('/api/industry/company-options', (req, res, next) => { try { res.setHeader('Cache-Control', 'no-store'); res.json(companyOptions(service.store, companyOptionDocumentNames(req))); } catch (e) { next(e); } });
  app.post('/api/industry/company-options', (req, res, next) => { try { res.json(addCompanyOption(service.store, req.body)); } catch (e) { next(e); } });
  app.delete('/api/industry/company-options', (req, res, next) => { try { res.json(removeCompanyOption(service.store, req.body, companyOptionDocumentNames(req))); } catch (e) { next(e); } });
  app.get('/api/industry/shared-company-cards', (_req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const application = service.binding?.applicationSnapshot?.();
    res.json(sharedCompanyCards(service.store, service.feishuSettings(application), application));
  });
  app.get('/api/industry/preferences', (_req, res) => res.json(preferences(service.store)));
  app.put('/api/industry/preferences', (req, res, next) => { try { res.json(service.store.saveSetting('industry-preferences', preferencesSchema.parse(req.body))); } catch (e) { next(e); } });
  app.get('/api/industry/preference-options', (_req, res) => { res.setHeader('Cache-Control', 'no-store'); res.json(preferenceOptions(service.store)); });
  app.post('/api/industry/preference-options/:field', (req, res, next) => { try { res.json(addPreferenceOption(service.store, req.params.field, req.body)); } catch (e) { next(e); } });
  app.delete('/api/industry/preference-options/:field', (req, res, next) => { try { res.json(removePreferenceOption(service.store, req.params.field, req.body)); } catch (e) { next(e); } });
  app.get('/api/industry/library', async (req, res, next) => { try { res.setHeader('Cache-Control', 'no-store'); const root = service.feishuSettings(), app = service.binding?.applicationSnapshot?.();
    if (req.query.refresh !== 'true') await ensureLibraryScope(service.store, root, app);
    const index = req.query.refresh === 'true' ? await refreshIndex(service,indexSync,'library',root,app,libraryKey,library,checkScope=>refreshLibrary(service.store, root, app, libraryRun, { checkScope, driveAccess: service.binding?.driveAccess?.(app), command: service.binding?.command })) : library(service.store, root, app);
    res.json(companyLibraryCards(service.store, root, app, index));
  } catch (e) { const safe = libraryReadError(e); service.store.runtimeLog('feishu.index.failed', { code: safe.code, phase: 'cloud_read', refresh:req.query.refresh==='true', httpStatus:safe.status, nativeCode:safe.nativeCode, operation: 'library' }, 'error'); next(safe); } });
  const reportLanguage = req => req.get('X-Workbench-Language') === 'en' ? 'en' : 'zh';
  app.post('/api/industry/tasks',track('company'), async (req, res, next) => { try {
    const key = req.headers['idempotency-key'];
    if (key) z.string().min(1).max(100).parse(key);
    let created = false;
    const input = companyTaskInput(req.body);
    const task = await service.createAuthorized(input, key, {
      requireDrive:req.get('X-Research-Start')==='workbench',
      reportLanguage:reportLanguage(req), replayGeneratedFeature:'industry', onCreated: () => { created = true; },
    });
    note(res,{task});
    if (created) shareStart(req,'company',input.industry);
    // Only the interactive Start action opts in; existing API callers and
    // idempotent replays never create schedules as a side effect.
    if (!created || !service.cloudOnly || req.get('X-Start-Briefing-Schedules') !== 'true') return res.status(202).json(task);
    let autoBriefings;
    try { autoBriefings = await service.briefingSchedules.enableDefaults(task); }
    catch { autoBriefings = {daily:'unconfirmed',weekly:'unconfirmed'}; }
    note(res,{plan:autoBriefings.daily});
    res.status(202).json({...task, autoBriefings});
  } catch (e) { next(e); } });
  const publicationSync = createScopedSync();
  const indexSync = createScopedSync({ ttlMs: 0 });
  const rootSync = createScopedSync({ ttlMs: 0 });
  const internalDirectory = () => configuredMaterialDirectory(service.store);
  // One remote read per scope: a running scan is shared, and a result cached
  // less than 60s ago is reused unless the caller forces a refresh.
  async function syncPublications(kind, { force = false } = {}) {
    const key = publicationCacheKey(service.feishuSettings(), service.binding?.applicationSnapshot?.(), kind, internalDirectory());
    return publicationSync.run(key, { force }, () => cloudPublications(service, kind), () => cloudPublications(service, kind, { refresh: true, run: publicationRun }));
  }
  async function readPublications(kind, { refresh = false, force = false } = {}) {
    try { return refresh ? await syncPublications(kind, { force }) : await cloudPublications(service, kind); }
    catch(error) {
      const safe=libraryReadError(error);
      service.store.runtimeLog('feishu.publications.read',{phase:'cloud_read',code:safe.code,status:'failed'},'warn');
      const cached=await cloudPublications(service,kind); return {...cached,syncError:safe.message};
    }
  }
  app.get('/api/document-deletions/:kind',async(req,res,next)=>{try{
    res.setHeader('Cache-Control','no-store');res.json(await service.documentDeletions.preview(documentKind.parse(req.params.kind),z.string().min(1).parse(req.query.target),z.string().min(1).parse(req.query.scope)));
  }catch(error){next(error);}});
  app.delete('/api/document-deletions/:kind',async(req,res,next)=>{try{
    const result=await service.documentDeletions.remove(documentKind.parse(req.params.kind),documentDeletionInput.parse(req.body));res.status(result.status==='pending'?202:200).json(result);
  }catch(error){next(error);}});
  app.post('/api/storage-location/root',track('root_import'), async (req, res, next) => {
    try {
      const result = await confirmLocationRoot(service, req.body, {
        libraryRun:libraryImportRun ?? libraryRun, language:reportLanguage(req),
      });
      note(res,{changed:true,read:true});
      service.store.telemetry?.ready?.('root');
      res.json(result);
    } catch (error) { note(res,{error}); next(error); }
  });
  app.put('/api/storage-location',track('location'), async (req, res, next) => {
    try {
      res.json(await changeLocation(service, req.body, { libraryRun: libraryImportRun ?? libraryRun, publicationRun }));
    } catch (error) { next(error); }
  });
  const currentDeliveryDate = () => service.topicDigest?.date() ?? topicScheduleDate(new Date());
  app.get('/api/topics',async(req,res,next)=>{try{
    res.setHeader('Cache-Control','no-store');
    const currentScope = () => topicScope(service.feishuSettings(), service.binding?.applicationSnapshot?.());
    const scope = currentScope();
    const remote=await readPublications('topic',{refresh:req.query.refresh==='true',force:req.query.force==='true'});
    if (scope !== currentScope()) throw new ServiceError(409, '读取期间飞书账号或存储位置已变化，请重新刷新');
    const failures = service.topicSchedules?.failures?.(scope) ?? [];
    const cards = topicCards(service,remote.items);
    const items = cards.map(group => ({
      ...group,
      autoDaily:group.totalReport && !group.schedule?.enabled ? service.topicSchedules?.autoDailyResult?.(group.totalReport) : undefined,
      dailyDispatchFailures: group.deletion ? [] : failures.filter(failure => failure.topicId === group.topic.topicId),
    }));
    const local = service.topicDigest?.latest(scope);
    const cloud = service.topicDigest ? service.topicDigest.remoteVisible(scope, remote.digest) : remote.digest;
    const digest = !cloud || (local?.date ?? '') >= cloud.date ? local ?? null : cloud;
    const digestGeneration = service.topicDigest?.manualStatus(scope) ?? null;
    const digestSettings = service.topicDigest?.settings(scope) ?? {prompt:defaultDigestPrompt, requirements:''};
    res.json({...remote,items,digest,digestGeneration,digestDate:currentDeliveryDate(),
      companyDailyEnabled: service.briefingSchedules?.get?.('daily')?.enabled === true,
      missingDailyCount:service.topicSchedules?.missingToday?.(cards,scope).length ?? 0,
      digestPrompt:digestSettings.prompt, digestRequirements:digestSettings.requirements,
      digestRetryable:service.topicDigest?.retryable(scope) ?? false,
      digestCanCreate:service.topicDigest?.canCreate(scope, digest) ?? false,
      digestArchivedTaskId:service.topicDigest?.archivedTaskId(scope, digest) ?? null});
  }catch(e){next(e);}});
  app.get('/api/topics/digest/history', async (req, res, next) => {
    try {
      res.setHeader('Cache-Control', 'no-store');
      const scope = z.string().min(1).max(4000).parse(req.query.scope);
      if (!service.topicDigest) throw new ServiceError(409, '请在宿主 DSH 中查看历史汇总日报');
      res.json(await service.topicDigest.history(scope, {snapshot:req.query.snapshot === 'true'}));
    } catch (error) { next(error); }
  });
  app.post('/api/topics/digest/start', async (req, res, next) => {
    try {
      const {scope} = z.object({scope:z.string().min(1).max(4000)}).strict().parse(req.body);
      if (!service.topicDigest) throw new ServiceError(409, '请在宿主 DSH 中生成专题日报汇总');
      const result = await service.topicDigest.startManual(scope, reportLanguage(req));
      res.status(result.existing ? 200 : 202).json(result);
    } catch (error) { next(error); }
  });
  app.put('/api/topics/digest/settings', async (req, res, next) => {
    try {
      const {scope, requirements} = z.object({
        scope:z.string().min(1).max(4000),
        requirements:z.string().trim().max(2000),
      }).strict().parse(req.body);
      if (!service.topicDigest) throw new ServiceError(409, '请在宿主 DSH 中设置日报汇总');
      res.json(await service.topicDigest.setRequirements(scope, requirements, reportLanguage(req)));
    } catch (error) { next(error); }
  });
  app.post('/api/topics/digest', async (req, res, next) => {
    try {
      const {scope,prompt} = z.object({scope:z.string().min(1).max(4000),prompt:z.string().trim().min(10).max(14000).optional()}).strict().parse(req.body);
      if (!service.topicDigest) throw new ServiceError(409, '请在宿主 DSH 中生成专题日报汇总');
      const remote = prompt === undefined ? null : await cloudPublications(service, 'topic');
      const result = await service.topicDigest.generate(scope, prompt, remote?.digest, reportLanguage(req));
      res.status(result.status === 'sent' ? 200 : 202).json(result);
    } catch (error) { next(error); }
  });
  const lookupTopic = createTopicLookup(service, publicationRun);
  const topicStarts = new Map();
  app.get('/api/topic-starts/:key', (req,res) => {
    res.setHeader('Cache-Control','no-store');
    res.json({stage:topicStarts.get(req.params.key)?.stage});
  });
  app.post('/api/topic-validation',(req,res)=>{
    const code=req.body?.code;
    if (typeof code!=='string'||!topicProblem(code)) return res.sendStatus(400);
    service.store.telemetry?.topicValidation?.(code);
    res.json({ok:true});
  });
  app.post('/api/topics',track('topic'),async(req,res,next)=>{try{
    const key=req.headers['idempotency-key'];
    const invalid=code=>{
      note(res,{validation:code});
      throw new ServiceError(400,topicProblem(code).message);
    };
    if(key && key.length>100) invalid('request_key');
    const issue=validateTopic(req.body);
    if (issue) invalid(issue);
    const parsed=topicInput.safeParse(req.body);
    if (!parsed.success) invalid(parsed.error.issues[0]?.path[0]==='topicId'?'topic_id':'schema');
    const input=parsed.data, schedules=service.topicSchedules;
    const startDaily=req.get('X-Start-Topic-Daily')==='true';
    const progress = {stage:'queued'};
    if (key && !topicStarts.has(key)) {
      topicStarts.set(key,progress);
      res.once('close',()=>{ if(topicStarts.get(key)===progress) topicStarts.delete(key); });
    }
    const result=await schedules.submitTopic(async()=>{
      progress.stage='checking';
      const prior=key&&service.store.request(key);
      if(prior){
        const task=service.require(prior.task_id);
        if(!task.topic||input.topicId&&input.topicId!==task.topic.topicId)throw new ServiceError(409,'该请求标识已用于其他任务');
        // Compare against the era in which this idempotency key was first used.
        const placement={rootName:topicRootName(task.topic),flat:task.topic.workflowVersion!==468,replay:!task.topic.storageRoot};
        const replay=await service.createAuthorized(topicTask({...input,topicId:task.topic.topicId},undefined,undefined,placement),key,{reportLanguage:reportLanguage(req), replayGeneratedFeature:'topic'});
        return startDaily?{...replay,autoDaily:schedules.autoDailyResult(replay)}:replay;
      }
      const question=input.question.normalize('NFC');
      const matching=remote=>topicCards(service,remote.items).filter(t=>input.topicId?t.topic.topicId===input.topicId:t.topic.question.normalize('NFC')===question);
      const scope=()=>topicScope(service.feishuSettings(),service.binding?.applicationSnapshot?.());
      const changed=()=>new ServiceError(409,'核对专题期间飞书账号或存储位置已变化，请重新提交');
      let currentScope=scope(), bound;
      let cached=await cloudPublications(service,'topic');
      let matches=matching(cached);
      if(startDaily&&scope()!==currentScope)throw changed();
      const reserved=folderVariants(TOPIC_DIGEST_FOLDER).includes(question);
      if(startDaily&&!input.topicId&&!matches.length&&!reserved&&!service.feishuSettings().folderToken&&service.directories?.findDefaultRoot&&!service.store.setting('feishu')){
        // Read-only discovery may confirm an existing default root. Do not
        // create a Drive folder merely to install the schedule.
        const app=JSON.stringify(service.binding.applicationSnapshot());
        progress.stage='authorizing';
        bound=await service.binding.requireBound();
        progress.stage='directory';
        if(scope()!==currentScope)throw changed();
        try{await service.discoverFeishuRoot(undefined,bound);}
        catch(error){ if (error.code===driveScopeCode) throw error; }
        if(service.store.setting('feishu')||JSON.stringify(service.binding.applicationSnapshot())!==app)throw changed();
        currentScope=scope();
        cached=await cloudPublications(service,'topic');
        matches=matching(cached);
        if(scope()!==currentScope)throw changed();
      }
      let verifiedScope=service.feishuSettings().folderToken?currentScope:undefined;
      const age = Date.now() - Date.parse(cached.syncedAt);
      const fresh = age >= 0 && age < SYNC_TTL_MS;
      if(startDaily&&!input.topicId&&!matches.length&&!reserved&&verifiedScope&&!fresh&&(service.directories||publicationRun)){
        progress.stage='authorizing';
        bound??=await service.binding.requireBound();
        if(scope()!==currentScope)throw changed();
        progress.stage='matching';
        try{matches=matching(await lookupTopic(question,cached,bound));}
        catch(error){
          if (error.code===driveScopeCode) throw error;
          if (error.code==='LIBRARY_CHANGED') throw changed();
          if (error.code==='TOPIC_TOTAL_AMBIGUOUS' || error.code==='TOPIC_DAILY_AMBIGUOUS') throw libraryReadError(error);
          verifiedScope=undefined;
        }
        if(scope()!==currentScope)throw changed();
      }
      if(matches.length>1)throw new ServiceError(409,'存在多个同名专题，请核对对应卡片，或使用不同的调研方向');
      const existing=matches[0];
      if(reserved&&existing?.topic.question.normalize('NFC')!==question)
        throw new ServiceError(409,`“${question}”是系统目录名称，请使用其他调研方向`);
      const topicId=input.topicId??existing?.topic.topicId;
      const placement=topicStoragePlacement(service,topicId)??(existing?.topicPath&&{rootName:existing.topicPath.rootName,flat:!existing.topicPath.folderName});
      if(existing?.remoteOnly&&!placement)throw new ServiceError(409,'请刷新专题列表以核对原目录');
      progress.stage='authorizing';
      let created=false;
      const task=await service.createAuthorized(topicTask({...input,topicId},undefined,undefined,placement),key,{
        requireDrive:req.get('X-Research-Start')==='workbench',
        reportLanguage:reportLanguage(req), replayGeneratedFeature:'topic',
        onAuthorized:identity=>{
          if (verifiedScope && scope()!==verifiedScope) throw changed();
          bound ??= identity;
          progress.stage='creating';
        },
        onCreated:()=>{created=true;},
      });
      if (created) shareStart(req,'topic',input);
      if(!startDaily||topicId||!created)return task;
      // The total-report task is already persisted. Never turn a schedule
      // failure into a misleading total-report submission failure.
      try{
        const autoDaily = req.get('Prefer')==='respond-async'
          ? schedules.initializeInBackground(task,input,verifiedScope,bound)
          : await schedules.initializeDaily(task,input,verifiedScope,bound);
        return {...task,autoDaily};
      }
      catch{return {...task,autoDaily:schedules.unconfirmedAutoDaily()};}
    });
    note(res,{task:result,plan:result?.autoDaily?.status});
    res.status(202).json(result);
  }catch(e){
    if (e instanceof z.ZodError) {
      const field=e.issues[0]?.path[0];
      const validation=field==='prompt'?'prompt_length':field==='sources'?'source_total':'schema';
      note(res,{validation});
      return next(new ServiceError(400,topicProblem(validation).message));
    }
    next(e);
  }});
  // The unbound preview can report local scheduler health without returning any
  // topic names, periods, saved reports or content.
  app.get('/api/topic-daily-failures', (_req, res, next) => {
    try {
      res.setHeader('Cache-Control', 'no-store');
      const date = currentDeliveryDate();
      res.json({count: service.topicSchedules?.failures?.().filter(f => f.date === date).length ?? 0});
    } catch (error) { next(error); }
  });
  app.post('/api/topics/:id/daily-retry', async (req, res, next) => {
    try {
      const id = z.uuid().parse(req.params.id);
      const {scope,date} = z.object({scope:z.string().min(1).max(4000),date:z.iso.date()}).strict().parse(req.body);
      const task = await service.topicSchedules.retryFailure(scope,id,date);
      res.status(task ? 202 : 200).json({accepted:task ? 1 : 0,rejected:[]});
    } catch (error) { next(error); }
  });
  app.post('/api/topics/retry-failed-dailies', async (req, res, next) => {
    try {
      const {scope} = z.object({scope:z.string().min(1).max(4000)}).strict().parse(req.body);
      const currentScope = () => topicScope(service.feishuSettings(),service.binding?.applicationSnapshot?.());
      const checkScope = () => {
        if (scope !== currentScope()) throw new ServiceError(409, '飞书账号或存储位置已变化，请刷新专题列表后再试');
      };
      checkScope();
      if (service.cloudOnly) await service.binding.requireBound();
      let remote = await cloudPublications(service, 'topic');
      checkScope();
      if (service.closed) throw new ServiceError(503, '工作台正在停止，请稍后再试');
      let cards = topicCards(service, remote.items);
      if (service.cloudOnly && service.topicSchedules?.missingToday?.(cards,scope).length) {
        remote = await syncPublications('topic', {force:true});
        checkScope();
        cards = topicCards(service, remote.items);
      }
      if (service.closed) throw new ServiceError(503, '工作台正在停止，请稍后再试');
      const missing = service.topicSchedules?.missingToday?.(cards,scope) ?? [];
      // Tell the digest about every slot before launching any of the reports.
      for (const {date,topicId} of missing) service.topicDigest?.expect(scope,date,topicId);
      const date = currentDeliveryDate();
      const candidates = cards.filter(group => !group.deletion)
        .flatMap(group => group.dailyReports.filter(report => canRetryTopicDaily(report,date)));
      const rejected = [];
      let accepted = 0;
      // Submit through the existing local queue, reusing task IDs and periods.
      // There is no await during submission, so an overlapping request sees the queued statuses.
      for (const task of candidates) {
        try {
          service.retry(task.id, 'research',{retrySource:'batch'});
          accepted++;
        } catch (error) {
          if (!(error instanceof ServiceError)) service.store.runtimeLog('topic.retry.failed', {taskId:task.id}, 'error');
          rejected.push({id:task.id, title:task.direction, error:error instanceof ServiceError?error.message:'暂时无法提交，请稍后重试'});
        }
      }
      for (const failure of service.topicSchedules?.failures?.(scope) ?? []) {
        if (failure.date !== currentDeliveryDate()) continue;
        if (service.closed || scope !== currentScope()) break;
        try {
          const submitted = await service.topicSchedules.retryFailure(scope,failure.topicId,failure.date);
          if (submitted) accepted++;
        } catch (error) {
          rejected.push({id:failure.topicId+':'+failure.date,title:failure.title+' · '+failure.date,
            error:error instanceof ServiceError ? error.message : '暂时无法提交，请稍后重试'});
        }
      }
      for (const candidate of missing) {
        if (service.closed || scope !== currentScope()) break;
        try {
          if (await service.topicSchedules.retryMissingToday(scope,candidate)) accepted++;
        } catch (error) {
          rejected.push({id:candidate.topicId+':'+candidate.date,title:candidate.title+' · '+candidate.date,
            error:error instanceof ServiceError ? error.message : '暂时无法提交，请稍后重试'});
        }
      }
      const digestRetry = !service.closed && scope === currentScope()
        ? service.topicDigest?.retryBatch(scope) ?? null : null;
      res.status(accepted || digestRetry ? 202 : 200).json({accepted,rejected,digestRetry});
    } catch (error) { next(error); }
  });
  app.get('/api/topics/:id/deletion',async(req,res,next)=>{try{
    res.setHeader('Cache-Control','no-store');
    const plan=await service.topicDeletions.preview(req.params.id,z.string().min(1).parse(req.query.scope));
    res.json({...plan,targets:undefined});
  }catch(e){next(e);}});
  app.delete('/api/topics/:id',async(req,res,next)=>{try{
    const result=await service.topicDeletions.remove(req.params.id,topicDeletionInput.parse(req.body));
    res.status(result.status==='pending'?202:200).json(result);
  }catch(e){next(e);}});
  function checkTopicScheduleScope(req) {
    if(req.query.scope!==undefined && req.query.scope!==service.topicSchedules.scope()) throw new ServiceError(409,'飞书目录或账号已变化，请重新核对专题');
  }
  app.get('/api/topics/:id/schedule',async(req,res,next)=>{try{
    z.string().uuid().parse(req.params.id);
    checkTopicScheduleScope(req);
    const plans=service.topicSchedules;
    res.json(plans.forEditor ? await plans.forEditor(req.params.id) : plans.get(req.params.id));
  }catch(e){next(e);}});
  app.put('/api/topics/:id/schedule',track('topic_plan'),async(req,res,next)=>{try{
    note(res,{phase:'manual',reason:'precheck',hostCalled:false,task:service.topicSchedules.planTask?.(req.params.id)});
    checkTopicScheduleScope(req);
    const plan=await service.topicSchedules.save(req.params.id,req.body,reportLanguage(req),res.locals.operation);
    note(res,{plan:plan.enabled?'enabled':'disabled',enabled:plan.enabled});
    res.json(plan);
  }catch(e){next(e);}});
  app.delete('/api/topics/:id/schedule',track('topic_plan'),async(req,res,next)=>{try{
    note(res,{phase:'manual',reason:'precheck',hostCalled:false,task:service.topicSchedules.planTask?.(req.params.id),enabled:false});
    const plan=await service.topicSchedules.stop(req.params.id,z.string().min(1).parse(req.query.scope),res.locals.operation);
    note(res,{plan:'disabled'});
    res.json(plan);}catch(e){next(e);}});
  app.post('/api/topics/trigger/:id', async (req,res,next) => {
    try {
      const id = z.uuid().parse(req.params.id);
      const body = z.object({
        scope:z.string().min(1),
        scheduledFor:z.iso.datetime().refine(time => Date.parse(time) <= Date.now(),'计划时间尚未到达').optional(),
      }).strict().parse(req.body);
      res.status(202).json(await service.topicSchedules.trigger(id,body));
    } catch (error) { next(error); }
  });
  app.post('/api/topics/:id/notify',async(req,res,next)=>{
    try {
      const task = service.require(req.params.id);
      if (!task.topic || task.status !== 'ready' || (!task.topic.window && task.notification?.status !== 'failed')) {
        throw new ServiceError(409, '当前没有可重试的主题报告通知');
      }
      assertTopicAvailable(service, task.topic, task.feishuRoot, task.feishuApp);
      await service.notifications.send(task.id, { currentUser: Boolean(task.topic.window) });
      res.json(service.require(task.id));
    } catch (error) { next(error); }
  });
  app.get('/api/briefings', async (req,res,next) => { try {
    const kind=z.enum(['daily','weekly']).optional().parse(req.query.kind),kinds=kind?[kind]:['daily','weekly'];
    const root=service.feishuSettings(),account=service.binding?.applicationSnapshot?.(),scope=documentScope(root,account);
    const results=await Promise.all(kinds.map(k=>readPublications(k,{refresh:req.query.refresh==='true',force:req.query.force==='true'})));
    if(documentScope(service.feishuSettings(),service.binding?.applicationSnapshot?.())!==scope)throw new ServiceError(409,'读取期间飞书账号或存储位置已变化，请刷新');
    const remote=results.flatMap(v=>v.items).filter(t=>!documentRemoved(service.store,root,account,t.publication?.url));
    const local=service.store.list().filter(t=>t.briefing&&t.feishuRoot?.locations?.[t.briefing.kind]?.token===root.locations?.[t.briefing.kind]?.token&&(!kind||t.briefing.kind===kind)&&(!t.feishuRoot||documentScope(t.feishuRoot,t.feishuApp)===scope)&&!taskDocumentRemoved(service.store,t)&&!documentRemoved(service.store,root,account,t.publication?.url)).map(t=>cardTask(service.store,t)).map(t=>({id:t.id,direction:t.direction,status:t.status,createdAt:t.createdAt,briefing:t.briefing,stage:t.stage,repairAction:t.repairAction,reportRetry:t.reportRetry,dailySave:dailySaveProgress(service.store,t),publication:t.publication,notification:t.notification}));
    const scheduleEnabled = kind ? service.briefingSchedules?.get?.(kind)?.enabled : undefined;
    res.json({scheduleEnabled,items:mergePublicationCards(local,remote),syncError:results.find(v=>v.syncError)?.syncError,syncedAt:results.map(v=>v.syncedAt).filter(Boolean).sort().at(-1)??null});
  }catch(error){next(libraryReadError(error));} });
  app.post('/api/briefings', async(req,res,next)=>{try {res.status(202).json(await service.createAuthorized(briefingTask(req.body),req.headers['idempotency-key'],{reportLanguage:reportLanguage(req), replayGeneratedFeature:'briefing'}));}catch(e){next(e);}});
  app.post('/api/briefings/:id/notify',async(req,res,next)=>{try{const t=service.require(req.params.id);if(!t.briefing||t.status!=='ready')throw new ServiceError(409,'报告尚未完成');await service.notifications.send(t.id,{currentUser:true});res.json(service.require(t.id));}catch(e){next(e);}});
  app.get('/api/internal-materials', async (req, res, next) => { try {
    const account = service.binding?.applicationSnapshot?.();
    const root = service.feishuSettings();
    const key = publicationCacheKey(root, account, 'internal', internalDirectory());
    const remote = await readPublications('internal', { refresh: req.query.refresh === 'true', force: req.query.force === 'true' });
    if (key !== publicationCacheKey(service.feishuSettings(), service.binding?.applicationSnapshot?.(), 'internal', internalDirectory()))
      throw new ServiceError(409, '读取期间飞书账号或存储位置已变化，请刷新');
    res.json({ items: materialCards(service.store, root, account, remote.items), syncError: remote.syncError, syncedAt: remote.syncedAt });
  } catch(error) { next(libraryReadError(error)); } });
  app.put('/api/internal-materials/settings', (req, res, next) => {
    try {
      const { directoryName } = z.object({ directoryName: internalDirectorySchema }).strict().parse(req.body);
      service.store.saveSetting('internal-directory-name', directoryName);
      res.json({ directoryName: internalDirectory() });
    } catch (error) { next(error); }
  });
  app.post('/api/internal-materials', async (req, res, next) => {
    try {
      const key = req.headers['idempotency-key'];
      if (key) z.string().min(1).max(100).parse(key);
      const input = prepareInternalMaterial({ directoryName: internalDirectory(), ...req.body });
      const task = await service.createAuthorized(input, key, { reportLanguage:reportLanguage(req), customPrompt:Boolean(req.body.prompt) });
      service.store.saveSetting('internal-directory-name', input.internal.directoryName);
      res.status(202).json(task);
    } catch (error) {
      next(error);
    }
  });
  app.post('/api/internal-materials/:id/reconcile',async(req,res,next)=>{try{res.json(await service.internalReconciliation.reconcile(req.params.id));}catch(error){next(error);}});
  app.post('/api/internal-materials/:id/notify', async (req, res, next) => {
    try {
      const task = service.require(req.params.id);
      if (!task.internal || task.status !== 'ready') throw new ServiceError(409, '内部资料解析尚未完成');
      await service.internalNotifications.send(task.id,{currentUser:true});
      res.json(service.require(task.id));
    } catch (error) {
      next(error);
    }
  });
  app.get('/api/briefings/schedule',(req,res,next)=>{try{const kind=req.query.kind?z.enum(['daily','weekly']).parse(req.query.kind):undefined;res.json(service.briefingSchedules?.get(kind)??{available:false});}catch(e){next(e);}});
  app.put('/api/briefings/schedule',track('company_plan'),async(req,res,next)=>{try{res.json(await service.briefingSchedules.save(req.body,reportLanguage(req)));}catch(e){next(e);}});
  app.delete('/api/briefings/schedule',async(req,res,next)=>{try{const kind=z.enum(['daily','weekly']).parse(req.query.kind);res.json(await service.briefingSchedules.stop(kind));}catch(e){next(e);}});
  app.post('/api/briefings/trigger/:kind',async(req,res,next)=>{try{const kind=z.enum(['daily','weekly']).parse(req.params.kind);res.status(202).json(await service.briefingSchedules.trigger(kind));}catch(e){next(e);}});
  app.get('/api/analysis/reports', async (req, res, next) => { try { res.setHeader('Cache-Control', 'no-store'); const root = service.feishuSettings(), app = service.binding?.applicationSnapshot?.(); const library = req.query.refresh === 'true' ? await refreshIndex(service,indexSync,'analysis',root,app,analysisKey,analysisLibrary,checkScope=>refreshAnalysisLibrary(service.store, root, app, analysisRun, { checkScope, command: service.binding?.command })) : analysisLibrary(service.store, root, app); res.json(analysisTaskCards(service.store, library, root, app)); } catch (e) { const safe = libraryReadError(e); service.store.runtimeLog('feishu.index.failed', { code: safe.code, phase: 'cloud_read', refresh:req.query.refresh==='true', httpStatus:safe.status, nativeCode:safe.nativeCode, operation: 'analysis' }, 'error'); next(safe); } });
  app.post('/api/analysis/tasks', async (req, res, next) => { try { const key = req.headers['idempotency-key']; if (key) z.string().min(1).max(100).parse(key); res.status(202).json(await service.createAuthorized(analysisTaskInput(req.body), key, { reportLanguage:reportLanguage(req), replayGeneratedFeature:'analysis' })); } catch (e) { next(e); } });
  app.get('/api/ai-settings', (_req, res) => { if (!service.aiSettings) return res.status(503).json({ error: 'AI 配置尚未启用' }); res.setHeader('Cache-Control', 'no-store'); res.json(service.aiSettings.get()); });
  app.put('/api/ai-settings', (req, res) => { if (!service.aiSettings) return res.status(503).json({ error: 'AI 配置尚未启用' }); try { const input = z.object({ agent: z.enum(['codex', 'dsh']) }).strict().parse(req.body); res.json(service.aiSettings.save(input)); } catch (error) { res.status(400).json({ error: error instanceof z.ZodError ? 'AI 配置字段无效' : error.message }); } });
  app.get('/api/feishu-monitor/logs', (req, res, next) => { try {
    const query = z.object({ limit: z.coerce.number().int().min(1).max(200).optional(), before: z.coerce.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional(), level: z.enum(['info','warn','error']).optional(), traceId:z.string().uuid().optional() }).strict().parse(req.query);
    res.setHeader('Cache-Control', 'no-store'); res.json({ items: service.store.runtimeLogs({ ...query, feishu: true }) });
  } catch (e) { next(e); } });
  app.post('/api/feishu-monitor/check', async (_req, res, next) => { try {
    if (!service.binding?.connectionMonitor) throw new ServiceError(503, '当前连接服务不支持检测，请重新加载插件服务');
    res.setHeader('Cache-Control', 'no-store'); res.json(await service.binding.connectionMonitor.check());
  } catch (e) { next(e); } });
  app.get('/api/feishu-application', async (_req, res, next) => { try { res.setHeader('Cache-Control', 'no-store'); res.json(await service.binding.applicationInfo()); } catch(e) { next(e); } });
  app.put('/api/feishu-application', async (req, res, next) => { try { requireIdleBinding(service,'切换飞书应用'); res.setHeader('Cache-Control', 'no-store'); res.json(await service.binding.configureApplication(req.body)); } catch(e) { next(e); } });
  app.get('/api/feishu-registration', (_req, res) => { res.setHeader('Cache-Control', 'no-store'); res.json(service.binding.registration.snapshot()); });
  app.post('/api/feishu-registration', async (req, res, next) => { try {
    const input = z.object({ refresh: z.boolean().optional(), repairBot: z.boolean().optional(), repairPrivateReports: z.boolean().optional() }).strict().parse(req.body ?? {}); requireIdleBinding(service);
    await bindingCliPreflight();
    // Recheck after the asynchronous probe, since another operation may have
    // begun while it was running. This cannot bypass the existing idle guard.
    requireIdleBinding(service); res.setHeader('Cache-Control', 'no-store'); res.json(service.binding.registration.start(input));
  } catch(e) { next(e); } });
  app.delete('/api/feishu-registration', (_req, res, next) => { try { service.binding.registration.cancel(); res.json({ status: 'idle' }); } catch(e) { next(e); } });
  app.get('/api/feishu-registration/qr/:id', (req, res, next) => { try { res.setHeader('Cache-Control', 'no-store'); res.type('png').send(service.binding.registration.qr(req.params.id)); } catch(e) { next(e); } });
  app.get('/api/feishu-binding/connection', (_req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.json(service.feishuConnection?.() ?? null);
  });
  app.get('/api/feishu-monitor/diagnostics', (_req,res) => {
    res.setHeader('Cache-Control','no-store');
    res.json({ checks:service.binding.recentChecks?.() ?? [] });
  });
  app.get('/api/feishu-binding', async (_req, res, next) => { try { res.setHeader('Cache-Control', 'no-store'); res.json(await service.binding.status(undefined,{operation:'binding_status'})); } catch(e) { next(e); } });
  app.post('/api/feishu-binding', async (req, res, next) => { try { const input = z.object({ rebind: z.boolean().optional() }).strict().parse(req.body ?? {}); if (input.rebind) requireIdleBinding(service); res.setHeader('Cache-Control', 'no-store'); const flow = await service.binding.start({ rebind: input.rebind }); res.json(flow); } catch(e) { next(e); } });
  app.post('/api/feishu-binding/complete', async (req, res, next) => { try { const { flowId } = z.object({ flowId: z.string().uuid() }).strict().parse(req.body); if (service.topicDigest?.active) requireIdleBinding(service); res.json(await service.binding.complete(flowId)); service.binding.onNotificationReady?.(); void service.scheduledRecovery?.tick(); void service.topicSchedules?.recoverMissed(); } catch(e) { next(e); } });
  app.get('/api/feishu-binding/qr/:id', (req, res, next) => { try { res.setHeader('Cache-Control', 'no-store'); res.type('png').send(service.binding.qr(req.params.id)); } catch(e) { next(e); } });
  app.get('/api/feishu-settings', (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.json(service.feishuSettings(undefined, { language:reportLanguage(req) }));
  });
  app.put('/api/feishu-settings',track('root'), (req, res, next) => { try {
    const before=service.feishuSettings(), after=service.setFeishuSettings(req.body, reportLanguage(req));
    note(res,{changed:before.rootName!==after.rootName || before.folderUrl!==after.folderUrl});
    res.json(after);
  } catch (e) { next(e); } });
  app.post('/api/feishu-settings/import',track('root_import'), async (req, res, next) => {
    let settings;
    const before=service.feishuSettings();
    try {
      settings = service.setFeishuSettings(req.body, reportLanguage(req));
      note(res,{changed:before.rootName!==settings.rootName || before.folderUrl!==settings.folderUrl});
    }
    catch (error) { next(error); return; }
    const application = service.binding?.applicationSnapshot?.();
    const targetChanged=()=>libraryKey(service.feishuSettings(),service.binding?.applicationSnapshot?.())!==libraryKey(settings,application);
    res.setHeader('Cache-Control', 'no-store');
    try {
      const summary = await importLibrary(service.store, settings, application, libraryImportRun, { driveAccess: service.binding?.driveAccess?.(application), command: service.binding?.command });
      if(targetChanged())return res.status(409).json({error:'同步期间飞书根目录或应用已改变，旧目录结果已保留，请刷新当前目录'});
      note(res,{read:summary.status!=='failed'});
      if (summary.status!=='failed') service.store.telemetry?.ready?.('root');
      res.json({ settings, import: summary, library: library(service.store, settings, application) });
    } catch (error) {
      if(targetChanged())return res.status(409).json({error:'同步期间飞书根目录或应用已改变，请刷新当前目录'});
      const safe = libraryReadError(error);
      note(res,{read:false,error});
      const current = library(service.store, settings, application);
      res.json({
        settings,
        import: { status: 'failed', code: safe.code, imported: 0, total: current.companies.length, libraryFolderFound: false, indexFound: false, message: `设置已保存，但读取飞书目录失败：${safe.message}` },
        library: current,
      });
    }
  });
  app.get('/api/config', async (req, res, next) => {
    try {
      res.setHeader('Cache-Control', 'no-store');
      const application = service.binding?.applicationSnapshot?.();
      const initialRoot = service.feishuSettings(application);
      const initialScope = documentScope(initialRoot, application);
      let feishuRootError, feishuRootErrorCode;
      if (req.query.resolveRootFor !== undefined) {
        if (req.query.resolveRootFor !== initialScope) throw new ServiceError(409, '飞书账号或根目录已变化，请重新检查绑定');
        if (service.cloudOnly && service.directories?.findDefaultRoot && !initialRoot.folderToken) {
          const currentScope = () => documentScope(service.feishuSettings(), service.binding?.applicationSnapshot?.());
          try {
            await rootSync.run(initialScope, { force: true }, () => null, async () => {
              const bound=await service.binding.requireBound(application, { allowDeferred: false });
              if (currentScope() !== initialScope) throw new ServiceError(409, '飞书账号或根目录已变化，请重新检查绑定');
              await service.discoverFeishuRoot(application,bound);
            });
          } catch (error) {
            if (currentScope() !== initialScope) throw error;
            const safe=libraryReadError(error);
            feishuRootError = safe.message;
            feishuRootErrorCode = safe.code;
          }
        }
      }
      const account = service.binding?.applicationSnapshot?.();
      if (req.query.resolveRootFor !== undefined && documentScope(initialRoot, account) !== initialScope) {
        throw new ServiceError(409, '飞书账号已变化，请重新检查绑定');
      }
      // A translated suggestion is not a change of storage scope. Preserve the
      // provisional scope (and open forms) until a directory is chosen or used.
      const root = service.feishuSettings(account, { preview:true });
      const feishuRoot = root.suggested ? { ...root, rootName:defaultFeishuRootName(reportLanguage(req)) } : root;
      if (root.folderToken && !feishuRootError) service.store?.telemetry?.ready?.('root');
      res.json({
        mode: service.mode, documentScope: documentScope(root, account),
        nativeWorkspace: service.nativeSessions?.workspaceState?.() ?? null,
        cloudOnly: Boolean(service.cloudOnly), topicSelectionScope: JSON.stringify([account, root.folderUrl ?? root.rootName]),
        topicScope: topicScope(root, account), analysisAvailable: Boolean(service.cloudOnly),
        terminalAvailable: Boolean(service.terminals), nativeSessionAvailable: Boolean(service.nativeSessions),
        transport: service.researcher.transport ?? 'json', terminalPermissions: service.terminals?.permissions ?? null,
        publicationTarget: service.publisher.kind ?? 'demo', publicationOwner: 'agent', singleUser: true,
        feishuTarget: feishuRoot.folderUrl ? '飞书云盘 / 指定文件夹' : `飞书云盘 / ${feishuRoot.rootName}`,
        feishuRoot, feishuRootError, feishuRootErrorCode, internalDirectoryName: internalDirectory(),
        storagePaths: service.directories?.knownPaths?.(root, account),
        publicationScope: libraryKey(root, account) + ':' + (root.folderToken ?? ''),
      });
    } catch (error) { next(error); }
  });
  app.get('/api/tasks/:id/agent-qr', (req, res, next) => { try {
    const t = service.require(req.params.id);
    if (t.publication.status !== 'awaiting_authorization' || !t.terminalId || !service.terminals) throw new ServiceError(404, '当前没有待扫描的授权二维码');
    const meta = service.terminals.get(t.terminalId);
    const path = realpathSync(meta.qrPath);
    if (dirname(path) !== realpathSync(meta.cwd) || statSync(path).size > 1024 * 1024) throw new Error('Invalid QR file');
    if (!readFileSync(path).subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10]))) throw new Error('Invalid PNG');
    res.setHeader('Cache-Control', 'no-store'); res.type('png').sendFile(path);
  } catch(e) { next(e instanceof ServiceError ? e : new ServiceError(404, 'Agent 尚未生成可显示的二维码，请在终端查看授权指引')); } });
  app.get('/api/health', (_req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.json({ ok: true, ...health, ready: true, state: 'ready', startupDiagnosticId:service.startupDiagnosticId });
  });
  app.get('/api/tasks', (req, res, next) => { try {
    const limit = z.coerce.number().int().min(1).max(100).default(30).parse(req.query.limit);
    let tasks = service.store.list().map(task => cardTask(service.store, task));
    // History is paginated, ongoing work is not. Reuse this local read.
    const root = service.feishuSettings(), app = service.binding?.applicationSnapshot?.();
    const activeCompanies = req.query.cursor ? undefined : activeCompanyCards(tasks, root, app);
    const retryableCompanies = req.query.cursor ? undefined : retryableCompanyCards(tasks, root, app, service.store);
    if (req.query.cursor) { const index = tasks.findIndex(t => t.id === req.query.cursor); if (index < 0) throw new ServiceError(400, '分页游标无效'); tasks = tasks.slice(index + 1); }
    const page = tasks.slice(0, limit);
    // A continuation may finish between polls or belong to an older page.
    const cardRevision = req.query.cursor ? undefined : createHash('sha256').update(JSON.stringify(
      tasks.filter(t => t.analysis || t.industry).map(t => [t.id,t.status,t.stage,t.updatedAt])
    )).digest('hex');
    res.json({ activeCompanies, retryableCompanies, cardRevision, items: page.map(({ id, direction, sources, status, stage, createdAt, updatedAt, publication, report, repairAction, reportRetry, mode, ai, briefing, internal, topic, analysis }) => ({ id, ai, repairAction, reportRetry, briefing, internal, topic, analysis: analysis ? true : undefined, direction, sources, status, stage, createdAt, updatedAt, publication, mode, summary: service.cloudOnly ? null : report?.summary ?? null })), nextCursor: tasks.length > limit ? page.at(-1).id : null });
  } catch(e) { next(e); } });
  app.post('/api/tasks', async (req, res, next) => { try { const key = req.headers['idempotency-key']; if (key) z.string().min(1).max(100).parse(key); res.status(202).json(await service.createAuthorized(req.body, key, { reportLanguage:reportLanguage(req) })); } catch(e) { next(e); } });
  app.get('/api/tasks/:id', (req, res, next) => { try { const t = cardTask(service.store, service.require(req.params.id)); res.json(service.cloudOnly ? { task: { ...t, autoDaily:t.topic && !t.topic.window ? service.topicSchedules?.autoDailyResult?.(t) : undefined, report: null, reports: [], draft: '', localPublication: undefined }, events: [] } : { task: t, events: service.store.events(req.params.id) }); } catch(e) { next(e); } });
  app.post('/api/tasks/:id/write-lock',async(req,res,next)=>{try{const {requestId}=z.object({requestId:z.string().uuid()}).strict().parse(req.body);if(service.queuedSaves)throw new ServiceError(409,'保存协议已更新，请从工作台重试本任务');res.json(await service.cloudWrites.acquire(req.params.id,requestId));}catch(e){next(e);}});
  app.post('/api/tasks/:id/storage-target', async (req,res,next) => {
    try {
      const input = z.object({requestId:z.string().uuid(), terminalId:z.string().uuid(),
        action:z.enum(['create','folder','update']), target:z.string().max(2048), name:z.string().max(500).optional()}).strict().parse(req.body);
      res.json(await checkStorageWrite(service, req.params.id, input));
    } catch (error) { next(error); }
  });
  app.post('/api/tasks/:id/write-operation',(req,res,next)=>{try{const input=z.object({requestId:z.string().uuid(),terminalId:z.string().uuid(),action:z.enum(['begin','finish']),operationId:z.string().uuid().optional(),leaseId:z.string().uuid().optional()}).strict().parse(req.body);res.json(service.cloudWrites.operation(req.params.id,input));}catch(e){next(e);}});
  app.post('/api/tasks/:id/retry', async (req, res, next) => { try { const stage = z.enum(['research', 'publish']).parse(req.body.stage); if (service.cloudOnly) await service.binding.requireBound(); res.status(202).json(service.retry(req.params.id, stage,{verifyModel:req.body.verifyModel===true})); } catch(e) { next(e); } });
  app.post('/api/tasks/:id/publish', (req, res, next) => { try { res.status(202).json(service.publishToFeishu(req.params.id)); } catch(e) { next(e); } });
  app.post('/api/tasks/:id/cancel', (req, res, next) => { try { res.json(service.cancel(req.params.id)); } catch(e) { next(e); } });
  app.get('/api/tasks/:id/session', (req, res, next) => { try { const task = service.require(req.params.id); if (!task.nativeSession || !task.nativeSessionId) throw new ServiceError(409, '任务尚未绑定宿主原生会话'); res.json({ taskId: task.id, sessionId: task.nativeSessionId }); } catch(e) { next(e); } });
  app.post('/api/tasks/:id/terminal', (req, res, next) => { try {
    const t = service.require(req.params.id); if (t.nativeSession) throw new ServiceError(409, '请打开宿主 DSH 原生会话'); if (!service.terminals) throw new ServiceError(503, '当前服务未启用原生终端');
    const existing = t.terminalId ? service.terminals.get(t.terminalId) : null;
    if (existing && ['created', 'running'].includes(existing.status)) return res.json({ task: t, terminal: existing });
    if (service.active.has(t.id) || t.status === 'queued') throw new ServiceError(409, '调研正在执行，请先停止当前任务再打开原生终端');
    const sessionId = existing?.sessionId ?? t.runs.at(-1)?.sessionId;
    const validId = existing?.agent === 'dsh' || t.ai?.agent === 'dsh' ? /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,159}$/ : /^[a-f0-9-]{36}$/;
    const resumeId = validId.test(sessionId ?? '') ? sessionId : undefined;
    const meta = service.terminals.create(t, { resumeId, resumeLast: Boolean(existing) });
    t.terminalId = meta.id; t.terminalMode = true; service.save(t); res.json({ task: t, terminal: meta });
  } catch(e) { next(e); } });
  app.post('/api/tasks/:id/terminal/stop', (req, res, next) => { try {
    const t = service.require(req.params.id); if (!t.terminalId || !service.terminals) throw new ServiceError(404, '任务没有终端');
    if (service.active.has(t.id)) service.cancel(t.id); if (t.nativeSession) service.nativeSessions?.cancel(t.terminalId); else service.terminals.stop(t.terminalId); res.json({ ok: true });
  } catch(e) { next(e); } });
  app.get('/api/tasks/:id/events', (req, res, next) => { try {
    service.require(req.params.id);
    const after = z.coerce.number().int().min(0).default(0).parse(req.headers['last-event-id'] ?? req.query.after);
    res.setHeader('Content-Type', 'text/event-stream'); res.setHeader('Cache-Control', 'no-cache'); res.setHeader('Connection', 'keep-alive'); res.setHeader('X-Accel-Buffering', 'no'); res.flushHeaders();
    const write = event => { if (service.cloudOnly && !['state', 'session-state'].includes(event.type)) return; return res.write(`id: ${event.seq}\nevent: update\ndata: ${JSON.stringify(event)}\n\n`); };
    service.store.events(req.params.id, after).forEach(write);
    service.bus.on(req.params.id, write);
    const timer = setInterval(() => res.write(': heartbeat\n\n'), 15000);
    req.on('close', () => { clearInterval(timer); service.bus.off(req.params.id, write); });
  } catch(e) { next(e); } });
  app.get(['/api/demo/documents/:id', '/api/local/documents/:id'], (req, res) => {
    if (service.cloudOnly) return res.status(410).json({ error: '报告仅通过飞书云文档查看' });
    const doc = service.store.document(req.params.id); if (!doc) return res.status(404).json({ error: '演示文档不存在' });
    const escape = s => s.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');
    const label = req.path.startsWith('/api/local/') ? '本地调研报告 · 未发布到飞书' : '本地演示文档 · 此页面不是飞书文档';
    res.type('html').send(`<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>${escape(doc.title)}</title><style>body{max-width:800px;margin:60px auto;padding:24px;font:16px/1.8 system-ui;white-space:pre-wrap}aside{color:#87651e;background:#fff7da;padding:16px}</style><aside>${label}</aside><h1>${escape(doc.title)}</h1>${escape(doc.markdown)}<h2>数据来源</h2>${escape(doc.sources.map(s => `${s.id} ${s.title}\n${s.url}\n${s.excerpt}`).join('\n\n'))}</html>`);
  });
  app.use('/api', (_req, res) => res.status(404).json({ error: '接口不存在' }));
  if (existsSync(dist)) { app.use(express.static(dist)); app.get('*', (_req, res) => res.sendFile(resolve(dist, 'index.html'))); }
  app.use((err, _req, res, _next) => {
    note(res,{error:err});
    const status = err instanceof z.ZodError ? 400 : err.status ?? 500;
    if (status===409) res.locals.conflictReason=err.code==='FEISHU_TASKS_BUSY' ? 'tasks_busy' : err.conflictReason ?? 'unknown';
    if (res.locals.feishuTrace) res.locals.feishuError=err;
    else if (status>=500 && err.code!=='MODEL_NETWORK_PAUSED') service.store?.telemetry?.failure("runtime.request",{httpStatus:status},err);
    res.status(status).json({
      ...((typeof err.code==='string'&&/^(?:LIBRARY_|LARK_|FEISHU_|MODEL_AUTH_PAUSED$|MODEL_RATE_PAUSED$|MODEL_NETWORK_PAUSED$|MODEL_CHECK_REQUIRED$)/.test(err.code)) ? { code: err.code } : {}),
      ...(_req.route?.path==='/api/feishu-binding' && err.code==='PERMISSION_DENIED' ? {code:'FEISHU_APP_ACCESS_DENIED'} : {}),
      ...(err.policySource==='bot' ? {policySource:'bot'} : {}),
      ...(err.recovery ? { recovery: err.recovery } : {}),
      ...(err.code==='FEISHU_TASKS_BUSY' ? {blockers:err.blockers} : {}),
      error: err instanceof z.ZodError ? err.issues.map(i => i.message).join('；') : status === 500 ? '服务内部异常，请稍后重试' : err.message,
    });
  });
  return app;
}
