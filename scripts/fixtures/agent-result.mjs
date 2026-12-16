import assert from 'node:assert/strict';
import { resolve, sep } from 'node:path';
import { writeFileSync } from 'node:fs';

export function parseHandoff(prompt) {
  const parts = prompt.split('【工作台背景】').at(-1).trim().split(/\n\n/);
  const context = JSON.parse(parts[0]), deliveryPath = JSON.parse(parts[2]);
  const { requestId } = JSON.parse(parts[4]);
  assert.ok(deliveryPath.endsWith('delivery-'+requestId+'.json'));
  return { context, deliveryPath, requestId };
}

export function hostHandoff(messages, dir) {
  for (const {role,content} of [...messages].reverse()) {
    if (role !== 'user') continue;
    for (const item of Array.isArray(content) ? content : [content]) {
      const prompt = typeof item === 'string' ? item : item.text;
      if (!prompt?.includes('【工作台背景】')) continue;
      const result = parseHandoff(prompt);
      assert.ok(resolve(result.deliveryPath).startsWith(dir+sep));
      assert.doesNotMatch(prompt,/请读取 .*prompt-.*\.txt|queued-save-client|只提交 facts/);
      return {...result,prompt};
    }
  }
}

// A deterministic Agent writes the fake cloud and then notifies the real workbench.
export function deliverCompany({context,requestId,deliveryPath}, cloud, folderToken, libraryFolderToken) {
  const doc = (id,title,parent,content) => {
    writeFileSync(resolve(cloud,id+'.json'),JSON.stringify({document_id:id,title,parent,content,revision_id:1}));
    return 'https://example.feishu.cn/docx/'+id;
  };
  const name = '后摩智能';
  const url = doc('handoffCompany',name,libraryFolderToken,'后摩智能完成芯片流片。');
  const companies = [{name, url, dimensions:['技术路线'], updatedAt:new Date().toISOString(),added:1,conflicts:0}];
  const manifestUrl = doc('handoffManifest','公司索引',libraryFolderToken,JSON.stringify({companies}));
  const receipt = {requestId,status:'published',folderToken,libraryFolderToken,url,companies,manifestUrl};
  if (context.报告) {
    receipt.reportFolderToken = 'nativeDailyFolder';
    receipt.url = doc(requestId,context.任务,receipt.reportFolderToken,'本机原生宿主日报验收正文。');
  }
  writeFileSync(deliveryPath,'\uFEFF'+JSON.stringify(receipt));
}
