// lib/perf-probe.ts
//
// 性能探针：只观测，不改变应用行为。
//
// 目的：把「App 在后台待久了，回到前台操作发黏」拆成可测量的两件事——
//   1) 主线程 JS 堆是否随时间单向增长（堆膨胀 → 大 GC 停顿变长）；
//   2) 回到前台后帧时间是否持续偏高（系统把进程压进 zram 后不停换页）。
// 探针每 5 秒采一个点，后台期间也采（走 bg-timer 的 Worker 定时器），
// 因此「后台那几个小时的堆曲线」是这份日志里最关键的一段。
//
// 数据只留在本机：存 localStorage（节流写入），可一键导出成 JSON 发给阿砚。

import { bgSetInterval } from "./bg-timer";
import {
    attributeLongTask,
    disableAttribution,
    enableAttribution,
    getAttribReport,
    resetAttribution,
} from "./perf-probe-attrib";
import {
    installInteractionTracking,
    snapshotLongTaskContext,
    uninstallInteractionTracking,
} from "./perf-probe-context";

const SAMPLE_KEY = "float:perf-probe:samples:v1";
const META_KEY = "float:perf-probe:meta:v1";
const AUTO_KEY = "float:perf-probe:auto";

export const PERF_PROBE_VERSION = "probe-3";
export const PERF_SAMPLE_INTERVAL_MS = 5000;
const MAX_SAMPLES = 2160; // 5s × 2160 ≈ 3 小时
const MAX_EVENTS = 240;

export type PerfSample = {
    /** 采样时刻（epoch ms） */
    t: number;
    /** 页面已存活秒数 */
    up: number;
    /** 1 = 前台可见，0 = 后台 */
    vis: 0 | 1;
    /** usedJSHeapSize，MB；WebView 不提供时为 null */
    heap: number | null;
    /** totalJSHeapSize，MB */
    heapTotal: number | null;
    /** 采样窗口内帧间隔 P95，ms；后台无 rAF 时为 null */
    frameP95: number | null;
    /** 采样窗口内帧间隔均值，ms */
    frameAvg: number | null;
    /** 自页面加载起累计长任务数 */
    longTasks: number;
    /** 自页面加载起累计长任务耗时，ms */
    longTaskMs: number;
};

export type PerfEvent = {
    t: number;
    /** visibility | pagehide | pageshow | start | stop | longtask | note */
    kind: string;
    detail?: string;
};

type PerfMemory = {
    usedJSHeapSize: number;
    totalJSHeapSize: number;
    jsHeapSizeLimit: number;
};

type PerfProbeState = {
    running: boolean;
    startedAt: number;
    samples: PerfSample[];
    events: PerfEvent[];
    stopTimer: (() => void) | null;
    frameTimes: number[];
    longTasks: number;
    longTaskMs: number;
    /** 按前台界面聚合的长任务：界面名 → 次数与累计耗时 */
    longTaskByApp: Record<string, { count: number; ms: number }>;
    lastPersistAt: number;
    rafId: number | null;
    lastFrameAt: number;
};

const state: PerfProbeState = {
    running: false,
    startedAt: 0,
    samples: [],
    events: [],
    stopTimer: null,
    frameTimes: [],
    longTasks: 0,
    longTaskMs: 0,
    longTaskByApp: {},
    lastPersistAt: 0,
    rafId: null,
    lastFrameAt: 0,
};

function readMemory(): PerfMemory | null {
    const perf = performance as Performance & { memory?: PerfMemory };
    const mem = perf.memory;
    if (!mem || typeof mem.usedJSHeapSize !== "number") return null;
    return mem;
}

function mb(bytes: number): number {
    return Math.round((bytes / (1024 * 1024)) * 10) / 10;
}

function pushEvent(kind: string, detail?: string) {
    state.events.push({ t: Date.now(), kind, detail });
    if (state.events.length > MAX_EVENTS) state.events.splice(0, state.events.length - MAX_EVENTS);
}

function percentile(values: number[], p: number): number | null {
    if (values.length === 0) return null;
    const sorted = [...values].sort((a, b) => a - b);
    const idx = Math.min(sorted.length - 1, Math.max(0, Math.round((p / 100) * (sorted.length - 1))));
    return Math.round(sorted[idx] * 10) / 10;
}

