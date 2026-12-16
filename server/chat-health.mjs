// Store transition metadata only. Never retain provider diagnostics or message bodies.
export class ChatHealth {
  constructor(record) {
    this.record = event => { try { record?.(event); } catch { /* Diagnostics must not disrupt chat. */ } };
    this.snapshot = { state: 'connecting' };
  }
  down(reason, at = Date.now(), state = 'reconnecting') {
    const last = this.snapshot;
    if (last.state === state && last.reason === reason) return;
    const since = last.disconnectedAt && !last.restoredAt ? last.disconnectedAt : at;
    this.snapshot = { state, reason, disconnectedAt: since };
    this.record({ status: state, code: reason });
  }
  up(at = Date.now()) {
    const last = this.snapshot;
    if (last.state === 'connected') return;
    if (!last.disconnectedAt) { this.snapshot = { state: 'connected' }; return; }
    const restoredAt = Math.max(last.disconnectedAt, at);
    const durationMs = restoredAt - last.disconnectedAt;
    this.snapshot = { ...last, state: 'connected', restoredAt, durationMs };
    this.record({ status: 'restored', code: last.reason, durationMs });
  }
}
