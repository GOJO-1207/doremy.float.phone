/**
 * 流式请求断流看门狗。
 *
 * 解决的场景：中转站「连接还在、但一个字节都不回」。原来的 500 秒总时长闸
 * 只能兜底，用户要盯着「正在生成」等 8 分钟才报错，也分不清是中转没回应、
 * 是模型太慢、还是网络断了。
 *
 * 两道闸并存：
 *  - 断流闸 idleMs：每收到一块数据就 touch() 续命，连续 idleMs 没动静即判死；
 *  - 总闸 totalMs：硬上限，慢而不断也会到点收口。
 * 任一触发都走同一个 AbortController，fetch / reader 自然抛 AbortError，
 * 调用方用 idleTimedOut 区分「断流」和「超时」两种提示。
 */

export type StreamIdleWatchdogOptions = {
    /** 总时长硬上限（毫秒） */
    totalMs: number;
    /** 连续多久收不到任何字节判死（毫秒） */
    idleMs: number;
    /** 外部取消信号（用户主动停止），透传，不计为超时 */
    signal?: AbortSignal | null;
};

export class StreamIdleWatchdog {
    /** 传给 fetch 的信号 */
    readonly signal: AbortSignal;
    /** 断流闸先到点：连上了但不回数据 */
    idleTimedOut = false;
    /** 任一内部计时器到点（区别于外部取消） */
    timedOut = false;
    /** 到点原因，用于拼错误提示 */
    abortReason: Error | null = null;
    readonly idleMs: number;
    readonly totalMs: number;

    private readonly controller = new AbortController();
    private idleTimer: ReturnType<typeof setTimeout> | null = null;
    private totalTimer: ReturnType<typeof setTimeout> | null = null;
    private disposed = false;
    private detachExternal: (() => void) | null = null;

    constructor(options: StreamIdleWatchdogOptions) {
        this.idleMs = options.idleMs;
        this.totalMs = options.totalMs;
        this.signal = this.controller.signal;

        const external = options.signal;
        if (external) {
            if (external.aborted) {
                // 不带 reason：保持 AbortError 语义，调用方据此区分「主动取消」
                this.controller.abort();
                this.disposed = true;
                return;
            }
            const onAbort = () => this.controller.abort();
            external.addEventListener("abort", onAbort, { once: true });
            this.detachExternal = () => external.removeEventListener("abort", onAbort);
        }

        this.armIdle();
        this.totalTimer = setTimeout(() => {
            this.fail(this.totalMs, false);
        }, this.totalMs);
    }

    /** 收到任意字节调用；重开断流闸 */
    touch(): void {
        if (this.disposed || this.controller.signal.aborted) return;
        this.armIdle();
    }

    /** 结束后必须调用，清掉两个计时器和外部监听 */
    dispose(): void {
        if (this.disposed) return;
        this.disposed = true;
        if (this.idleTimer) clearTimeout(this.idleTimer);
        if (this.totalTimer) clearTimeout(this.totalTimer);
        this.idleTimer = null;
        this.totalTimer = null;
        this.detachExternal?.();
        this.detachExternal = null;
    }

    private armIdle(): void {
        if (this.idleTimer) clearTimeout(this.idleTimer);
        this.idleTimer = setTimeout(() => {
            this.fail(this.idleMs, true);
        }, this.idleMs);
    }

    private fail(ms: number, idle: boolean): void {
        if (this.disposed || this.controller.signal.aborted) return;
        this.timedOut = true;
        this.idleTimedOut = idle;
        const seconds = Math.round(ms / 1000);
        this.abortReason = new Error(
            idle
                ? `${seconds} 秒没有收到任何数据，流式回复中断`
                : `流式回复超过总时长上限（${seconds} 秒）`,
        );
        // 故意不传 reason：fetch 才会抛标准的 AbortError（传 reason 会抛 reason 本身，
        // 调用方按 DOMException.name 分类的逻辑就接不到了）
        this.controller.abort();
    }
}