function startFrameLoop() {
    if (state.rafId !== null || typeof requestAnimationFrame !== "function") return;
    const tick = (now: number) => {
        if (!state.running) {
            state.rafId = null;
            return;
        }
        if (state.lastFrameAt > 0) {
            const delta = now - state.lastFrameAt;
            // 丢弃切页/长时间挂起造成的超长间隔，否则会污染 P95
            if (delta > 0 && delta < 2000) state.frameTimes.push(delta);
        }
        state.lastFrameAt = now;
        state.rafId = requestAnimationFrame(tick);
    };
    state.rafId = requestAnimationFrame(tick);
}

function takeSample() {
    const now = Date.now();
    const mem = readMemory();
    const visible = typeof document !== "undefined" && document.visibilityState === "visible";
    const frames = state.frameTimes;
    state.frameTimes = [];
    // 后台期间 rAF 不跑，帧数据为空，按 null 记，避免把「没测到」当成「很流畅」
    const frameP95 = frames.length >= 3 ? percentile(frames, 95) : null;
    const frameAvg = frames.length >= 3
        ? Math.round((frames.reduce((a, b) => a + b, 0) / frames.length) * 10) / 10
        : null;

    state.samples.push({
        t: now,
        up: Math.round((now - state.startedAt) / 1000),
        vis: visible ? 1 : 0,
        heap: mem ? mb(mem.usedJSHeapSize) : null,
        heapTotal: mem ? mb(mem.totalJSHeapSize) : null,
        frameP95,
        frameAvg,
        longTasks: state.longTasks,
        longTaskMs: Math.round(state.longTaskMs),
    });
    if (state.samples.length > MAX_SAMPLES) {
        state.samples.splice(0, state.samples.length - MAX_SAMPLES);
    }
    if (now - state.lastPersistAt > 30000) persist();
}

/** 把样本分块写进 localStorage；写入本身也做节流，避免探针自己造成卡顿。 */
function persist() {
    if (typeof localStorage === "undefined") return;
    state.lastPersistAt = Date.now();
    try {
        // 只保留最近 3 小时，且用紧凑数组形式，减小写入体积
        const compact = state.samples.map(s => [
            s.t, s.up, s.vis, s.heap, s.heapTotal, s.frameP95, s.frameAvg, s.longTasks, s.longTaskMs,
        ]);
        localStorage.setItem(SAMPLE_KEY, JSON.stringify(compact));
        localStorage.setItem(META_KEY, JSON.stringify({
            startedAt: state.startedAt,
            savedAt: Date.now(),
            events: state.events,
            meta: collectEnvMeta(),
        }));
    } catch {
        // 配额满或隐私模式：探针不能因此影响主流程
    }
}

function collectEnvMeta() {
    const mem = readMemory();
    const nav = navigator as Navigator & { deviceMemory?: number };
    return {
        ua: typeof navigator !== "undefined" ? navigator.userAgent : "",
        deviceMemoryGB: typeof nav.deviceMemory === "number" ? nav.deviceMemory : null,
        hardwareConcurrency: typeof navigator !== "undefined" ? navigator.hardwareConcurrency : null,
        jsHeapLimitMB: mem ? mb(mem.jsHeapSizeLimit) : null,
        screen: typeof window !== "undefined" ? `${window.innerWidth}x${window.innerHeight}@${window.devicePixelRatio}` : "",
        timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    };
}

export function isPerfProbeRunning(): boolean {
    return state.running;
}

export function isPerfProbeAutoStart(): boolean {
    try {
        return localStorage.getItem(AUTO_KEY) === "1";
    } catch {
        return false;
    }
}

export function setPerfProbeAutoStart(enabled: boolean) {
    try {
        if (enabled) localStorage.setItem(AUTO_KEY, "1");
        else localStorage.removeItem(AUTO_KEY);
    } catch {
        /* ignore */
    }
}

export function startPerfProbe(options: { auto?: boolean } = {}) {
    if (typeof window === "undefined" || state.running) return;
    if (state.startedAt === 0) {
        state.startedAt = Date.now();
        // 上一次运行留下的样本接着用，便于看「重开一次 App 之后」的对照
        restoreSamples();
    }
    state.running = true;
    enableAttribution();
    installInteractionTracking();
    pushEvent("start", options.auto ? "auto" : "manual");
    state.stopTimer = bgSetInterval(takeSample, PERF_SAMPLE_INTERVAL_MS, "探针-采样");
    startFrameLoop();
    takeSample();
    persist();
}

