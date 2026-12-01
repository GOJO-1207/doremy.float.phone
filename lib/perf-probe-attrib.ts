// lib/perf-probe-attrib.ts
//
// 长任务归因：只记账，不改变被计时的函数做什么。
//
// probe-1 只告诉我们「有 161 次超过 200ms 的阻塞」，但没说是谁造成的。
// 这份模块做的事情是：在每一次定时器回调外面套一层计时，并记下这个回调是从哪个
// 注册点来的（生产包会被压成一行，堆栈里没有源码文件名，所以后台定时器一律在
// 注册处显式写标签；普通 setInterval 只能记「哪个 chunk 的第几列」）。
//
// 然后把每个长任务（PerformanceObserver 的 longtask）落回时间轴上，看这段时间
// 里有哪些回调正在跑，把重叠的时长记到对应注册点头上，得到「谁吃主线程」。

export type AttribKind = "bg-interval" | "bg-timeout" | "interval" | "timeout" | "zone";

export type AttribRow = {
    id: string;
    kind: AttribKind;
    intervalMs: number | null;
    count: number;
    totalMs: number;
    avgMs: number;
    maxMs: number;
    over200: number;
    /** 与长任务窗口重叠、被判为「造成阻塞」的毫秒数 */
    blockedMs: number;
    hint: string;
};

type AttribStat = {
    id: string;
    kind: AttribKind;
    ms: number | null;
    count: number;
    totalMs: number;
    maxMs: number;
    over200: number;
    blockedMs: number;
    hint: string;
};

type Tick = { s: number; e: number; id: string };

const MAX_TICKS = 600;
const rings: (Tick | undefined)[] = new Array<Tick | undefined>(MAX_TICKS);
let head = 0;
let filled = 0;

const stats = new Map<string, AttribStat>();
const hintCache = new Map<string, string>();

let enabled = false;
let overheadMs = 0;
/** 注册时抓堆栈是有成本的，给它一个预算，超了就不再抓（宁可少标注，也不让探针自己变卡） */
let regBudget = 5000;
let stackSkipped = 0;

/** 原生定时器只当「不透明函数」转发，避免 Node 与 DOM 两套类型打架 */
type NativeTimerFn = (...args: unknown[]) => unknown;

let patched = false;
let nativeSetTimeout: NativeTimerFn | null = null;
let nativeSetInterval: NativeTimerFn | null = null;

const BRIDGE_KEY = "__floatPerfAttrib";

type GlobalWithBridge = typeof globalThis & {
    [BRIDGE_KEY]?: {
        run: (id: string, kind: AttribKind, ms: number | null, fn: () => void) => void;
    };
};

function pushTick(t: Tick) {
    rings[head] = t;
    head = (head + 1) % MAX_TICKS;
    if (filled < MAX_TICKS) filled += 1;
}

function forEachTick(fn: (t: Tick) => void) {
    for (let i = 0; i < filled; i += 1) {
        const idx = (head - filled + i + MAX_TICKS * 2) % MAX_TICKS;
        const t = rings[idx];
        if (t) fn(t);
    }
}

function record(id: string, kind: AttribKind, ms: number | null, start: number, end: number) {
    const dur = end - start;
    let st = stats.get(id);
    if (!st) {
        st = {
            id,
            kind,
            ms,
            count: 0,
            totalMs: 0,
            maxMs: 0,
            over200: 0,
            blockedMs: 0,
            hint: hintCache.get(id) || "",
        };
        stats.set(id, st);
    }
    st.count += 1;
    st.totalMs += dur;
    if (dur > st.maxMs) st.maxMs = dur;
    if (dur >= 200) st.over200 += 1;
    pushTick({ s: start, e: end, id });
}

/** 从堆栈里取出「第一个非框架帧」当注册点标识。生产包里它是 chunk 名 + 行列号。 */
function parseOrigin(kind: AttribKind): string {
    if (regBudget <= 0) {
        stackSkipped += 1;
        return `未标注-${kind}`;
    }
    regBudget -= 1;
    let stack = "";
    try {
        stack = new Error().stack || "";
    } catch {
        return `未标注-${kind}`;
    }
    const lines = stack.split("\n");
    const frames: string[] = [];
    for (let i = 1; i < lines.length && frames.length < 3; i += 1) {
        const line = lines[i].trim().replace(/^at\s+/, "");
        if (!line) continue;
        if (line.includes("perf-probe-attrib")) continue;
        if (line.includes("perf-probe.")) continue;
        if (line.includes("bg-timer")) continue;
        if (line.includes("node_modules/next/")) continue;
        if (line.includes("react-dom")) continue;
        if (line.includes("webpack/")) continue;
        frames.push(line);
    }
    if (frames.length === 0) return `未标注-${kind}`;
    const top = frames[0].replace(/\)$/, "");
    const m = /([^()\s]+):(\d+):(\d+)$/.exec(top);
    const id = m ? `${m[1].split("/").pop()}:${m[2]}:${m[3]}` : top.slice(0, 48);
    if (!hintCache.has(id)) hintCache.set(id, frames.join(" | ").slice(0, 180));
    return id;
}

/** 供 bg-timer 之类「已经有标签」的通路直接调用 */
export function runAttributed(id: string, kind: AttribKind, ms: number | null, fn: () => void): void {
    const start = performance.now();
    try {
        fn();
    } finally {
        record(id, kind, ms, start, performance.now());
    }
}

