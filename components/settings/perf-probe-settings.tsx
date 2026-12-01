"use client";

// 设置 → 性能探针
// 只做两件事：把探针开起来，把日志导出来。不改任何应用逻辑。

import { useEffect, useMemo, useState } from "react";
import { Activity, Download, Play, Square, Trash2 } from "lucide-react";

import { downloadFile } from "@/lib/download-utils";
import {
    clearPerfProbeData,
    getLongTaskByContext,
    getPerfProbePayload,
    getPerfSummary,
    isPerfProbeAutoStart,
    isPerfProbeRunning,
    PERF_SAMPLE_INTERVAL_MS,
    setPerfProbeAutoStart,
    startPerfProbe,
    stopPerfProbe,
    type LongTaskAppRow,
    type PerfSummary,
} from "@/lib/perf-probe";
import { getTopBlockers, type AttribRow } from "@/lib/perf-probe-attrib";

function formatDuration(seconds: number): string {
    if (seconds < 60) return `${Math.round(seconds)} 秒`;
    const h = Math.floor(seconds / 3600);
    const m = Math.floor((seconds % 3600) / 60);
    if (h > 0) return `${h} 小时 ${m} 分`;
    return `${m} 分`;
}

function MetricRow({ label, value }: { label: string; value: string }) {
    return (
        <div className="flex items-center justify-between py-1.5">
            <span className="menu-desc !mt-0">{label}</span>
            <span className="menu-label font-semibold tabular-nums">{value}</span>
        </div>
    );
}

