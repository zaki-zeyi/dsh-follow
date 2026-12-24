export const PRODUCT_NAME = '资讯追踪平台';
export const RESEARCH_TIMEOUT_MINUTES = 60;
export const RESEARCH_TIMEOUT_MS = RESEARCH_TIMEOUT_MINUTES * 60_000;
// Display branding must not change the root resolved for installed workbenches.
export const DEFAULT_FEISHU_ROOT_NAME = '信息追踪平台';
export const LEGACY_FEISHU_ROOT_NAME = '行研工作台';
export const ENGLISH_FEISHU_ROOT_NAME = 'News Tracker';
export const defaultFeishuRootName = language => language === 'en' ? ENGLISH_FEISHU_ROOT_NAME : DEFAULT_FEISHU_ROOT_NAME;
