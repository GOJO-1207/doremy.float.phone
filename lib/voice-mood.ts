// lib/voice-mood.ts — 通话「语气速写」（一级耳朵）
//
// 目的：转写只把「说了什么」送到模型那边，语气、哭腔、笑声、背景声全丢了。
// 这里在录音松手后多做一件事：先在本机把音频算成一组客观量（音量、停顿、语速、
// 频谱亮度），再（可选）把重采样后的 16k 单声道 WAV 交给一个能「听懂声音」的模型，
// 让它只从固定词表里挑标签。最后合成一句旁注，随消息一起进上下文。
//
// 三条原则：
// 1. 客观量是地基。模型没配、超时、报错，都只降级成「只有客观量」，绝不影响转写与通话。
// 2. 只报确定的。词表外的、含糊的一律不写，宁可不提，也不让角色凭空说「你在哭」。
// 3. 旁注是「观察」不是「诊断」。措辞用「声音发闷、带鼻音」，不用「你在哭」。

import type { VoiceApiConfig } from "./settings-types";

/** 语气词表：只允许这些词进旁注，避免模型自由发挥写成小作文。 */
export const VOICE_MOOD_TAGS = [
    "笑",
    "哭腔",
    "哽咽",
    "叹气",
    "压低声音",
    "气声",
    "鼻音重",
    "语速偏快",
    "语速偏慢",
    "停顿多",
    "背景有人说话",
    "背景有电视声",
    "背景嘈杂",
    "背景安静",
] as const;

export type VoiceFeatures = {
    /** 有声帧占比 0–1 */
    voicedRatio: number;
    /** 中位音量（dBFS，负值） */
    loudnessDb: number;
    /** 停顿次数（≥300ms 的静音段） */
    pauseCount: number;
    /** 最长停顿（毫秒） */
    longestPauseMs: number;
    /** 基频中位数（Hz），取不到为 0 */
    pitchMedian: number;
    /** 基频标准差（Hz） */
    pitchStd: number;
    /** 过零率（越高越「亮」，越低越「闷」） */
    zcr: number;
    /** 突发峰值次数（笑声/吸气/拍桌这类能量尖峰） */
    burstCount: number;
};

export type VoiceMoodConfig = {
    baseUrl: string;
    apiKey: string;
    model: string;
};

const MOOD_TIMEOUT_MS = 12_000;
/** 旁注上限，太长会把上下文挤满 */
const NOTE_MAX_CHARS = 48;

export function toVoiceMoodConfig(config: VoiceApiConfig | undefined | null): VoiceMoodConfig | null {
    if (!config) return null;
    if (!config.apiKey?.trim()) return null;
    const model = config.moodModel?.trim();
    if (!model) return null;
    return {
        baseUrl: (config.baseUrl || "https://api.openai.com/v1").trim().replace(/\/+$/, ""),
        apiKey: config.apiKey.trim(),
        model,
    };
}

/**
 * 分析一段录音，返回可直接塞进上下文的旁注（不带括号）。
 * 任何一步失败都返回已拿到的部分；全都拿不到返回空串。
 */
export async function describeVoiceMood(blob: Blob, config: VoiceMoodConfig | null): Promise<string> {
    const audio = await decodeMono16k(blob).catch(() => null);
    if (!audio) return "";
    const features = extractFeatures(audio.samples, audio.sampleRate);
    const base = featuresNote(features);
    if (!config) return base;

    const tags = await callAudioModel(audio, features, config).catch(() => null);
    const merged = mergeNotes(base, tags ?? "");
    return merged;
}

/** 供设置页说明用：当前配置下语气识别是否生效。 */
export function isVoiceMoodEnabled(config: VoiceApiConfig | undefined | null): boolean {
    return toVoiceMoodConfig(config) !== null;
}

// ── 音频解码与重采样 ────────────────────────────────

type MonoAudio = { samples: Float32Array; sampleRate: number };

const TARGET_RATE = 16_000;

