// 工坊发图前的统一转码
//
// 为什么非做不可：多模态接口只认 png/jpeg/webp，而 iPhone 相册默认给的是 HEIC。
// 浏览器能把它读成 data URL、模型读不了，于是整个请求被拒：
//   API Error 400 · messages[N].content[1]: Unsupported image_url format
// 一张坏图足够让这个会话再也发不出消息，所以进来什么都先 canvas 重绘成 JPEG。
//
// 顺带解决体积：相机直出 4MB 的图 base64 之后会更大，重编码后通常只剩几百 KB。
// 长截图（长宽比大）放宽尺寸上限，代码、报错截图一缩就糊得没法看了。

export const QA_VISION_MAX_SIDE = 2048;
export const QA_VISION_MAX_LONG_SIDE = 8000;
/** 长宽比达到这个值就按「长截图」处理，不按普通照片缩边 */
const QA_VISION_LONG_RATIO = 2.5;
/** 单张重编码后的目标体积（字节） */
export const QA_VISION_MAX_BYTES = 4 * 1024 * 1024;

const JPEG_QUALITIES = [0.88, 0.78, 0.66];
const MIN_SCALE = 0.35;

/**
 * 只放行真正能被多模态接口接受的图片地址。
 *
 * 这里刻意用白名单而不是 `/^data:image\//`：HEIC 的 data URL 也长得像合法图片，
 * 宽泛放过等于没拦。历史消息里可能残留这种引用，原样塞进请求会让整个请求被拒：
 *   API Error 400 · messages[N].content[1]: Unsupported image_url format
 * 返回归一化后的地址，不可用返回空串。
 */
const USABLE_DATA_IMAGE_RE = /^data:image\/(?:png|jpe?g|webp|gif);base64,/i;
const USABLE_IMAGE_URL_RE = /^https?:\/\//i;

export function usableVisionImageUrl(value: unknown): string {
    const url = typeof value === "string" ? value.trim() : "";
    if (!url) return "";
    return USABLE_DATA_IMAGE_RE.test(url) || USABLE_IMAGE_URL_RE.test(url) ? url : "";
}

/** 把一条消息带的图片拆成「能发」和「只能降级成文字」两堆，供组装请求时使用 */
export function splitVisionImages(images: readonly string[] | undefined): {
    usable: string[];
    droppedCount: number;
} {
    const list = images ?? [];
    const usable = list.map(usableVisionImageUrl).filter((url) => Boolean(url));
    return { usable, droppedCount: list.length - usable.length };
}

export type VisionImageResult =
    | { ok: true; dataUrl: string }
    | { ok: false; reason: "decode" | "encode" };

function computeTargetSize(width: number, height: number): { width: number; height: number } {
    const longSide = Math.max(width, height);
    const shortSide = Math.min(width, height);
    const isLongShot = shortSide > 0 && longSide / shortSide >= QA_VISION_LONG_RATIO;
    const cap = isLongShot ? QA_VISION_MAX_LONG_SIDE : QA_VISION_MAX_SIDE;
    if (longSide <= cap) return { width, height };
    const scale = cap / longSide;
    return {
        width: Math.max(1, Math.round(width * scale)),
        height: Math.max(1, Math.round(height * scale)),
    };
}

type DecodedImage = {
    source: CanvasImageSource;
    width: number;
    height: number;
};

/** 解码失败就是格式不支持（HEIC 在安卓 WebView 里必然走到这里） */
async function decodeImage(blob: Blob): Promise<DecodedImage | null> {
    if (typeof createImageBitmap === "function") {
        try {
            const bitmap = await createImageBitmap(blob);
            if (bitmap.width && bitmap.height) {
                return { source: bitmap, width: bitmap.width, height: bitmap.height };
            }
        } catch {
            // 落到 <img> 再试一次
        }
    }
    if (typeof document === "undefined" || typeof Image === "undefined") return null;
    const objectUrl = typeof URL !== "undefined" && URL.createObjectURL ? URL.createObjectURL(blob) : "";
    if (!objectUrl) return null;
    try {
        const image = await new Promise<HTMLImageElement | null>((resolve) => {
            const el = new Image();
            el.onload = () => resolve(el);
            el.onerror = () => resolve(null);
            el.src = objectUrl;
        });
        if (!image) return null;
        const width = image.naturalWidth || image.width;
        const height = image.naturalHeight || image.height;
        if (!width || !height) return null;
        return { source: image, width, height };
    } finally {
        try { URL.revokeObjectURL(objectUrl); } catch { /* 已经解码进内存，撤销不影响绘制 */ }
    }
}

/**
 * 把任意图片文件转成可直接塞进 `image_url` 的 JPEG data URL。
 * 解不开（HEIC 等）返回 decode，编码失败返回 encode，两种情况调用方都该提示用户换图。
 */
export async function fileToVisionDataUrl(file: Blob): Promise<VisionImageResult> {
    const decoded = await decodeImage(file);
    if (!decoded) return { ok: false, reason: "decode" };
    if (typeof document === "undefined") return { ok: false, reason: "encode" };

    const target = computeTargetSize(decoded.width, decoded.height);
    let scale = 1;
    let fallback = "";

    for (let attempt = 0; attempt < 5; attempt += 1) {
        const width = Math.max(1, Math.round(target.width * scale));
        const height = Math.max(1, Math.round(target.height * scale));
        const canvas = document.createElement("canvas");
        canvas.width = width;
        canvas.height = height;
        const context = canvas.getContext("2d");
        if (!context) return { ok: false, reason: "encode" };
        // JPEG 不支持透明：先铺白底，否则 PNG 透明区会变成黑块
        context.fillStyle = "#ffffff";
        context.fillRect(0, 0, width, height);
        context.drawImage(decoded.source, 0, 0, width, height);

        for (const quality of JPEG_QUALITIES) {
            let url = "";
            try {
                url = canvas.toDataURL("image/jpeg", quality);
            } catch {
                url = "";
            }
            if (!url.startsWith("data:image/jpeg")) continue;
            fallback = url;
            // base64 长度 × 3/4 约等于原始字节数
            if (url.length * 0.75 <= QA_VISION_MAX_BYTES) return { ok: true, dataUrl: url };
        }

        if (scale <= MIN_SCALE) break;
        scale = Math.max(MIN_SCALE, scale * 0.75);
    }

    // 压到最小还是超目标体积：只要编码出来了就交出去，让上游自己判，
    // 总比本地直接拒绝、用户什么都发不了强。
    return fallback ? { ok: true, dataUrl: fallback } : { ok: false, reason: "encode" };
}
