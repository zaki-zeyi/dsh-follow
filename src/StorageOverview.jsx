import React from 'react';
import { FolderOpen } from 'lucide-react';

const syncFormat = new Intl.DateTimeFormat('zh-CN', {
  dateStyle: 'short', timeStyle: 'short', timeZone: 'Asia/Shanghai',
});

export function StorageOverview({ path, description, syncedAt, action }) {
  return <section className="storage-overview" aria-label="存储位置">
    <div className="storage-row">
      <div className="storage-path">
        <FolderOpen size={17} aria-hidden="true"/>
        <div>存储位置：<strong>{path}</strong></div>
      </div>
      {action}
      <div className="storage-sync">上次同步：<time dateTime={syncedAt ?? undefined}>
        {syncedAt ? syncFormat.format(new Date(syncedAt)) : '等待同步'}
      </time></div>
    </div>
    {description && <p>{description}</p>}
  </section>;
}
