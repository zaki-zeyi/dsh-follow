export const policyCode = 'FEISHU_POLICY_RESTRICTED';
export const policyTitle = '当前账号受到飞书安全策略限制。';
export const policyAdvice = '如果您使用的是豆包个人账号，建议使用原手机号创建免费的飞书个人和企业账号，切换账号后重新绑定。';
export const policyMessage = policyTitle + policyAdvice;

// The SDK returns {code, description}. CLI failures may be JSON on either
// stream or a labelled error embedded in an otherwise successful status.
export function isPolicyRestriction(value, depth = 0) {
  if (value == null || depth > 5) return false;
  if (typeof value === 'string') {
    if (!value.includes('21001')) return false;
    if (value.trimStart().startsWith('{')) {
      try { return isPolicyRestriction(JSON.parse(value), depth + 1); } catch { /* CLI prefix or extra lines */ }
    }
    return /(?:\b(?:error[_ ]?)?code\b|错误码)\s*["']?\s*[:：=]?\s*["']?21001(?!\w|[.-]\d)/i.test(value);
  }
  if (typeof value !== 'object') return false;
  if ([value.code, value.nativeCode, value.error_code].some(code => code === 21001 || code === '21001' || code === policyCode)) return true;
  return ['error', 'cause', 'message', 'description', 'error_description', 'stdout', 'stderr', 'verifyError', 'data', 'response']
    .some(key => isPolicyRestriction(value[key], depth + 1));
}

// A bot-only failure should not invalidate a verified personal document session.
export function bindingRestrictionSource(result) {
  const { user, bot } = result?.identities ?? {};
  if (isPolicyRestriction(user)) return 'user';
  if (isPolicyRestriction(result)) return 'response';
  if (!user?.verified && isPolicyRestriction(bot)) return 'bot';
}

export function hasBindingRestriction(result) {
  return Boolean(bindingRestrictionSource(result));
}