/**
 * 把一个长任务落到时间轴上：找 [开始-200ms, 结束] 里正在跑的回调，
 * 按重叠时长判谁是这次阻塞的嫌疑人，并把重叠时长记进它的 blockedMs。
 */
export function attributeLongTask(startTime: number, duration: number): string {
    if (!enabled) return "";
    const end = startTime + duration;
    const lo = startTime - 200;
    const hits = new Map<string, number>();
    forEachTick(t => {
        if (t.e < lo || t.s > end) return;
        const overlap = Math.min(t.e, end) - Math.max(t.s, lo);
        if (overlap > 0) hits.set(t.id, (hits.get(t.id) || 0) + overlap);
    });
    if (hits.size === 0) return "";
    const sorted = [...hits.entries()].sort((a, b) => b[1] - a[1]).slice(0, 2);
    for (const [id, ms] of sorted) {
        const st = stats.get(id);
        if (st) st.blockedMs += ms;
    }
    return sorted
        .map(([id, ms]) => {
            const short = id.length > 28 ? `${id.slice(0, 26)}…` : id;
            return `${short}(${Math.round(ms)}ms)`;
        })
        .join(" ");
}

function wrapTimer(
    kind: "timeout" | "interval",
    handler: TimerHandler,
    timeout: number | undefined,
    args: unknown[],
    native: NativeTimerFn,
) {
    if (typeof handler !== "function") {
        // 字符串形式的 setTimeout 极少见，直接放行，别改变语义
        return native(handler as string, timeout);
    }
    const fn = handler as (...a: unknown[]) => void;
    const t0 = performance.now();
    const id = parseOrigin(kind);
    overheadMs += performance.now() - t0;
    const wrapped = function (this: unknown, ...callArgs: unknown[]) {
        const start = performance.now();
        try {
            return fn.apply(this, callArgs);
        } finally {
            record(id, kind, timeout ?? null, start, performance.now());
        }
    };
    return native(wrapped, timeout, ...args);
}

function patchTimers() {
    if (patched || typeof window === "undefined") return;
    nativeSetTimeout = window.setTimeout as unknown as NativeTimerFn;
    nativeSetInterval = window.setInterval as unknown as NativeTimerFn;
    const w = window as Window & typeof globalThis;
    w.setTimeout = function (handler: TimerHandler, timeout?: number, ...args: unknown[]) {
        return wrapTimer("timeout", handler, timeout, args, nativeSetTimeout as NativeTimerFn);
    } as typeof w.setTimeout;
    w.setInterval = function (handler: TimerHandler, timeout?: number, ...args: unknown[]) {
        return wrapTimer("interval", handler, timeout, args, nativeSetInterval as NativeTimerFn);
    } as typeof w.setInterval;
    patched = true;
}

function restoreTimers() {
    if (!patched || typeof window === "undefined") return;
    const w = window as Window & typeof globalThis;
    if (nativeSetTimeout) w.setTimeout = nativeSetTimeout as unknown as typeof w.setTimeout;
    if (nativeSetInterval) w.setInterval = nativeSetInterval as unknown as typeof w.setInterval;
    patched = false;
}

function installBridge() {
    (globalThis as GlobalWithBridge)[BRIDGE_KEY] = {
        run: (id, kind, ms, fn) => runAttributed(id, kind, ms, fn),
    };
}

function removeBridge() {
    try {
        delete (globalThis as GlobalWithBridge)[BRIDGE_KEY];
    } catch {
        /* ignore */
    }
}

export function enableAttribution() {
    if (enabled || typeof window === "undefined") return;
    enabled = true;
    installBridge();
    patchTimers();
}

export function disableAttribution() {
    if (!enabled) return;
    enabled = false;
    removeBridge();
    restoreTimers();
}

export function isAttributionEnabled(): boolean {
    return enabled;
}

export function resetAttribution() {
    stats.clear();
    hintCache.clear();
    head = 0;
    filled = 0;
    overheadMs = 0;
    regBudget = 5000;
    stackSkipped = 0;
}

export function getAttribReport(limit = 60) {
    const rows: AttribRow[] = [...stats.values()]
        .filter(s => s.count > 0 && (s.totalMs >= 10 || s.over200 > 0))
        .sort((a, b) => (b.blockedMs - a.blockedMs) || (b.totalMs - a.totalMs))
        .slice(0, limit)
        .map(s => ({
            id: s.id,
            kind: s.kind,
            intervalMs: s.ms,
            count: s.count,
            totalMs: Math.round(s.totalMs),
            avgMs: Math.round((s.totalMs / Math.max(1, s.count)) * 10) / 10,
            maxMs: Math.round(s.maxMs),
            over200: s.over200,
            blockedMs: Math.round(s.blockedMs),
            hint: s.hint,
        }));
    return {
        enabled,
        tracked: stats.size,
        sampledTicks: filled,
        overheadMs: Math.round(overheadMs),
        stackSkipped,
        rows,
    };
}

/** 面板用：只取前几条，避免每两秒重算一大坨 */
export function getTopBlockers(limit = 4): AttribRow[] {
    return getAttribReport(limit).rows;
}