export function PerfProbeSettings() {
    const [running, setRunning] = useState(false);
    const [auto, setAuto] = useState(false);
    const [summary, setSummary] = useState<PerfSummary | null>(null);
    const [blockers, setBlockers] = useState<AttribRow[]>([]);
    const [byApp, setByApp] = useState<LongTaskAppRow[]>([]);
    const [exporting, setExporting] = useState(false);
    const [notice, setNotice] = useState("");

    useEffect(() => {
        setRunning(isPerfProbeRunning());
        setAuto(isPerfProbeAutoStart());
        setSummary(getPerfSummary());
        setBlockers(getTopBlockers(4));
        setByApp(getLongTaskByContext().slice(0, 6));
        const timer = window.setInterval(() => {
            setRunning(isPerfProbeRunning());
            setSummary(getPerfSummary());
            setBlockers(getTopBlockers(4));
            setByApp(getLongTaskByContext().slice(0, 6));
        }, 2000);
        return () => window.clearInterval(timer);
    }, []);

    const heapText = useMemo(() => {
        if (!summary || summary.lastHeap === null) return "不可用";
        const peak = summary.peakHeap !== null ? `（峰值 ${summary.peakHeap} MB）` : "";
        return `${summary.lastHeap} MB${peak}`;
    }, [summary]);

    const growthText = useMemo(() => {
        if (!summary || summary.heapGrowthMBPerHour === null) return "样本不足";
        const value = summary.heapGrowthMBPerHour;
        const sign = value > 0 ? "+" : "";
        return `${sign}${value} MB / 小时`;
    }, [summary]);

    const frameText = useMemo(() => {
        if (!summary || summary.foregroundFrameP95Median === null) return "样本不足";
        const peak = summary.peakFrameP95 !== null ? `（最差 ${summary.peakFrameP95} ms）` : "";
        return `${summary.foregroundFrameP95Median} ms${peak}`;
    }, [summary]);

    const handleToggle = () => {
        if (isPerfProbeRunning()) {
            stopPerfProbe();
            setRunning(false);
            setNotice("已停止采样，日志仍保留。");
        } else {
            startPerfProbe();
            setPerfProbeAutoStart(true);
            setAuto(true);
            setRunning(true);
            setNotice("已开始采样。可以放后台了。");
        }
        setSummary(getPerfSummary());
    };

    const handleToggleAuto = () => {
        const next = !auto;
        setPerfProbeAutoStart(next);
        setAuto(next);
        setNotice(next ? "重启 App 后会自动续记。" : "重启 App 后不再自动开始。");
    };

    const handleExport = async () => {
        setExporting(true);
        try {
            const payload = getPerfProbePayload();
            const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
            const blob = new Blob([JSON.stringify(payload, null, 2)], { type: "application/json" });
            await downloadFile(blob, `float-性能探针-${stamp}.json`, { suppressToast: true });
            setNotice("日志已导出到「下载」目录。");
        } catch (err) {
            setNotice(`导出失败：${err instanceof Error ? err.message : String(err)}`);
        } finally {
            setExporting(false);
        }
    };

    const handleClear = () => {
        clearPerfProbeData();
        setSummary(getPerfSummary());
        setBlockers(getTopBlockers(4));
        setByApp(getLongTaskByContext().slice(0, 6));
        setNotice("日志已清空。");
    };

    const intervalSeconds = Math.round(PERF_SAMPLE_INTERVAL_MS / 1000);

    return (
        <div className="flex flex-col gap-5 h-full">
            <p className="card-section-label m-0 mx-2">采样状态</p>

            <div className="g-card">
                <div className="flex items-start gap-3">
                    <Activity size={20} className="shrink-0 mt-0.5 text-[var(--c-icon-active)]" />
                    <div className="flex flex-col gap-2">
                        <span className="menu-label font-semibold">
                            {running ? "正在采样" : "未在采样"}
                        </span>
                        <span className="menu-desc ts-13 leading-relaxed !mt-0">
                            每 {intervalSeconds} 秒记一个点：JS 堆、帧间隔、长任务、当时所在界面，以及造成长任务的定时器。后台期间也照记。
                        </span>
                    </div>
                </div>

                <div className="ui-row-divider !mx-0" />

                <MetricRow label="样本数" value={summary ? `${summary.sampleCount} 个` : "0 个"} />
                <MetricRow label="当前堆" value={heapText} />
                <MetricRow label="堆增长" value={growthText} />
                <MetricRow label="前台帧 P95 中位" value={frameText} />
                <MetricRow
                    label="后台累计"
                    value={summary ? formatDuration(summary.totalBackgroundSeconds) : "0 秒"}
                />
                <MetricRow
                    label="长任务"
                    value={summary ? `${summary.longTasks} 次 · 累计 ${Math.round(summary.longTaskMs / 1000)} 秒` : "0 次"}
                />
            </div>

            <p className="card-section-label m-0 mx-2">谁在吃主线程</p>

            <div className="g-card">
                {blockers.length === 0 ? (
                    <span className="menu-desc ts-13 leading-relaxed !mt-0">
                        采样后这里会列出占用主线程最多的几个定时器。
                    </span>
                ) : (
                    blockers.map((row, index) => (
                        <div key={row.id} className={index > 0 ? "mt-3" : ""}>
                            <div className="flex items-center justify-between gap-3">
                                <span className="menu-label font-semibold truncate">{row.id}</span>
                                <span className="menu-desc !mt-0 shrink-0">
                                    {row.intervalMs === null
                                        ? "一次性"
                                        : row.intervalMs >= 1000
                                            ? `每 ${Math.round(row.intervalMs / 1000)} 秒`
                                            : `每 ${row.intervalMs} ms`}
                                </span>
                            </div>
                            <span className="menu-desc ts-13 !mt-0">
                                跑 {row.count} 次 · 均 {row.avgMs} ms · 单次最长 {row.maxMs} ms · 判为阻塞 {row.blockedMs} ms
                            </span>
                        </div>
                    ))
                )}
            </div>

            <p className="card-section-label m-0 mx-2">卡在哪个界面</p>

            <div className="g-card">
                {byApp.length === 0 ? (
                    <span className="menu-desc ts-13 leading-relaxed !mt-0">
                        采样后这里会按界面统计长任务，告诉你卡在聊天、桌面还是别的应用。
                    </span>
                ) : (
                    byApp.map((row, index) => (
                        <div key={row.app} className={index > 0 ? "mt-3" : ""}>
                            <div className="flex items-center justify-between gap-3">
                                <span className="menu-label font-semibold truncate">{row.app}</span>
                                <span className="menu-desc !mt-0 shrink-0">
                                    {row.count} 次 · {Math.round(row.totalMs / 100) / 10} 秒
                                </span>
                            </div>
                            <span className="menu-desc ts-13 !mt-0">
                                平均 {row.avgMs} ms 一次（只计 100 ms 以上）
                            </span>
                        </div>
                    ))
                )}
            </div>

            <div className="flex flex-col gap-2">
                <button className="g-card flex-row items-center gap-3" onClick={handleToggle}>
                    {running ? (
                        <Square size={20} className="shrink-0 text-[var(--c-icon-rose)]" />
                    ) : (
                        <Play size={20} className="shrink-0 text-[var(--c-icon-active)]" />
                    )}
                    <span className="menu-label flex-1 text-left">{running ? "停止采样" : "开始采样"}</span>
                </button>

                <button className="g-card flex-row items-center gap-3" onClick={handleExport} disabled={exporting}>
                    <Download size={20} className="shrink-0 text-[var(--c-icon-active)]" />
                    <span className="menu-label flex-1 text-left">{exporting ? "导出中…" : "导出日志"}</span>
                    <span className="menu-desc !mt-0">JSON</span>
                </button>

                <button className="g-card flex-row items-center gap-3" onClick={handleClear}>
                    <Trash2 size={20} className="shrink-0 text-rose-500" />
                    <span className="menu-label flex-1 text-left">清空日志</span>
                </button>
            </div>

            {notice ? (
                <p className="menu-desc ts-13 mx-2 !mt-0">{notice}</p>
            ) : null}

            <p className="card-section-label m-0 mx-2">怎么测</p>

            <div className="g-card">
                <span className="menu-desc ts-13 leading-relaxed !mt-0">
                    1. 点「开始采样」（如果显示「正在采样」就不用点）。
                    {"\n"}2. 正常用十几分钟：多滑聊天、切几个页面、打几个字。
                    {"\n"}3. 把 App 丢后台，放半小时以上，其间别清后台。
                    {"\n"}4. 回前台再正常用十分钟，留意哪一下发黏。
                    {"\n"}5. 点「导出日志」，把 JSON 发给阿砚。
                    {"\n"}6. 想对照就再来一次：清后台重进，用十分钟导第二份。
                </span>
            </div>

            <p className="card-section-label m-0 mx-2">重启续记</p>

            <button className="g-card flex-row items-center gap-3" onClick={handleToggleAuto}>
                <span className="menu-label flex-1 text-left">重开 App 后自动续记</span>
                <span className="menu-desc !mt-0">{auto ? "已开启" : "未开启"}</span>
            </button>

            <p className="menu-desc ts-13 mx-2 !mt-0">
                探针只在本地记录，不上传任何数据；关掉开关即彻底停止。
            </p>
        </div>
    );
}
