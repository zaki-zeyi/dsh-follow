// Only use these aliases for built-in folder roles, never for user-supplied
// topic titles, custom storage paths, document names or Feishu tokens.
const english = new Map([
  ['主题追踪', 'Topic Tracking'],
  ['汇总日报', 'Daily Digests'],
  ['日报', 'Daily Reports'],
  ['公司追踪', 'Company Tracking'],
  ['公司档案', 'Company Profiles'],
  ['周报', 'Weekly Reports'],
  ['友商分析', 'Competitor Analysis'],
  ['其他资料', 'Other Materials'],
  ['原始资料', 'Source Files'],
  ['逐字稿', 'Transcripts'],
  ['会议纪要', 'Meeting Notes'],
]);
export const folderAliases = Object.fromEntries(english);
const chinese = new Map([...english].map(([zh, en]) => [en, zh]));

export function folderVariants(name) {
  const zh = chinese.get(name) ?? name;
  return english.has(zh) ? [zh, english.get(zh)] : [name];
}

export function defaultFolderName(name, language) {
  const [zh, en] = folderVariants(name);
  return language === 'en' && en ? en : zh;
}
