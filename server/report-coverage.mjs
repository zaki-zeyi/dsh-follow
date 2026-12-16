import { z } from 'zod';

export const gapReason = z.enum(['search_failed','source_unavailable','unverified','sync_incomplete']);
export const coveragePrompt = '搜索工具不可用时，在用户允许的范围内改查可访问的原始公告或其他可靠来源。仅当核心范围仍未核实或必要同步未完成时标记 partial=true，在报告说明缺口，并用 gapReason 填写首要原因（search_failed 搜索失败、source_unavailable 关键来源不可用、unverified 无法核实、sync_incomplete 同步未完成）。已通过替代来源核实、非必需字段未披露不单独算缺失。全部核实且无新增才标记 noUpdates=true，不能将检索失败视为无更新。';
