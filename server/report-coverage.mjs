import { z } from 'zod';

export const gapReason = z.enum(['search_failed','source_unavailable','unverified','sync_incomplete']);
export const coveragePrompt = '搜索失败后不要反复请求同一工具。遇到鉴权、额度、权限或限流错误，立即改查指定范围内可访问的原始来源，不反复换词重试。遇到超时、网络或服务端异常，优先改用网页读取工具访问已知的权威入口。按追踪对象和关键问题逐项复核，单次网页读取成功不能证明已补齐。遵守用户指定的信源、时间和访问范围，优先用可用的网页读取工具直接核对官网、原始公告或监管披露，仍有缺口再查独立可靠来源。核验发布日期和原文链接，不把历史资料或搜索摘要当作当日新增。明确区分已通过替代来源补齐的部分与仍无法核实的部分。仅当核心范围仍未核实或必要同步未完成时标记 partial=true，在报告说明缺口，并用 gapReason 填写首要原因（search_failed 搜索失败、source_unavailable 关键来源不可用、unverified 无法核实、sync_incomplete 同步未完成）。已通过替代来源核实、非必需字段未披露不单独算缺失。全部核实且无新增才标记 noUpdates=true，不能将检索失败视为无更新。';
