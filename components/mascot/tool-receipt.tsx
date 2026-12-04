"use client";

// 工具回执卡：一套渲染，整页「AI助手」与小卷浮窗共用。
// 为什么共用：两套界面各写过一遍，改一处漏一处（2026-12-04 连踩三次）。
// 分工：本文件只管「长什么样、怎么折」；长按菜单 / 选中态 / 图片由调用方以插槽传入。

import { useRef } from "react";
import type { MouseEvent as ReactMouseEvent, PointerEvent as ReactPointerEvent, ReactNode } from "react";

export type ToolReceiptEntry = {
  key: string;
  /** 工具显示名，如「创建角色」 */
  name: string;
  /** 一行摘要，超长由 CSS 省略 */
  summary: string;
  /** 全文，展开后显示 */
  full: string;
  running: boolean;
  images?: ReactNode;
  /** 长按菜单节点 */
  menu?: ReactNode;
  interaction?: {
    active?: boolean;
    onPointerDown?: (event: ReactPointerEvent) => void;
    onContextMenu?: (event: ReactMouseEvent<HTMLDivElement>) => void;
  };
};

const TAP_SLOP_PX = 10;
const TAP_MAX_MS = 400;

export function ToolReceiptCard({
  entry,
  expanded,
  onToggle,
  compact,
}: {
  entry: ToolReceiptEntry;
  expanded: boolean;
  onToggle: (key: string) => void;
  compact?: boolean;
}) {
  const startRef = useRef<{ x: number; y: number; t: number } | null>(null);

  const handlePointerDown = (event: ReactPointerEvent) => {
    startRef.current = { x: event.clientX, y: event.clientY, t: Date.now() };
    entry.interaction?.onPointerDown?.(event);
  };

  // 触摸下 pointerdown 里的 preventDefault 会压掉兼容 click，所以点击只能在抬手时判。
  const handlePointerUp = (event: ReactPointerEvent) => {
    const start = startRef.current;
    startRef.current = null;
    if (!start) return;
    if (Math.abs(event.clientX - start.x) > TAP_SLOP_PX) return;
    if (Math.abs(event.clientY - start.y) > TAP_SLOP_PX) return;
    if (Date.now() - start.t > TAP_MAX_MS) return; // 长按弹菜单，不当点击
    onToggle(entry.key);
  };

  return (
    <div
      className="tr-card"
      data-running={entry.running ? "1" : undefined}
      data-expanded={expanded ? "1" : undefined}
      {...(entry.interaction?.active ? { "data-active": "1" } : {})}
      onPointerDown={handlePointerDown}
      onPointerUp={handlePointerUp}
      onContextMenu={entry.interaction?.onContextMenu}
    >
      {entry.menu}
      <div className={`tr-pill${compact ? " tr-pill-compact" : ""}`} title={entry.summary}>
        {entry.running ? `正在调用 ${entry.name}…` : entry.summary}
      </div>
      {!entry.running && <div className="tr-more">{expanded ? "收起全文 ▴" : "展开全文 ▾"}</div>}
      {expanded && <div className="tr-full">{entry.full}</div>}
      {entry.images}
    </div>
  );
}

export function ToolReceiptGroup({
  entries,
  open,
  onToggleGroup,
  expandedEntries,
  onToggleEntry,
}: {
  entries: ToolReceiptEntry[];
  open: boolean;
  onToggleGroup: () => void;
  expandedEntries: Set<string>;
  onToggleEntry: (key: string) => void;
}) {
  if (entries.length === 1) {
    const only = entries[0];
    return (
      <div className="tr-single">
        <ToolReceiptCard entry={only} expanded={expandedEntries.has(only.key)} onToggle={onToggleEntry} />
      </div>
    );
  }

  const names = entries.map((e) => e.name).join("、");
  const runningCount = entries.filter((e) => e.running).length;

  return (
    <div className="tr-group" data-open={open ? "1" : undefined}>
      <button type="button" className="tr-group-head" onClick={onToggleGroup}>
        <span className="tr-group-title">
          {runningCount > 0 ? `本轮 ${entries.length} 个操作（进行中）` : `本轮 ${entries.length} 个操作`}
        </span>
        <span className="tr-group-names">{names}</span>
        <span className="tr-group-caret">{open ? "▴" : "▾"}</span>
      </button>
      {open && (
        <div className="tr-group-body">
          {entries.map((e) => (
            <ToolReceiptCard
              key={e.key}
              entry={e}
              compact
              expanded={expandedEntries.has(e.key)}
              onToggle={onToggleEntry}
            />
          ))}
        </div>
      )}
    </div>
  );
}
