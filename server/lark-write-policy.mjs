// Explicit read-only command shapes. Argument values such as a title "get"
// must never turn an unknown/mutating operation into an unlocked read.
export function isReadOnlyLarkRequest(args) {
  if(args.length===1&&['--help','-h','--version'].includes(args[0]))return true;
  const services=new Set(['docs','drive','wiki','sheets','base','search','auth','skills','config']);
  let index=0;
  while(index<args.length&&args[index].startsWith('--')){
    if(!['--profile','--app','--as','--format'].includes(args[index]))return false;
    index+=2;
  }
  const service=args[index],verb=args[index+1];if(!services.has(service))return false;
  if(['--help','-h'].includes(verb)||args.length===index+3&&['--help','-h'].includes(args[index+2]))return true;
  if(service==='skills')return ['read','list'].includes(verb);
  if(service==='auth')return ['status','whoami'].includes(verb);
  if(service==='config')return ['get','list'].includes(verb);
  return ['+fetch','+get','+list','+search','+download'].includes(verb);
}

// The native report wrapper admits only writes with one unambiguous destination.
// Keep title/body values out of admission requests, including multiline content.
export function storageOperation(args, profile) {
  if (isReadOnlyLarkRequest(args)) return;
  const invalid = () => { throw new Error('请使用任务指定的飞书命令和唯一目标目录或文档，不切换应用'); };
  const option = (...names) => {
    const values = [];
    for (const [index, arg] of args.entries()) for (const name of names) {
      if (arg === name) values.push(args[index+1]);
      if (arg.startsWith(name + '=')) values.push(arg.slice(name.length+1));
    }
    if (values.length > 1 || (values.length && !values[0])) invalid();
    return values[0];
  };
  let start = 0;
  while (['--profile','--as','--format'].includes(args[start])) start += 2;
  const [service, verb, method] = args.slice(start);
  if ((service === 'drive' && verb === 'files' && ['list','get'].includes(method)) ||
      service === 'schema' || method === '--help' || args.at(-1) === '--help') return;
  if (option('--profile') !== profile || option('--app','--app-id','--parent-position','--wiki-node','--params','--data') ||
      (option('--as') ?? 'user') !== 'user' || args.includes('--')) invalid();
  if (service === 'drive' && verb === '+create-folder') {
    const name = option('--name');
    if (!name) invalid();
    return {action:'folder', target:option('--folder-token') ?? '', name};
  }
  if (service === 'docs' && verb === '+create' || service === 'drive' && verb === '+upload') {
    const target = option('--parent-token','--folder-token');
    if (!target) invalid();
    return {action:'create', target};
  }
  if (service === 'docs' && verb === '+update' || service === 'drive' && verb === '+update-title') {
    const target = option('--doc','--url');
    if (!target) invalid();
    return {action:'update', target};
  }
  invalid();
}
