import { documentRemoved } from './document-deletion-state.mjs';
import { driveToken, driveType, matchingFolders, matchingDefaultFolders } from './folder-identity.mjs';
import { listDriveFolder } from './industry.mjs';
import { documentToken } from './queued-save-documents.mjs';
import { ServiceError } from './service-error.mjs';
import { topicScheduleDate, topicDailyDocumentKey, topicDeletionState, topicFolderKey, topicFolderRecord, topicTotalDocument } from './topics.mjs';
import { readTopicMinuteTitle, topicMinuteWindow } from './topic-window.mjs';

function conflict(reason, message) {
  throw Object.assign(new ServiceError(409, message), {dispatchReason:reason});
}

function oneFolder(files, name, match = matchingFolders) {
  const matches = match(files, name);
  if (matches.length > 1) conflict('duplicate_folder', '存在多个同名目录，请先确认专题的存储位置');
  return matches.length ? driveToken(matches[0]) : undefined;
}

// The delivery day is not the date printed in a daily's title. Compare the
// actual Beijing coverage interval, including pre-minute-format daily titles.
function samePeriod(file, window) {
  const name = (file.name ?? '').trim();
  const precise = readTopicMinuteTitle(name);
  if (precise) {
    if (precise.reportDate !== window.reportDate) return false;
    if (precise.start !== window.start || precise.end !== window.end)
      conflict('period_conflict', '当天已有其他统计时段的日报，请核对后再试');
    return true;
  }
  const range = /(\d{4}-\d{2}-\d{2})(?: 至 (\d{4}-\d{2}-\d{2}))?$/.exec(name);
  if (!range) return false;
  const start = Date.parse(range[1] + 'T00:00:00+08:00');
  const end = Date.parse((range[2] ?? range[1]) + 'T00:00:00+08:00') + 86400000;
  return start === Date.parse(window.start) && end === Date.parse(window.end);
}

// Read only the selected topic and its daily subfolder. Never guess a new
// identity from the title of a different folder or write into an old folder.
export async function inspectDaily(service, plan, input, state, publicationRun, scheduledFor) {
  const { root, app } = state, { store } = service;
  if (!service.cloudOnly || !root.folderToken || (!service.directories?.list && !publicationRun)) return;
  const bound = await service.binding.requireBound(app, { allowDeferred:false, background:true });
  if (!bound.openId || bound.verifyDeferred || (app?.ownerOpenId && app.ownerOpenId !== bound.openId) ||
      (app?.appId && app.appId !== bound.appId)) throw new ServiceError(428, '请恢复当前专题的飞书授权');
  const list = async token => {
    if (!publicationRun) return service.directories.list(app,token);
    const result = await listDriveFolder(publicationRun, app, token, {command:service.binding.command});
    if (result.truncated) conflict('truncated', '飞书目录未读取完整，请稍后重试');
    return result.files;
  };
  const task = { ...input, feishuRoot:root, feishuApp:app };
  const previous = topicFolderRecord(store,task);
  const explicit = root.locations?.[plan.topicId]?.token;
  let parent = root.locations?.topics?.token ?? previous.topicsFolderToken;
  let folderToken = state.folderToken ?? previous.folderToken;
  const known = store.setting(topicDailyDocumentKey(task))?.url;
  const total = topicTotalDocument(store,task).url;
  const document = documentToken(total) ?? plan.topicReference?.document;
  if (!explicit && !folderToken) {
    parent ??= oneFolder(await list(root.folderToken), previous.rootName, matchingDefaultFolders);
    if (parent) folderToken = oneFolder(await list(parent), previous.name);
  }
  if (!folderToken) {
    if (known || document) conflict('missing_folder', '找不到原专题目录，请先核对存储位置');
    return;
  }
  const content = await list(folderToken);
  const dailyFolderToken = oneFolder(content,'日报',matchingDefaultFolders);
  if (!explicit && !state.folderToken && !previous.folderToken) {
    if (document && !content.some(file => documentToken(file.url) === document))
      conflict('folder_mismatch', '同名目录与原专题文档不匹配，请核对存储位置');
  }
  if (topicDeletionState(store,root,app,plan.topicId,folderToken)) conflict('deleted', '专题已删除或正在删除');
  const files = dailyFolderToken ? await list(dailyFolderToken) : [];
  // Only reuse the exact previous period from an edit on this delivery day.
  // A different window or multiple matching documents still require review.
  const delivery=new Date(scheduledFor);
  const priorPeriod=plan.periodEdit && topicScheduleDate(delivery)===plan.periodEdit.day
    ? topicMinuteWindow(delivery,plan.periodEdit.range) : undefined;
  let previousWindow;
  const matches = files.filter(f => {
    if (!['doc','docx'].includes(driveType(f))) return false;
    const precise=readTopicMinuteTitle((f.name ?? '').trim());
    if (priorPeriod && precise?.reportDate===priorPeriod.reportDate &&
        precise.start===priorPeriod.start && precise.end===priorPeriod.end) {
      previousWindow=priorPeriod;
      return true;
    }
    return samePeriod(f,input.topic.window);
  });
  if (matches.length > 1) conflict('duplicate_report', '当前目录存在多份同一期日报，请先核对');
  const target = { ...previous, rootFolderToken:root.folderToken, topicsFolderToken:parent ?? root.folderToken,
    folderToken, dailyFolderToken };
  if (!matches.length) {
    if (known || previous.dailyFolderToken && !dailyFolderToken)
      conflict('unverified', '原日报或日报目录暂时无法确认，已暂停重复创建');
    return { target };
  }
  const url = matches[0].url;
  if (previousWindow && known && documentToken(known)!==documentToken(url))
    conflict('period_conflict','已有日报与原文档不一致，请核对后再试');
  if (!documentToken(url) || documentToken(url) === document || documentRemoved(store,root,app,url) ||
      topicDeletionState(store,root,app,plan.topicId,folderToken,url))
    conflict('invalid_link', '已有日报的链接或删除状态无法确认');
  const {content:body} = await service.topicDigest.documents.read(app,url,'markdown');
  if (documentRemoved(store,root,app,url) || topicDeletionState(store,root,app,plan.topicId,folderToken,url))
    conflict('deletion_changed', '日报删除状态已变化，请刷新后重试');
  if (!body?.trim()) conflict('empty_document', '已有日报正文为空，暂不能纳入汇总');
  return { target, previousWindow, receipt: { url, direction:previousWindow ? matches[0].name : input.direction, question:input.topic.question, window:previousWindow ?? input.topic.window, folderToken,
    dailyFolderToken, openId:bound.openId, appId:bound.appId } };
}

export function rememberDaily(store, state, input, checked, scheduledFor) {
  const { target, receipt } = checked;
  const task = { ...input, feishuRoot:state.root, feishuApp:state.app };
  store.saveSetting(topicFolderKey(task), target);
  if (!receipt) return;
  store.saveSetting(topicDailyDocumentKey({...task,topic:{...task.topic,window:receipt.window}}),{url:receipt.url});
  store.saveSetting(state.receiptKey,{...receipt,scheduledFor:new Date(scheduledFor).toISOString()});
}
