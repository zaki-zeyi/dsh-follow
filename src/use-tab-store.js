import { useEffect, useRef, useSyncExternalStore } from 'react';

// A null key is a public preview, never a business cache namespace.
const preview = Object.freeze({ items:[], status:'ready' });
const noopSubscribe = () => () => {};

// Subscribe a component to one tab scope and prime it on mount (cache first,
// then a remote sync only when that scope's cache is stale).
export function useTabEntry(store, key, loaders) {
  const latest = useRef(loaders);
  latest.current = loaders;
  const snapshot = () => key == null ? preview : store.get(key);
  const state = useSyncExternalStore(key == null ? noopSubscribe : store.subscribe, snapshot, snapshot);
  useEffect(() => { if (key != null) store.open(key, latest.current); }, [store, key]);
  return state;
}

// The sidebar shares the tab's scoped list. Prime unopened tabs from local
// data only, leaving remote refreshes and polling to the visible page.
export function useTabCount(store, key, loaders, active, select) {
  const snapshot = () => {
    if (key == null) return null;
    const state = store.get(key);
    return state.status === 'ready' && !state.error ? select(state.items).length : null;
  };
  const count = useSyncExternalStore(key == null ? noopSubscribe : store.subscribe, snapshot, snapshot);
  useEffect(() => {
    if (!active && key != null && store.get(key).status === 'idle') store.reload(key, loaders);
  }, [store, key, loaders, active]);
  return count;
}

// Poll the local cache while the tab is visible. `delay` should be short only
// while the tab actually has work in flight.
export function useTabPolling(store, key, loaders, delay) {
  const latest = useRef(loaders);
  latest.current = loaders;
  useEffect(() => {
    if (key == null) return;
    let timer = null;
    let live = true;
    const tick = () => {
      if (!live) return;
      if (!document.hidden) store.reload(key, latest.current);
      timer = setTimeout(tick, delay);
    };
    timer = setTimeout(tick, delay);
    const visible = () => { if (!document.hidden && live) store.reload(key, latest.current); };
    document.addEventListener('visibilitychange', visible);
    return () => {
      live = false;
      clearTimeout(timer);
      document.removeEventListener('visibilitychange', visible);
    };
  }, [store, key, delay]);
}
