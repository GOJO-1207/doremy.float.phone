"use client";

// 性能探针的启动钩子：挂在根 layout 上常驻，
// 只在用户于「设置 → 性能探针」里开启过自动启动时才真正跑。
// 目的是让探针能跨过一次 App 重启继续记录——「清后台再进」正是要观察的对照点。

import { useEffect } from "react";

import { installPerfProbeListeners, isPerfProbeAutoStart, startPerfProbe } from "@/lib/perf-probe";

export function PerfProbeBoot() {
    useEffect(() => {
        const uninstall = installPerfProbeListeners();
        if (isPerfProbeAutoStart()) {
            startPerfProbe({ auto: true });
        }
        return uninstall;
    }, []);

    return null;
}
