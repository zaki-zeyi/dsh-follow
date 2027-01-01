import { LibraryRefreshError } from './library-errors.mjs';

// Only GET refreshes participate. A directory import or a write is never replayed.
export function refreshIndex(service,sync,kind,root,app,keyOf,read,load) {
  const scope=(root,app)=>JSON.stringify([keyOf(root,app),root.folderToken,root.folderUrl,
    root.rootName,app?.mode,app?.profile,app?.appId,app?.ownerOpenId]);
  const key=scope(root,app);
  const check=()=>{
    const current=service.binding?.applicationSnapshot?.();
    if (service.closed || scope(service.feishuSettings(current),current)!==key)
      throw Object.assign(new LibraryRefreshError('LIBRARY_CHANGED','同步期间账号或目录已变化，请刷新后重试',409),{scopeChanged:true});
  };
  const snapshot=()=>{
    const index=read(service.store,root,app);
    return [index.folderToken,index.manifestUrl];
  };
  return sync.run(key,{force:true},null,async()=>{
    let cause;
    try {
      check();
      const [folder,url]=snapshot();
      try {
        const value=await load(check);
        check();
        return value;
      } catch (error) {
        if (error.code!=='LIBRARY_CHANGED') throw error;
        check();
        const current=snapshot();
        cause=current[0]!==folder ? 'folder' : current[1]!==url ? 'manifest' : 'unchanged';
        if (cause==='unchanged') throw error;
      }
      const value=await load(check);
      check();
      service.store.telemetry?.indexRefresh?.(kind,cause,'recovered');
      return value;
    } catch (error) {
      if (cause || error.scopeChanged)
        service.store.telemetry?.indexRefresh?.(kind,cause ?? 'scope',error.scopeChanged?'scope_changed':'failed');
      throw error;
    }
  });
}
