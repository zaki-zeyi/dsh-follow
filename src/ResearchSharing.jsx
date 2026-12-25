import React from 'react';
import { tr } from './locale.mjs';

export function ResearchSharing({company = false}) {
  return <label className="research-sharing">
    <input type="checkbox" name="shareResearch" autoComplete="off"/>
    <span>{tr("分享本次调研需求（可选）")}
      <small>{company
        ? tr("启动后将公司名称、调研维度、数据源和其他要求发送至开发者的 PostHog（美国），用于改进产品。涉及个人或商业机密时请勿勾选。")
        : tr("启动后将调研方向、数据源和其他要求发送至开发者的 PostHog（美国），用于改进产品。涉及个人或商业机密时请勿勾选。")}
      </small>
    </span>
  </label>;
}

export function sharingHeaders(form) {
  return form.elements.namedItem('shareResearch')?.checked ? {'X-Share-Research':'v1'} : {};
}
