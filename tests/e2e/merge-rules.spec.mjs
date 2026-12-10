import { test, expect } from '@playwright/test';
import { libraryMergeBlock, reportRequirements } from '../fixtures/prd-9159-prompts.mjs';

test('日报周报和其他资料弹窗展示 PRD 原文，可代入研究要求',async({page})=>{
  // Start from untouched schedules, independent of presets saved in other specs.
  await page.route('**/api/briefings/schedule?kind=*', async route => {
    if (route.request().method() !== 'GET') return route.continue();
    const response = await route.fetch();
    const plan = await response.json();
    await route.fulfill({response,json:{...plan,enabled:false,research:null}});
  });
  await page.goto('/?view=library');
  for (const action of ['设置每日追踪', '设置每周追踪']) {
    await page.getByRole('button',{name:action,exact:true}).click();
    const dialog=page.getByRole('dialog'),prompt=dialog.getByLabel('任务 Prompt',{exact:false});
    await expect(prompt).toHaveValue(new RegExp(`\n${reportRequirements}\n${libraryMergeBlock}\n【消息提醒】`));
    await expect(prompt).not.toHaveValue(/条目级变更计划/);
    await expect(prompt).toHaveValue(/禁止把本次调研摘要整体追加到公司文档/);
    await dialog.getByRole('textbox',{name:'其他要求',exact:true}).fill('特别保留融资历史与人工备注');
    await expect(prompt).toHaveValue(/特别保留融资历史与人工备注/);
    await expect(prompt).toHaveValue(/必须先完整读取目标公司文档/);
    await page.keyboard.press('Escape');await expect(dialog).toHaveCount(0);
  }
  await page.getByRole('button',{name:'其他资料',exact:true}).click();
  await page.getByRole('button',{name:'导入和解析其他资料',exact:true}).click();
  const dialog=page.getByRole('dialog');
  await dialog.getByLabel('网络链接').check();await dialog.getByLabel('网络资料链接').fill('https://example.com/interview.mp4');
  await dialog.getByRole('textbox',{name:'其他要求',exact:true}).fill('保留所有来源和冲突双方');
  await expect(dialog.getByLabel('任务 Prompt',{exact:false})).toHaveValue(/保留所有来源和冲突双方/);
  await expect(dialog.getByLabel('任务 Prompt',{exact:false})).toHaveValue(new RegExp(`对应的公司资料中。\n${libraryMergeBlock}\n【逐字稿规则】`));
  await expect(dialog.getByLabel('任务 Prompt',{exact:false})).not.toHaveValue(/修改完成后重新读取受影响的章节/);
  await page.keyboard.press('Escape');
});