async function decodeMono16k(blob: Blob): Promise<MonoAudio> {
    const Ctx = window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!Ctx) throw new Error("no AudioContext");
    const buffer = await blob.arrayBuffer();
    const ctx = new Ctx();
    try {
        const decoded = await ctx.decodeAudioData(buffer.slice(0));
        const mono = downmix(decoded);
        const resampled = resampleLinear(mono, decoded.sampleRate, TARGET_RATE);
        return { samples: resampled, sampleRate: TARGET_RATE };
    } finally {
        void ctx.close().catch(() => undefined);
    }
}

function downmix(buffer: AudioBuffer): Float32Array {
    const channels = buffer.numberOfChannels;
    const length = buffer.length;
    if (channels <= 1) return buffer.getChannelData(0).slice();
    const out = new Float32Array(length);
    for (let c = 0; c < channels; c++) {
        const data = buffer.getChannelData(c);
        for (let i = 0; i < length; i++) out[i] += data[i] / channels;
    }
    return out;
}

/** 线性重采样：语音识别/情绪判断用不着高阶滤波器，够用且快。 */
function resampleLinear(input: Float32Array, from: number, to: number): Float32Array {
    if (from === to) return input;
    const ratio = from / to;
    const length = Math.max(1, Math.floor(input.length / ratio));
    const out = new Float32Array(length);
    for (let i = 0; i < length; i++) {
        const pos = i * ratio;
        const left = Math.floor(pos);
        const right = Math.min(left + 1, input.length - 1);
        const frac = pos - left;
        out[i] = input[left] * (1 - frac) + input[right] * frac;
    }
    return out;
}

// ── 客观量 ─────────────────────────────────────────

const FRAME = 400; // 25ms @16k
const HOP = 160;   // 10ms

function extractFeatures(samples: Float32Array, sampleRate: number): VoiceFeatures {
    const frames = Math.max(1, Math.floor((samples.length - FRAME) / HOP) + 1);
    const rms = new Float32Array(frames);
    const zcr = new Float32Array(frames);
    for (let f = 0; f < frames; f++) {
        const start = f * HOP;
        let sum = 0;
        let crossings = 0;
        let prev = samples[start] || 0;
        for (let i = 0; i < FRAME; i++) {
            const s = samples[start + i] || 0;
            sum += s * s;
            if ((s >= 0) !== (prev >= 0)) crossings++;
            prev = s;
        }
        rms[f] = Math.sqrt(sum / FRAME);
        zcr[f] = crossings / FRAME;
    }

    const sorted = Array.from(rms).sort((a, b) => a - b);
    const floor = sorted[Math.floor(sorted.length * 0.1)] || 0;
    const threshold = Math.max(floor * 2.5, 0.004);
    const voicedFlags: boolean[] = Array.from(rms, value => value > threshold);
    const voicedCount = voicedFlags.filter(Boolean).length;
    const voicedRatio = frames > 0 ? voicedCount / frames : 0;

    // 停顿：有声区间内连续 ≥300ms 的静音段
    let pauseCount = 0;
    let longestPauseMs = 0;
    let runStart = -1;
    for (let f = 0; f < frames; f++) {
        if (!voicedFlags[f]) {
            if (runStart < 0) runStart = f;
        } else if (runStart >= 0) {
            const ms = (f - runStart) * HOP / sampleRate * 1000;
            if (ms >= 300) {
                pauseCount++;
                if (ms > longestPauseMs) longestPauseMs = ms;
            }
            runStart = -1;
        }
    }

    const voicedRms = Array.from(rms).filter((_, i) => voicedFlags[i]).sort((a, b) => a - b);
    const medianRms = voicedRms.length ? voicedRms[Math.floor(voicedRms.length / 2)] : 0;
    const loudnessDb = medianRms > 0 ? 20 * Math.log10(medianRms) : -100;

    // 突发：比标准音量高 3 倍以上的帧簇（笑、吸气、拍东西）
    let burstCount = 0;
    let inBurst = false;
    for (let f = 0; f < frames; f++) {
        const loud = medianRms > 0 && rms[f] > medianRms * 3;
        if (loud && !inBurst) burstCount++;
        if (!loud) inBurst = false;
        else inBurst = true;
    }

    // 基频：自相关，只在有声帧上算
    const pitches: number[] = [];
    for (let f = 0; f < frames; f++) {
        if (!voicedFlags[f] || rms[f] < threshold) continue;
        const start = f * HOP;
        const pitch = estimatePitch(samples.subarray(start, Math.min(start + 1024, samples.length)), sampleRate);
        if (pitch > 0) pitches.push(pitch);
    }
    const pitchMedian = pitches.length ? median(pitches) : 0;
    const pitchStd = pitches.length ? Math.sqrt(pitches.reduce((acc, v) => acc + (v - pitchMedian) ** 2, 0) / pitches.length) : 0;

    const voicedZcr = Array.from(zcr).filter((_, i) => voicedFlags[i]);
    const zcrMean = voicedZcr.length ? voicedZcr.reduce((a, b) => a + b, 0) / voicedZcr.length : 0;

    return {
        voicedRatio,
        loudnessDb,
        pauseCount,
        longestPauseMs,
        pitchMedian,
        pitchStd,
        zcr: zcrMean,
        burstCount,
    };
}

