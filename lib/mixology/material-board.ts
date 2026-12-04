// lib/mixology/material-board.ts
// 独家特调 · 材料常驻板。
//
// 为什么需要：小卷每次说话只看最近 40 条历史（mascot-engine 的 slice(-40)），
// 材料正文动辄两三千字，一旦滑出窗口模型就"忘了"，只能再调一次「读取材料」，
// 读一次就是一轮完整请求。常驻板把材料正文挪出历史、每轮塞进系统提示词，
// 既不占历史窗口，也不会因为聊久了被挤掉。
//
// 板里只存 id，正文在拼提示词时现读现渲染（同一份 describeMixMaterial），
// 所以用户在酒柜界面手改了材料，下一轮提示词就是新的，不会读到旧快照。
//
// 预算按字符算，不是按件数：常驻内容每轮都要付费，塞太多反而更贵。

import type { MixMaterial } from "./types";
import { getMixMaterial, listMixBuiltins } from "./storage";
import { describeMixMaterial, isSealedMaterial } from "./material-text";

/** 常驻板总预算（字符）。超了按最久没碰过的淘汰。 */
export const MIX_BOARD_BUDGET_CHARS = 14_000;
/** 件数上限，防止很多小材料把提示词切成碎片 */
export const MIX_BOARD_MAX_ENTRIES = 12;

type BoardEntry = {
    id: string;
    pinnedAt: number;
    touchedAt: number;
};

let entries: BoardEntry[] = [];
let currentSession = "";

function resolveMaterial(id: string): MixMaterial | null {
    return getMixMaterial(id) || listMixBuiltins().find((m) => m.id === id) || null;
}

function renderEntryBody(entry: BoardEntry): string {
    const material = resolveMaterial(entry.id);
    // 材料被删了/找不到了：不渲染，pin 自然失效
    return material ? describeMixMaterial(material) : "";
}

function totalChars(): number {
    return entries.reduce((sum, entry) => sum + renderEntryBody(entry).length, 0);
}

/** 切小卷会话时清空：材料是按会话装配的，别把上一轮的活儿带进新会话 */
export function setMixBoardSession(sessionId: string | null): void {
    const key = sessionId || "";
    if (key === currentSession) return;
    currentSession = key;
    entries = [];
}

/** 钉入一件材料。已在板上则只刷新时间（并挪回"最近用过"）。 */
export function pinMixMaterial(id: string): { ok: boolean; reason?: string; evicted: string[] } {
    if (!id) return { ok: false, reason: "没有材料 id", evicted: [] };
    const material = resolveMaterial(id);
    if (!material) return { ok: false, reason: `没有 id 为 ${id} 的材料`, evicted: [] };
    if (isSealedMaterial(material)) return { ok: false, reason: "导入的他人角色卡正文封存，不能常驻", evicted: [] };

    const now = Date.now();
    const existing = entries.find((entry) => entry.id === id);
    if (existing) {
        existing.touchedAt = now;
        return { ok: true, evicted: [] };
    }
    entries.push({ id, pinnedAt: now, touchedAt: now });
    return { ok: true, evicted: evictOverBudget(id) };
}

export function unpinMixMaterial(id: string): void {
    entries = entries.filter((entry) => entry.id !== id);
}

export function isMixMaterialPinned(id: string): boolean {
    return entries.some((entry) => entry.id === id);
}

export function touchPinnedMixMaterial(id: string): void {
    const entry = entries.find((item) => item.id === id);
    if (entry) entry.touchedAt = Date.now();
}

export function clearMixMaterialBoard(): void {
    entries = [];
}

export function listPinnedMixMaterialIds(): string[] {
    return entries.map((entry) => entry.id);
}

/** 超出预算/件数时，按最久没碰过的淘汰；刚钉进来的那件不淘汰。 */
function evictOverBudget(keepId: string): string[] {
    const evicted: string[] = [];
    const dropOldest = () => {
        const candidates = entries.filter((entry) => entry.id !== keepId);
        if (!candidates.length) return false;
        candidates.sort((a, b) => a.touchedAt - b.touchedAt);
        const victim = candidates[0];
        entries = entries.filter((entry) => entry.id !== victim.id);
        evicted.push(victim.id);
        return true;
    };
    while (entries.length > MIX_BOARD_MAX_ENTRIES && dropOldest()) { /* 继续挤 */ }
    while (entries.length > 1 && totalChars() > MIX_BOARD_BUDGET_CHARS && dropOldest()) { /* 继续挤 */ }
    return evicted;
}

export type MixBoardStats = { count: number; chars: number; budget: number; maxEntries: number };

export function getMixBoardStats(): MixBoardStats {
    return {
        count: entries.length,
        chars: totalChars(),
        budget: MIX_BOARD_BUDGET_CHARS,
        maxEntries: MIX_BOARD_MAX_ENTRIES,
    };
}

/** 拼进系统提示词的整块文本；板上没东西时返回空串（调用方按需拼接） */
export function buildMixMaterialBoardPrompt(): string {
    const stats = getMixBoardStats();
    if (stats.count === 0) return "";
    const blocks: string[] = [];
    for (const entry of [...entries].sort((a, b) => a.pinnedAt - b.pinnedAt)) {
        const body = renderEntryBody(entry);
        if (body) blocks.push(body);
    }
    if (blocks.length === 0) return "";
    return [
        "===== 常驻板（这些材料的正文就在本轮提示词里，不用再「读取材料」）=====",
        `共 ${blocks.length} 件 / 约 ${stats.chars} 字（上限 ${stats.budget} 字；再钉新材料时会把最久没碰过的移出）`,
        "",
        blocks.join("\n\n———\n\n"),
        "",
        "要改它们直接用「更新材料」：传 id + 要改的字段名，不必先读正文。",
    ].join("\n");
}

/** 「读取材料」命中常驻板时的短提醒：省掉一次几千字的全量返回 */
export function buildPinnedReminderPrompt(id: string): string {
    const material = resolveMaterial(id);
    if (!material) return "";
    return `[${material.id}] ${material.name} 的完整正文已经在常驻板里了，不用再读一遍。`;
}
