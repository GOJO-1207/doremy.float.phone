// 探针上下文：长任务发生时，记下"当时在哪个界面、离上次操作多久、DOM 多大"。
// 只读 DOM，不改业务状态；未启用探针时不产生任何开销。

type InteractionTracker = {
    lastInteractionAt: number;
    installed: boolean;
    detach: (() => void) | null;
};

const tracker: InteractionTracker = {
    lastInteractionAt: 0,
    installed: false,
    detach: null,
};

const INTERACTION_EVENTS = ["pointerdown", "keydown", "touchstart", "wheel"] as const;

/**
 * 记录最近一次用户交互时刻。幂等，重复调用不会重复绑定。
 * 长任务归因需要它来区分"用户操作引起的"和"后台自己跑的"。
 */
export function installInteractionTracking(): void {
    if (tracker.installed || typeof window === "undefined") return;
    const mark = () => {
        tracker.lastInteractionAt = Date.now();
    };
    for (const name of INTERACTION_EVENTS) {
        window.addEventListener(name, mark, { passive: true, capture: true });
    }
    tracker.installed = true;
    tracker.detach = () => {
        for (const name of INTERACTION_EVENTS) {
            window.removeEventListener(name, mark, { capture: true });
        }
        tracker.installed = false;
        tracker.detach = null;
    };
}

export function uninstallInteractionTracking(): void {
    tracker.detach?.();
    tracker.lastInteractionAt = 0;
}

/** 应用根元素类名 → 中文名。未知应用直接显示去掉 -app 的原始名。 */
const APP_LABELS: Record<string, string> = {
    "chat-app": "聊天",
    "settings-app": "设置",
    "moments-app": "朋友圈",
    "diary-app": "手记",
    "music-app": "音乐",
    "calendar-app": "日历",
    "checkphone-app": "查手机",
    "shopping-app": "购物",
    "reading-app": "阅读",
    "presence-app": "在场",
    "story-app": "剧情",
    "game-app": "游戏",
    "appstore-app": "应用市场",
    "xiaohongshu-app": "小红书",
    "habitat-app": "栖所",
};

function labelForClass(cls: string): string {
    const first = cls.trim().split(/\s+/)[0] ?? "";
    if (!first) return "";
    const mapped = APP_LABELS[first];
    if (mapped) return mapped;
    return first.replace(/-app$/, "");
}

/**
 * 当前前台应用名。优先看 `.phone-app-pane` 下第一个有尺寸的应用根；
 * 没有可显示的应用时说明停在桌面。
 */
export function readForegroundApp(): string {
    if (typeof document === "undefined") return "unknown";

    const pane = document.querySelector<HTMLElement>(".phone-app-pane");
    if (pane) {
        for (const child of Array.from(pane.children)) {
            const el = child as HTMLElement;
            const rect = el.getBoundingClientRect();
            if (rect.width < 8 || rect.height < 8) continue;
            const cls = typeof el.className === "string" ? el.className : "";
            const label = labelForClass(cls);
            if (label) return label.slice(0, 12);
        }
        return "桌面";
    }

    // 老壳子没有 phone-app-pane 时的回退：找可见的 mini-app 窗口
    const windows = document.querySelectorAll<HTMLElement>(".mini-app-window");
    for (const win of windows) {
        const rect = win.getBoundingClientRect();
        if (rect.width < 8 || rect.height < 8) continue;
        const title = win.querySelector(".mini-app-title")?.textContent?.trim();
        return title ? title.slice(0, 12) : "窗口";
    }
    return "桌面";
}

function readNodeCount(): number {
    if (typeof document === "undefined") return 0;
    return document.getElementsByTagName("*").length;
}

// 读界面名要调 getBoundingClientRect，会强制一次布局。长任务本身已经是卡顿现场，
// 再叠加布局测量会让数字虚高，所以缓存 500ms：界面切换远没那么频繁。
let cachedApp = "";
let cachedAppAt = 0;

export function readForegroundAppCached(now = Date.now()): string {
    if (cachedApp && now - cachedAppAt < 500) return cachedApp;
    cachedApp = readForegroundApp();
    cachedAppAt = now;
    return cachedApp;
}

function formatSince(ms: number): string {
    if (ms <= 0) return "无交互";
    if (ms < 1000) return `${ms}ms`;
    const sec = Math.round(ms / 1000);
    if (sec < 60) return `${sec}s`;
    const min = Math.round(sec / 60);
    return `${min}min`;
}

export type LongTaskContext = {
    /** 前台应用名，桌面时固定为"桌面" */
    app: string;
    /** 距最近一次用户交互的毫秒数；从未交互为 null */
    sinceInteractionMs: number | null;
    /** document 元素节点数，用来判断是否处在超大列表里 */
    nodes: number;
    /** 拼进事件 detail 的短标签，如 "聊天·3s·4210节" */
    label: string;
};

export function snapshotLongTaskContext(now = Date.now()): LongTaskContext {
    const app = readForegroundAppCached(now);
    const sinceInteractionMs = tracker.lastInteractionAt > 0 ? Math.max(0, now - tracker.lastInteractionAt) : null;
    const nodes = readNodeCount();
    const sinceLabel = sinceInteractionMs === null ? "无交互" : `交互后${formatSince(sinceInteractionMs)}`;
    return {
        app,
        sinceInteractionMs,
        nodes,
        label: `${app}·${sinceLabel}·${nodes}节`,
    };
}