/** 自相关估基频，70–400Hz；置信度不够返回 0。 */
function estimatePitch(frame: Float32Array, sampleRate: number): number {
    const minLag = Math.floor(sampleRate / 400);
    const maxLag = Math.floor(sampleRate / 70);
    if (frame.length <= maxLag + 1) return 0;

    let bestLag = 0;
    let bestScore = 0;
    for (let lag = minLag; lag <= maxLag; lag++) {
        let sum = 0;
        let norm = 0;
        for (let i = 0; i < frame.length - lag; i++) {
            sum += frame[i] * frame[i + lag];
            norm += frame[i] * frame[i];
        }
        if (norm <= 0) continue;
        const score = sum / norm;
        if (score > bestScore) {
            bestScore = score;
            bestLag = lag;
        }
    }
    if (bestScore < 0.3 || bestLag === 0) return 0;
    return sampleRate / bestLag;
}

function median(values: number[]): number {
    const sorted = [...values].sort((a, b) => a - b);
    const mid = Math.floor(sorted.length / 2);
    return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

// ── 客观量 → 人话 ──────────────────────────────────

/**
 * 客观量 → 人话。
 *
 * 刻意不判「声音闷不闷」：那属于音色判断，纯靠过零率/能量比会把正常女声误判成鼻音，
 * 而误判比漏判更伤——角色会对着没哭的人说「你鼻音很重」。音色交给音频模型，
 * 这一层只报能稳定量出来的东西：音量、停顿、语速、音调起伏、突发响。
 */
function featuresNote(features: VoiceFeatures): string {
    const parts: string[] = [];
    if (features.loudnessDb < -38) parts.push("音量偏小");
    else if (features.loudnessDb > -12) parts.push("音量偏大");
    if (features.voicedRatio > 0 && features.voicedRatio < 0.45) parts.push("停顿多");
    if (features.pauseCount >= 2 && features.longestPauseMs >= 700) parts.push("有明显停顿");
    if (features.burstCount >= 3) parts.push("有几次突然的响声");
    if (features.pitchStd > 60) parts.push("音调起伏大");
    return parts.join("、");
}

// ── 音频模型 ───────────────────────────────────────

const MOOD_PROMPT = [
    "你在听一段手机通话里的用户语音，任务是给这段声音打「语气标签」。",
    "只能从下面的词表里选，最多 4 个，用中文逗号分隔，不要解释、不要句子、不要标点之外的任何内容：",
    VOICE_MOOD_TAGS.join("、"),
    "规则：",
    "1. 只在明显时选。听不出来就输出空字符串，宁缺毋滥。",
    "2. 「鼻音重」与「哭腔」只描述声音特征，不要推断对方在哭；拿不准就不要选「哭腔」。",
    "3. 背景声只在确实能听见时选（有人说话 / 电视声 / 嘈杂 / 安静）。",
    "4. 不要输出词表以外的词。",
].join("\n");

async function callAudioModel(audio: MonoAudio, features: VoiceFeatures, config: VoiceMoodConfig): Promise<string> {
    const wav = encodeWav16(audio.samples, audio.sampleRate);
    const base64 = bytesToBase64(wav);
    const hint = featuresNote(features);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), MOOD_TIMEOUT_MS);
    try {
        const res = await fetch(`${config.baseUrl}/chat/completions`, {
            method: "POST",
            headers: {
                "Content-Type": "application/json",
                Authorization: `Bearer ${config.apiKey}`,
            },
            signal: controller.signal,
            body: JSON.stringify({
                model: config.model,
                temperature: 0,
                max_tokens: 60,
                messages: [{
                    role: "user",
                    content: [
                        { type: "text", text: hint ? `${MOOD_PROMPT}\n（本机测到的客观量：${hint}）` : MOOD_PROMPT },
                        { type: "input_audio", input_audio: { data: base64, format: "wav" } },
                    ],
                }],
            }),
        });
        if (!res.ok) return "";
        const data = await res.json() as { choices?: { message?: { content?: unknown } }[] };
        const raw = data.choices?.[0]?.message?.content;
        const text = typeof raw === "string" ? raw : "";
        return sanitizeTags(text);
    } finally {
        clearTimeout(timer);
    }
}

