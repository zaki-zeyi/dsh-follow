import { test, expect } from '@playwright/test';
import { reportRequirements } from '../fixtures/prd-9159-prompts.mjs';

test('PRD4549 保留原目录并用于新任务，解析弹窗不恢复多余目录字段',async({page,request})=>{
 try {
  await request.put('/api/internal-materials/settings',{data:{directoryName:'访谈资料'}});
  await page.goto('/');await page.getByRole('button',{name:'其他资料',exact:true}).click();
  await expect(page.getByRole('button',{name:'设置目录'})).toHaveCount(0);
  await expect(page.getByRole('button',{name:'修改存储位置'})).toBeVisible();
  await expect(page.getByText('飞书云盘 / 信息追踪平台 / 访谈资料',{exact:true})).toBeVisible();
  await page.getByRole('button',{name:'导入和解析其他资料',exact:true}).click();
  const dialog=page.getByRole('dialog');
  await expect(dialog.getByLabel('任务 Prompt',{exact:false})).toHaveValue(/【访谈资料】/);
  await expect(dialog.getByLabel('其他资料目录名称')).toHaveCount(0);
  await page.screenshot({path:'artifacts/prd-4549-internal-directory.png',fullPage:true});
  await page.getByRole('button',{name:'关闭其他资料解析'}).click();
  await page.reload();await page.getByRole('button',{name:'其他资料',exact:true}).click();
  await expect(page.getByText('飞书云盘 / 信息追踪平台 / 访谈资料',{exact:true})).toBeVisible();
 }finally{await request.put('/api/internal-materials/settings',{data:{directoryName:'其他资料'}});}
});

test('其他资料保留旧目录的历史卡片、目录名称和链接',async({page})=>{
 const url='https://example.feishu.cn/docx/LegacyTranscript';const writes=[];
 page.on('request',request=>{if(request.url().includes('/api/internal-materials')&&request.method()!=='GET')writes.push(request.url());});
 await page.route(/\/api\/internal-materials(?:\?.*)?$/,route=>route.fulfill({json:{items:[{
  id:'legacy-fixture',remoteOnly:true,direction:'历史访谈资料',status:'ready',
  internal:{sourceType:'url',source:url,sourceLabel:'历史访谈资料',directoryName:'内部资料'},publication:{url},
 }],syncedAt:new Date().toISOString()}}));
 await page.goto('/?view=internal');
 await expect(page.getByRole('link',{name:'逐字稿'})).toHaveAttribute('href',url);
 await expect(page.getByText('目录：内部资料',{exact:true})).toBeVisible();
 await expect(page.getByRole('button',{name:'设置目录'})).toHaveCount(0);
 await expect(page.getByRole('button',{name:/改名|搬迁/})).toHaveCount(0);
 await page.getByRole('button',{name:'刷新',exact:true}).click();
 await expect(page.getByRole('link',{name:'逐字稿'})).toHaveAttribute('href',url);
 expect(writes).toEqual([]);
});

test('PRD4549 云端历史报告提供文档链接，无本机记录时不伪造会话',async({page})=>{
 let refresh=false;
 await page.route('**/api/briefings?*',route=>{
  if(new URL(route.request().url()).searchParams.get('refresh')==='true')refresh=true;
  return route.fulfill({json:{items:[{id:'cloud-fixture',remoteOnly:true,direction:'日报 · 飞书历史报告',status:'ready',briefing:{kind:'daily',window:{display:'飞书历史报告 · 统计区间见文档'}},publication:{status:'published',url:'https://example.feishu.cn/docx/RemoteDaily'}}]}});
 });
 await page.goto('/?view=daily');
 await expect(page.getByRole('link',{name:'打开飞书日报'})).toHaveAttribute('href','https://example.feishu.cn/docx/RemoteDaily');
 await expect(page.getByRole('button',{name:'AI 会话详情'})).toBeDisabled();expect(refresh).toBe(true);
 await page.getByRole('button',{name:'返回全量信息',exact:true}).click();
  await page.getByRole('button',{name:'设置每日追踪',exact:true}).click();
 await expect(page.getByRole('dialog').getByLabel('任务 Prompt',{exact:false})).toHaveValue(new RegExp(`\n${reportRequirements}\n`));
});

test('PRD4549 云端读取失败保留卡片并显示同步错误',async({page})=>{
 await page.route('**/api/briefings?*',route=>route.fulfill({json:{items:[{id:'cloud-cache',remoteOnly:true,direction:'缓存周报',status:'ready',briefing:{kind:'weekly',window:{display:'缓存数据'}},publication:{status:'published',url:'https://example.feishu.cn/docx/Cached'}}],syncError:'飞书连接暂时不可用，缓存已保留'}}));
 await page.goto('/?view=weekly');
 await expect(page.getByRole('heading',{name:'缓存周报'})).toBeVisible();
 await expect(page.locator('.industry-content').getByRole('alert').filter({hasText:'缓存已保留'})).toBeVisible();
});
