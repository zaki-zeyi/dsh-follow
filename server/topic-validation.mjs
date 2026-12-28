// This module is shared with the browser. Only fixed categories can leave the device.
const problems = {
  direction_length:['question','length','调研方向去掉首尾空格后应为 2 至 200 个字符。'],
  direction_control:['question','control','调研方向请写在一行内，去掉换行、制表符等控制字符。'],
  source_count:['sources','count','请选择 1 至 60 个数据源。'],
  source_length:['sources','item_length','每个数据源去掉首尾空格后应为 1 至 120 个字符。'],
  source_total:['sources','total_length','数据源合计超过 2000 个字符，请减少选择或缩短名称。'],
  requirements_length:['requirements','length','其他要求不能超过 2000 个字符。'],
  prompt_length:['prompt','length','任务提示词应为 10 至 14000 个字符，请调整调研要求或数据源。'],
  topic_id:['topicId','format','专题编号无效，请刷新专题列表后重试。'],
  request_key:['request','format','提交标识无效，请重新打开主题配置。'],
  schema:['request','schema','主题配置格式不正确，请刷新后核对。'],
};
export function topicProblem(code) {
  if (!Object.hasOwn(problems,code)) return;
  const [field,rule,message]=problems[code];
  return {field,rule,message};
}
export function validateTopic(input) {
  if (!input || typeof input!=='object') return 'schema';
  const {question,sources,requirements='',prompt}=input;
  if (typeof question!=='string' || question.trim().length<2 || question.trim().length>200) return 'direction_length';
  if (/[\x00-\x1f\x7f]/.test(question.trim())) return 'direction_control';
  if (!Array.isArray(sources) || !sources.length || sources.length>60) return 'source_count';
  if (sources.some(s=>typeof s!=='string' || !s.trim() || s.trim().length>120)) return 'source_length';
  if ([...new Set(sources.map(s=>s.trim()))].join('、').length>2000) return 'source_total';
  if (typeof requirements!=='string' || requirements.trim().length>2000) return 'requirements_length';
  if (prompt!==undefined && (typeof prompt!=='string'||prompt.trim().length<10||prompt.trim().length>14000)) return 'prompt_length';
}