export function stopPerfProbe() {
    if (!state.running) return;
    state.running = false;
    if (state.stopTimer) {
        state.stopTimer();
        state.stopTimer = null;
    }
    if (state.rafId !== null) {
        cancelAnimationFrame(state.rafId);
        state.rafId = null;
    }
    state.lastFrameAt = 0;
    disableAttribution();
    uninstallInteractionTracking();
    pushEvent("stop");
    persist();
}

export function clearPerfProbeData() {
    state.samples = [];
    state.events = [];
    state.startedAt = state.running ? Date.now() : 0;
    state.longTasks = 0;
    state.longTaskMs = 0;
    state.longTaskByApp = {};
    resetAttribution();
    try {
        localStorage.removeItem(SAMPLE_KEY);
        localStorage.removeItem(META_KEY);
    } catch {
        /* ignore */
    }
}

function restoreSamples() {
    if (typeof localStorage === "undefined") return;
    try {
        const raw = localStorage.getItem(SAMPLE_KEY);
        if (!raw) return;
        const parsed = JSON.parse(raw) as unknown;
        if (!Array.isArray(parsed)) return;
        const restored: PerfSample[] = [];
        for (const row of parsed) {
            if (!Array.isArray(row) || row.length < 9) continue;
            restored.push({
                t: Number(row[0]),
                up: Number(row[1]),
                vis: Number(row[2]) === 1 ? 1 : 0,
                heap: typeof row[3] === "number" ? row[3] : null,
                heapTotal: typeof row[4] === "number" ? row[4] : null,
                frameP95: typeof row[5] === "number" ? row[5] : null,
                frameAvg: typeof row[6] === "number" ? row[6] : null,
                longTasks: Number(row[7]) || 0,
                longTaskMs: Number(row[8]) || 0,
            });
        }
        if (restored.length > 0) {
            state.samples = restored;
            state.startedAt = restored[0].t;
        }
        const metaRaw = localStorage.getItem(META_KEY);
        if (metaRaw) {
            const meta = JSON.parse(metaRaw) as { events?: PerfEvent[] };
            if (Array.isArray(meta.events)) state.events = meta.events.slice(-MAX_EVENTS);
        }
    } catch {
        /* ignore */
    }
}

/** 页面级事件（切前后台、卸载）只在探针开启时记录。 */
export function installPerfProbeListeners() {
    if (typeof document === "undefined") return () => {};
    const onVisibility = () => {
        if (!state.running) return;
        pushEvent("visibility", document.visibilityState);
        // 切后台前先落一次盘：进程被系统回收时内存里的样本就没了
        if (document.visibilityState === "hidden") persist();
        if (document.visibilityState === "visible") {
            state.lastFrameAt = 0;
            // 回前台立刻补一个点，方便对比「后台最后一个点」与「回前台第一个点」
            takeSample();
        }
    };
    const onHide = () => {
        if (state.running) persist();
    };

    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("pagehide", onHide);

    let observer: PerformanceObserver | null = null;
    if (typeof PerformanceObserver !== "undefined") {
        try {
            observer = new PerformanceObserver(list => {
                for (const entry of list.getEntries()) {
                    state.longTasks += 1;
                    state.longTaskMs += entry.duration;
                    if (entry.duration < 100) continue;
                    // 上下文：长任务结束时前台是哪个界面、离上次操作多久、DOM 多大。
                    // 只统计 >=100ms 的，避免每次长任务都读一遍 DOM 反而加重负担。
                    const endedAt = Math.round(entry.startTime + entry.duration + performance.timeOrigin);
                    const ctx = snapshotLongTaskContext(endedAt);
                    const bucket = state.longTaskByApp[ctx.app] ?? { count: 0, ms: 0 };
                    bucket.count += 1;
                    bucket.ms += entry.duration;
                    state.longTaskByApp[ctx.app] = bucket;
                    if (state.events.length < MAX_EVENTS && entry.duration >= 200) {
                        // 归因：这段时间里哪些定时器在跑（探针未开时返回空串）
                        const suspects = attributeLongTask(entry.startTime, entry.duration);
                        state.events.push({
                            t: Math.round(entry.startTime + performance.timeOrigin),
                            kind: "longtask",
                            detail: `${Math.round(entry.duration)}ms | ${ctx.label}${suspects ? ` ← ${suspects}` : ""}`,
                        });
                        continue;
                    }
                    // 事件位满了也要留一条摘要，否则只看得到"最近 240 条"，丢界面信息
                    if (entry.duration >= 1000) {
                        state.events.push({
                            t: Math.round(entry.startTime + performance.timeOrigin),
                            kind: "longtask-big",
                            detail: `${Math.round(entry.duration)}ms | ${ctx.label}`,
                        });
                        if (state.events.length > MAX_EVENTS) {
                            state.events.splice(0, state.events.length - MAX_EVENTS);
                        }
                    }
                }
            });
            observer.observe({ entryTypes: ["longtask"] });
        } catch {
            observer = null;
        }
    }

    return () => {
        document.removeEventListener("visibilitychange", onVisibility);
        window.removeEventListener("pagehide", onHide);
        observer?.disconnect();
    };
}

