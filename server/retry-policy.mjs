import { networkInterfaces } from 'node:os';

export const reportDelays = [5,15,30].map(minutes => minutes * 60_000);
export const notificationDelays = [30_000,120_000,600_000];

// No external probe. A working interface is only a prerequisite. The original
// account check / channel connection still has to succeed before resuming.
export function networkCheck(interfaces = networkInterfaces) {
  let checked = -Infinity, offline = false;
  return () => {
    const now = Date.now();
    if (now >= checked && now - checked < 2000) return offline;
    checked = now;
    try {
      offline = !Object.values(interfaces()).flat().some(item => item && !item.internal &&
        !/^(?:169\.254\.|fe[89ab][0-9a-f]:)/i.test(item.address));
    } catch { offline = false; }
    return offline;
  };
}

// Only evidence that the connection could not be established is safe for
// automatic redelivery. A timeout after submission needs a receipt check.
export function unreachable(error) {
  const codes = [error?.code,error?.cause?.code,error?.cause?.cause?.code,error?.stderr,error?.message];
  return /\b(?:ENETDOWN|ENETUNREACH|EHOSTUNREACH|ENOTFOUND|EAI_AGAIN|FEISHU_CHECK_NETWORK_ERROR|FEISHU_CHECK_TIMEOUT)\b/.test(codes.join(' '));
}

export function waitReason(error) {
  if (unreachable(error)) return 'network';
  if (error?.status === 428 || error?.code === 'USER_AUTH_UNAVAILABLE' || error?.expired) return 'authorization';
}
