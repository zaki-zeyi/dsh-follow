import { expect, test } from '@playwright/test';

test('lists DSH models by provider, switches workbench choice, and remembers it on reload', async ({ page }) => {
  await page.goto('/?view=library');
  const picker = page.getByRole('button', { name: '选择模型', exact: true });
  await picker.click();
  const dialog = page.getByRole('dialog', { name: '选择模型', exact: true });
  const model = dialog.getByRole('combobox', { name: '模型', exact: true });
  await expect(model.locator('optgroup[label="DeepSeek"] option')).toHaveText(['DeepSeek Flash', 'DeepSeek Pro']);
  await model.selectOption({ label: 'DeepSeek Pro' });
  await dialog.getByRole('button', { name: '应用模型', exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await expect(picker).toHaveText('DeepSeek Pro');
  await page.reload();
  await expect(picker).toHaveText('DeepSeek Pro');
  await picker.click();
  await expect(model).toHaveValue('["deepseek-official","deepseek-pro"]');
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
});

test('catalog failure is scoped to the picker and can be retried', async ({ page }) => {
  await page.route('**/api/workbench-model?catalog=true', route => route.fulfill({ status: 503, json: { error: '暂时无法读取 DSH 模型列表，请重试' } }), { times: 1 });
  await page.goto('/?view=library');
  const picker = page.getByRole('button', { name: '选择模型', exact: true });
  await picker.click();
  const dialog = page.getByRole('dialog', { name: '选择模型', exact: true });
  await expect(dialog.getByRole('alert')).toHaveText('暂时无法读取 DSH 模型列表，请重试');
  await dialog.getByRole('button', { name: '重新加载', exact: true }).click();
  await expect(dialog.getByRole('combobox', { name: '模型', exact: true })).toBeEnabled();
  await dialog.getByRole('button', { name: '取消', exact: true }).click();
  await expect(picker).toBeFocused();
});
