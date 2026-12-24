import { defaultFolderName } from '../server/default-folders.mjs';
import english from './en.json' with { type: 'json' };
import { hostOrigin } from './host-origin.mjs';
import { defaultFeishuRootName } from '../server/product.mjs';

let active = 'zh';
export const isEnglish = () => active === 'en';
// Only uncommitted suggestions follow a live DSH locale change.
export const feishuRootName = root => root?.rootName && !root.suggested ? root.rootName : defaultFeishuRootName(active);
export function storagePath(config, key, name) {
  const known = config?.storagePaths;
  if (known?.[key]) return known[key];
  const child = defaultFolderName(name, active);
  return key === 'topics' ? child : (known?.company ?? defaultFolderName('公司追踪', active)) + ' / ' + child;
}
export const dateLocale = () => isEnglish() ? 'en-US' : 'zh-CN';

// Only application strings are keys. Interpolate user data after choosing the language.
export function tr(text, ...values) {
  const template = typeof text !== 'string';
  const source = template ? text.join('{}') : text;
  const key = source.trim().replace(/\s+/g, ' ');
  const translated = isEnglish() && Object.hasOwn(english, key) ? english[key] : undefined;
  if (!template) return translated === undefined ? source : source.replace(source.trim(), () => translated);
  const parts = translated === undefined ? text : translated.split('{}');
  return values.reduce((out, value, i) => out + value + parts[i + 1], parts[0]);
}

export function workbenchFetch(url, options = {}) {
  return fetch(url, { ...options, headers: { ...options.headers, 'X-Workbench-Language': active } });
}

export function mountLocale(render) {
  const query = new URLSearchParams(location.search);
  const parent = query.get('embed') === 'dsh' && window.parent !== window
    ? hostOrigin(document.referrer, query.get('hostOrigin')) : null;
  const update = language => {
    active = language === 'en' ? 'en' : 'zh';
    document.documentElement.lang = dateLocale();
    document.title = tr('资讯追踪平台');
    render();
  };
  if (parent) window.addEventListener('message', event => {
    if (event.source !== window.parent || event.origin !== parent || event.data?.type !== 'industry-research:locale') return;
    const { language } = event.data;
    if ((language === 'zh' || language === 'en') && language !== active) update(language);
  });
  update(query.get('lang'));
}

// Use translations only when rendering errors. The original text is still
// available to recovery routing and diagnostics, including vendor error codes.
export function displayError(value) {
  if (!isEnglish() || typeof value !== 'string' || !/\p{Script=Han}/u.test(value)) return value;
  const label = tr(value);
  if (label !== value) return label;
  if (/账号或存储位置|目录或账号|飞书绑定.*变化/.test(value)) return 'The Feishu account or destination changed. Refresh and try again.';
  if (/飞书.*(授权|绑定)|绑定飞书|登录飞书/.test(value)) return 'Reconnect Feishu and try again.';
  if (/飞书.*(目录|文件夹|存储位置)/.test(value)) return 'Check the Feishu folder and your access to it, then try again.';
  if (/额度不足|余额不足/.test(value)) return 'Insufficient quota. Check your balance or choose another model.';
  if (/网络|超时/.test(value)) return 'Check your network connection and try again.';
  if (/权限不足|没有权限|无权限/.test(value)) return 'Access denied. Check the permissions for this account.';
  if (/未启用官方 Schedule/.test(value)) return 'The DSH scheduling service is unavailable.';
  // Keep unrecognized diagnostics intact rather than guessing their meaning.
  return value;
}