export type PerfSummary = {
    running: boolean;
    sampleCount: number;
    startedAt: number;
    firstHeap: number | null;
    lastHeap: number | null;
    peakHeap: number | null;
    heapGrowthMBPerHour: number | null;
    foregroundFrameP95Median: number | null;
    peakFrameP95: number | null;
    longTasks: number;
    longTaskMs: number;
    totalBackgroundSeconds: number;
};

function median(values: number[]): number | null {
    if (values.length === 0) return null;
    const sorted = [...values].sort((a, b) => a - b);
    const mid = Math.floor(sorted.length / 2);
    return sorted.length % 2 === 0
        ? Math.round(((sorted[mid - 1] + sorted[mid]) / 2) * 10) / 10
        : Math.round(sorted[mid] * 10) / 10;
}

export function getPerfSummary(): PerfSummary {
    const samples = state.samples;
    const heaps = samples.map(s => s.heap).filter((v): v is number => typeof v === "number");
    const frameP95s = samples.map(s => s.frameP95).filter((v): v is number => typeof v === "number");
    const firstHeap = heaps.length > 0 ? heaps[0] : null;
    const lastHeap = heaps.length > 0 ? heaps[heaps.length - 1] : null;
    let growth: number | null = null;
    if (samples.length >= 2 && firstHeap !== null && lastHeap !== null) {
        const hours = (samples[samples.length - 1].t - samples[0].t) / 3600000;
        if (hours > 0.02) growth = Math.round(((lastHeap - firstHeap) / hours) * 10) / 10;
    }
    let backgroundSeconds = 0;
    for (let i = 1; i < samples.length; i += 1) {
        if (samples[i].vis === 0) {
            backgroundSeconds += Math.round((samples[i].t - samples[i - 1].t) / 1000);
        }
    }
    return {
        running: state.running,
        sampleCount: samples.length,
        startedAt: state.startedAt,
        firstHeap,
        lastHeap,
        peakHeap: heaps.length > 0 ? Math.max(...heaps) : null,
        heapGrowthMBPerHour: growth,
        foregroundFrameP95Median: median(frameP95s),
        peakFrameP95: frameP95s.length > 0 ? Math.max(...frameP95s) : null,
        longTasks: state.longTasks,
        longTaskMs: Math.round(state.longTaskMs),
        totalBackgroundSeconds: backgroundSeconds,
    };
}

export type LongTaskAppRow = {
    /** 前台界面名，桌面时为"桌面" */
    app: string;
    count: number;
    totalMs: number;
    avgMs: number;
};

/** 按界面聚合的长任务排行（只统计 >=100ms 的），按累计耗时降序。 */
export function getLongTaskByContext(): LongTaskAppRow[] {
    return Object.entries(state.longTaskByApp)
        .map(([app, value]) => ({
            app,
            count: value.count,
            totalMs: Math.round(value.ms),
            avgMs: value.count > 0 ? Math.round(value.ms / value.count) : 0,
        }))
        .sort((a, b) => b.totalMs - a.totalMs);
}

export function getPerfProbePayload() {
    // 导出前先落一次盘：让 localStorage 里的 meta/events 与导出的内容一致，
    // 万一导出中断，本地也还留着最近的一份
    persist();
    return {
        probeVersion: PERF_PROBE_VERSION,
        exportedAt: new Date().toISOString(),
        env: collectEnvMeta(),
        summary: getPerfSummary(),
        events: state.events,
        attrib: getAttribReport(60),
        longtaskByContext: getLongTaskByContext(),
        samples: state.samples,
        note: "vis=0 为后台采样（无 rAF，故 frameP95 为 null）；heap 为 WebView 报告的 usedJSHeapSize。longtaskByContext 只统计 >=100ms 的长任务，按当时前台界面聚合。",
    };
}

export function getRecentSamples(count: number): PerfSample[] {
    return state.samples.slice(-count);
}
