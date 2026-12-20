export const feishuVerifyTimeout = 30_000;
// Personal confirmation may wait for the phone. Never wait past the QR's lifetime.
export const feishuConfirmTimeout = 45_000;
export const feishuLocalStatusTimeout = 5_000;
// The browser must wait for both CLI attempts plus process/HTTP overhead.
export const feishuStatusRequestTimeout = feishuVerifyTimeout + feishuLocalStatusTimeout + 5_000;
