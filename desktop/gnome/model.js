// Pure rendering decisions, also exercised by Bun tests.
// Compatibility with dashboards installed before /api/desktop was introduced.
export function fromLimits(data) {
    const window = (w, meta) => {
        if (!w || !Number.isFinite(w.usedPercentage) || w.usedPercentage < 0 || !Number.isFinite(w.resetsAt)) return null;
        const reset = new Date(w.resetsAt * 1000);
        if (!Number.isFinite(reset.getTime())) return null;
        return {usedPercent: Math.min(100, w.usedPercentage), resetsAt: reset.toISOString(), capturedAt: meta?.capturedAt ?? null, stale: meta?.stale ?? true};
    };
    if (!Object.hasOwn(data, 'snapshot')) throw new Error('Not a limits response');
    const s = data.snapshot;
    return {version: 1, providers: [
        {id: 'claude', name: 'Claude Code', weekly: window(s?.sevenDay, s), fiveHour: window(s?.fiveHour, s),
            tokensPerHour: s?.fiveHour?.pace?.recentTokensPerHour ?? null,
            pace: s?.sevenDay?.pace ? {projectedPercent: s.sevenDay.pace.projectedEndPercentage ?? null} : null},
        {id: 'codex', name: 'Codex', weekly: window(data.codex, data.codex), fiveHour: window(data.codexFiveHour, data.codexFiveHour), tokensPerHour: null, pace: null},
    ]};
}

export function windowState(w, offline = false, now = Date.now()) {
    if (!w || !Number.isFinite(w.usedPercent) || w.usedPercent < 0 || w.usedPercent > 100 ||
        !Number.isFinite(Date.parse(w.resetsAt)) || Date.parse(w.resetsAt) <= now)
        return {text: '—', percent: 0, stale: true, missing: true};
    const stale = offline || w.stale || !Number.isFinite(Date.parse(w.capturedAt)) || now - Date.parse(w.capturedAt) > 900000;
    return {text: `${stale ? '~' : ''}${Math.round(w.usedPercent)}%`, percent: w.usedPercent, stale, missing: false};
}

export function duration(ms) {
    const m = Math.max(1, Math.ceil(ms / 60000));
    if (m >= 1440) return `${Math.floor(m / 1440)} d ${Math.floor(m % 1440 / 60)} t`;
    if (m >= 60) return `${Math.floor(m / 60)} t ${m % 60} min`;
    return `${m} min`;
}
// Same palette as the GTK client and web popover. Empty means provider accent.
export function quotaColor(percent) {
    return percent >= 80 ? '#f85149' : percent >= 50 ? '#f0a35e' : '';
}
