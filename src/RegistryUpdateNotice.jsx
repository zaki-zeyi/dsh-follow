import { tr } from './locale.mjs';
import React, { useEffect, useState } from 'react';
import { ArrowUpRight } from 'lucide-react';
import { hostOrigin } from './host-origin.mjs';

export function RegistryUpdateNotice() {
  const [origin] = useState(() => {
    const query = new URLSearchParams(location.search);
    return window.parent !== window && query.get('embed') === 'dsh'
      ? hostOrigin(document.referrer, query.get('hostOrigin')) : null;
  });
  const [version, setVersion] = useState(null);
  useEffect(() => {
    if (!origin) return;
    const receive = event => {
      if (event.source !== window.parent || event.origin !== origin || event.data?.type !== 'industry-research:registry-version') return;
      const value = event.data.version;
      setVersion(typeof value === 'string' && value.length <= 64 && /^[0-9]+\.[0-9]+\.[0-9]+(?:\+[0-9A-Za-z.-]+)?$/.test(value) ? value : null);
    };
    window.addEventListener('message', receive);
    window.parent.postMessage({ type: 'industry-research:registry-version-request' }, origin);
    return () => window.removeEventListener('message', receive);
  }, [origin]);
  if (!version) return null;
  const label = tr`有新版本 v${version}`;
  return <div className="industry-registry-notice" role="status">
    <button type="button" aria-label={tr`${label}，查看插件详情`} onClick={event => {
      if (event.nativeEvent.isTrusted) window.parent.postMessage({ type: 'industry-research:open-update-details', version }, origin);
    }}>
      <span className="industry-registry-dot" aria-hidden="true"/>
      <span>{label}</span>
      <ArrowUpRight className="industry-registry-arrow" size={13} aria-hidden="true"/>
    </button>
  </div>;
}