/** 只保留词表里的标签，去掉模型可能加的解释与标点。 */
function sanitizeTags(text: string): string {
    if (!text) return "";
    const allowed = new Set<string>(VOICE_MOOD_TAGS as readonly string[]);
    const picked: string[] = [];
    for (const chunk of text.split(/[，,、\s\n]+/)) {
        const tag = chunk.replace(/[。.!！?？「」“”"'*`]/g, "").trim();
        if (!tag) continue;
        if (!allowed.has(tag)) continue;
        if (picked.includes(tag)) continue;
        picked.push(tag);
        if (picked.length >= 4) break;
    }
    return picked.join("、");
}

function mergeNotes(base: string, tags: string): string {
    const pieces = [base, tags].map(item => item.trim()).filter(Boolean);
    const note = pieces.join("，");
    return note.length > NOTE_MAX_CHARS ? `${note.slice(0, NOTE_MAX_CHARS)}…` : note;
}

// ── WAV 编码（给模型用）─────────────────────────────

function encodeWav16(samples: Float32Array, sampleRate: number): Uint8Array {
    const bytes = new Uint8Array(44 + samples.length * 2);
    const view = new DataView(bytes.buffer);
    const writeAscii = (offset: number, text: string) => {
        for (let i = 0; i < text.length; i++) view.setUint8(offset + i, text.charCodeAt(i));
    };
    writeAscii(0, "RIFF");
    view.setUint32(4, 36 + samples.length * 2, true);
    writeAscii(8, "WAVE");
    writeAscii(12, "fmt ");
    view.setUint32(16, 16, true);
    view.setUint16(20, 1, true);
    view.setUint16(22, 1, true);
    view.setUint32(24, sampleRate, true);
    view.setUint32(28, sampleRate * 2, true);
    view.setUint16(32, 2, true);
    view.setUint16(34, 16, true);
    writeAscii(36, "data");
    view.setUint32(40, samples.length * 2, true);
    let offset = 44;
    for (let i = 0; i < samples.length; i++) {
        const clamped = Math.max(-1, Math.min(1, samples[i]));
        view.setInt16(offset, clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff, true);
        offset += 2;
    }
    return bytes;
}

function bytesToBase64(bytes: Uint8Array): string {
    let binary = "";
    const chunk = 0x8000;
    for (let i = 0; i < bytes.length; i += chunk) {
        binary += String.fromCharCode.apply(null, Array.from(bytes.subarray(i, i + chunk)) as unknown as number[]);
    }
    return btoa(binary);
}
