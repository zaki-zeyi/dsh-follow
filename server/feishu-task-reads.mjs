import { ServiceError } from './service-error.mjs';
import { documentToken } from './queued-save-documents.mjs';

const limit = 360_000;

// Data admitted by the Workbench, not arbitrary URLs discovered in a prompt.
export function taskFeishuSources(task) {
  const companyDocs = task.analysis
    ? task.analysisSources?.companies?.filter(entry => task.analysis.companies.includes(entry.name))
    : task.industryLibrary?.companies?.filter(entry => (task.industry ?? task.briefing ?? task.internal?.research)?.companies?.includes(entry.name));
  return new Set([...(companyDocs ?? []).map(entry => entry.url), ...(task.topicDigest?.sources ?? []).map(entry => entry.url),
    task.internal?.sourceType === 'url' ? task.internal.source : undefined,
    ...(task.topic ? [task.publication?.topicTotalUrl] : []),
  ].filter(url => documentToken(url)));
}

export async function readTaskFeishuDocument(service, id, { requestId, terminalId, url }) {
  const storage = service.openApiStorage;
  if (!storage || service.binding?.transport !== 'openapi') throw new ServiceError(404, '当前会话未启用此读取入口');
  const validate = () => {
    const task = service.require(id), terminal = service.store.terminal(terminalId), active = service.active.get(id);
    if (!task.cloudOnly || !task.nativeSession || task.status !== 'running' || task.terminalId !== terminalId ||
        !terminal?.feishuReadPath || terminal.agent !== 'dsh-native' || terminal.taskId !== id || terminal.activity !== 'working' ||
        terminal.deliveryRequestId !== requestId || !active || active.controller.signal.aborted || !taskFeishuSources(task).has(url)) {
      throw new ServiceError(403, '此轮调研无权读取该飞书资料');
    }
    if (!task.feishuApp?.appId || !task.feishuApp?.ownerOpenId) throw new ServiceError(428, '无法确认原飞书应用和账号');
    service.assertOpenApiTaskActor(task);
    return { app: { ...task.feishuApp }, active, sequence: terminal.turnSequence };
  };
  const original = validate();
  const { content } = await storage.read(original.app, url, 'markdown');
  const latest = validate();
  if (original.active !== latest.active || original.sequence !== latest.sequence ||
      ['mode', 'appId', 'ownerOpenId', 'profile'].some(field => original.app[field] !== latest.app[field])) {
    throw new ServiceError(409, '读取期间飞书身份已变化');
  }
  if (typeof content !== 'string' || Buffer.byteLength(content) > limit) throw new ServiceError(413, '飞书资料超出本轮可读取的大小');
  return { content };
}
