// lib/mixology/material-text.ts
// 材料正文渲染：酒柜编辑器、小卷「读取材料」、常驻板三处共用一份口径。
// 单独成文件是为了让常驻板能直接复用，而不必反向依赖工具执行器（avoid import cycle）。

import {
    MIX_KIND_LABELS,
    mixPanelLayoutSummary,
    type MixCharacterCard,
    type MixMaterial,
} from "./types";
import { isMixCardFreeform } from "./card-freeform";
import { findMixConnector } from "./storage";
import { isMixBuiltinId } from "./storage";

/** 是否封存：与酒柜界面的 isSealedMaterial（mixology-shared.tsx）同一条规矩——
 *  只有「从酒材页拿来的别人的角色卡」藏正文。 */
export function isSealedMaterial(material: MixMaterial): boolean {
    return Boolean(material.imported) && material.kind === "character";
}

/** 来源标注：官方出厂 / 入柜导入 / 自建 */
export function originOf(material: MixMaterial): string {
    if (isMixBuiltinId(material.id)) return "官方";
    return material.imported ? "导入（他人作品，不可修改）" : "自建";
}

/** 一件材料的完整正文（含字段标题），读取材料与常驻板都用它 */
export function describeMixMaterial(material: MixMaterial): string {
    const lines: string[] = [];
    lines.push(`[${material.id}] ${MIX_KIND_LABELS[material.kind]}「${material.name}」（${originOf(material)}）`);
    if (material.hook) lines.push(`一句话介绍：${material.hook}`);
    if (material.tags?.length) lines.push(`标签：${material.tags.join("、")}`);
    const field = (label: string, value: string | undefined) => {
        if (value?.trim()) lines.push(`【${label}】\n${value}`);
    };
    switch (material.kind) {
        case "character": {
            const c = material as MixCharacterCard;
            if (isMixCardFreeform(c)) {
                // 一框式：两段正文原样给出（## 小节是作者自己排的），改它要用 profileText / worldText
                lines.push("资料写法：一框式（profileMode = freeform；改资料请传 profileText / worldText 整段正文）");
                field("角色资料", c.profileText); field("世界与剧情", c.worldText);
            } else {
                field("基础信息", c.baseInfo); field("性格", c.personality); field("外貌", c.appearance);
                field("背景", c.background); field("世界观", c.worldview); field("初始认知", c.cognition);
                field("关系与身份", c.relations); field("当前剧情", c.plot); field("附加设定", c.extra);
            }
            (c.openings || []).forEach((o, i) => field(`开场白${i + 1}`, o));
            if (c.examples?.length) field("示例对话", c.examples.map((e) => `${e.role}：${e.text}`).join("\n"));
            field("开场画布", c.canvas);
            break;
        }
        case "persona":
            field("你的名字", material.userName); field("用户人设", material.content);
            break;
        case "ticket":
            field("输出契约", material.contract); field("渲染代码", material.renderHtml);
            field("预览示例数据", material.previewRaw);
            field("历史回传", material.historyFeed === "all" ? "all（全部轮次回传）" : material.historyFeed === "none" ? "none（完全不回传）" : undefined);
            if (material.vars?.length) field("记住的变量", material.vars.map((v) => `${v.name}${v.initial ? `＝${v.initial}` : ""}`).join("、"));
            break;
        case "garnish":
            field("外观 CSS", material.css);
            break;
        case "encore":
            field("输出契约", material.contract); field("渲染代码", material.renderHtml ?? material.html);
            field("预览示例数据", material.previewRaw);
            field("历史回传", material.historyFeed === "all" ? "all（全部轮次回传）" : material.historyFeed === "none" ? "none（完全不回传）" : undefined);
            break;
        case "filter":
            field("清洗规则", material.rules.map((r, i) => `${i + 1}. /${r.find}/ → ${r.replace || "（删除）"}（${r.mode === "display" ? "仅显示" : "进上下文"}）`).join("\n"));
            break;
        case "mechanism":
            if (material.trusted) lines.push("运行方式：信任模式（trusted = true，代码直接在对局页面里执行，用 mix.slot / mix.on 登记坑位与钩子）");
            field(material.trusted ? "代码" : "钩子逻辑", material.script); field("界面代码", material.panelHtml);
            field("摆放", material.layout ? mixPanelLayoutSummary(material.layout) : undefined);
            if (material.dialogueButton?.icon) field("对白按钮", `${material.dialogueButton.icon}${material.dialogueButton.title ? ` ${material.dialogueButton.title}` : ""}`);
            if (material.connectors?.length) {
                field("需要的连接器", material.connectors.map((n) => `${n}${findMixConnector(n) ? "（用户本机已配）" : "（用户本机未配，需到酒柜「连接器」里创建）"}`).join("\n"));
            }
            break;
        default:
            field(`${MIX_KIND_LABELS[material.kind]}内容`, (material as { content?: string }).content);
    }
    return lines.join("\n");
}

/** 各类材料「更新材料」能改的字段名，用于提醒模型改哪里（不必重读正文） */
export const MIX_EDITABLE_FIELDS: Record<string, string[]> = {
    character: ["name", "charName", "hook", "tags", "cover", "profileMode", "profileText", "worldText", "baseInfo", "personality", "appearance", "background", "worldview", "cognition", "relations", "plot", "extra", "canvas", "openings", "examples"],
    persona: ["name", "hook", "tags", "userName", "content"],
    preface: ["name", "hook", "tags", "content", "sectionTitles"],
    base: ["name", "hook", "tags", "content"],
    flavor: ["name", "hook", "tags", "content"],
    glass: ["name", "hook", "tags", "content"],
    strength: ["name", "hook", "tags", "content"],
    checklist: ["name", "hook", "tags", "content"],
    ticket: ["name", "hook", "tags", "contract", "renderHtml", "previewRaw", "historyFeed", "vars"],
    garnish: ["name", "hook", "tags", "css"],
    encore: ["name", "hook", "tags", "contract", "renderHtml", "previewRaw", "historyFeed"],
    filter: ["name", "hook", "tags", "rules"],
    mechanism: ["name", "hook", "tags", "script", "panelHtml", "layout", "connectors", "dialogueButton", "trusted"],
};

export function editableFieldsOf(kind: string): string {
    return (MIX_EDITABLE_FIELDS[kind] || ["name", "hook", "tags", "content"]).join(" / ");
}
