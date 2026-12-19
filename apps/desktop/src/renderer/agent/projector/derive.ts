/**
 * Summaries the side panels and the export build from a session view. Pure,
 * like the rest of the projector.
 */

import { getLocale, t } from "../../../shared/i18n";
import type { Block, DiffLine, FileChange } from "../viewModel";
import { blocksOf, type SessionView } from "./session";

type ToolBlock = Extract<Block, { kind: "tool" }>;
type PromptBlock = Extract<Block, { kind: "user" }>;

/** A turn of the session that changed files, named by the prompt that started it. */
export interface ChangeTurn {
  /** The prompt block's id. */
  id: string;
  /** Position among the session's prompts, from 1. */
  number: number;
  prompt: string;
  /** The prompt's place in the conversation the Agent holds; absent once cleared or compacted away. */
  messageIndex?: number;
  /** Files the turn changed and no files rewind undid. */
  files: number;
}

/** Successful Write and Edit calls no files rewind undid, each with the prompt whose turn made it. */
function editsOf(view: SessionView): { turn: PromptBlock | null; number: number; block: ToolBlock }[] {
  const reverted = new Set(view.reverted);
  const out: { turn: PromptBlock | null; number: number; block: ToolBlock }[] = [];
  let turn: PromptBlock | null = null;
  let number = 0;
  for (const block of blocksOf(view)) {
    if (block.kind === "user") {
      turn = block;
      number += 1;
      continue;
    }
    if (block.kind !== "tool" || block.tool.status !== "success" || reverted.has(block.id)) continue;
    if (block.tool.name !== "Write" && block.tool.name !== "Edit") continue;
    out.push({ turn, number, block });
  }
  return out;
}

/** Turns that changed files, oldest first. */
export function changeTurnsOf(view: SessionView): ChangeTurn[] {
  const byTurn = new Map<string, ChangeTurn & { paths: Set<string> }>();
  for (const { turn, number, block } of editsOf(view)) {
    if (!turn) continue;
    const current = byTurn.get(turn.id) ?? {
      id: turn.id,
      number,
      prompt: turn.text,
      ...(turn.messageIndex !== undefined ? { messageIndex: turn.messageIndex } : {}),
      files: 0,
      paths: new Set<string>(),
    };
    current.paths.add(block.tool.target);
    current.files = current.paths.size;
    byTurn.set(turn.id, current);
  }
  return [...byTurn.values()].map(({ paths: _, ...turn }) => turn);
}

/**
 * Files this session changed, from its successful Write, Edit, and MultiEdit
 * calls, in the order they were first touched; with `turnId`, only the
 * changes of the turn that prompt started. Changes made by shell commands
 * are not visible here, and changes a files rewind undid are left out.
 */
export function changesOf(view: SessionView, turnId?: string): FileChange[] {
  const byPath = new Map<string, FileChange>();
  for (const { turn, block } of editsOf(view)) {
    if (turnId !== undefined && turn?.id !== turnId) continue;
    const { tool } = block;
    const path = tool.target;
    const created = tool.created === true;
    const diff: DiffLine[] = tool.diff ?? [];
    const current = byPath.get(path);
    if (!current) {
      byPath.set(path, { path, kind: created ? "added" : "modified", added: tool.added ?? 0, removed: tool.removed ?? 0, diff });
      continue;
    }
    const separator: DiffLine[] = current.diff.length > 0 && diff.length > 0 ? [{ type: "hunk", text: "@@" }] : [];
    byPath.set(path, {
      ...current,
      added: current.added + (tool.added ?? 0),
      removed: current.removed + (tool.removed ?? 0),
      diff: [...current.diff, ...separator, ...diff],
    });
  }
  return [...byPath.values()];
}

function fence(text: string, lang = ""): string {
  const ticks = text.includes("```") ? "````" : "```";
  return `${ticks}${lang}\n${text}\n${ticks}`;
}

function blockMarkdown(block: Block): string | null {
  switch (block.kind) {
    case "user":
      return `## ${t("你")}\n\n${block.text}`;
    case "assistant":
      return `## Easy Agent\n\n${block.text}`;
    case "thinking":
      return null;
    case "tool": {
      const { tool } = block;
      const head = `> ${tool.label ?? tool.name}${tool.target ? ` \`${tool.target}\`` : ""}`;
      if (tool.name === "Bash" && tool.output) return `${head}\n\n${fence(tool.output)}`;
      if (tool.diff && tool.diff.length > 0)
        return `${head}\n\n${fence(tool.diff.map((l) => (l.type === "add" ? `+${l.text}` : l.type === "del" ? `-${l.text}` : ` ${l.text}`)).join("\n"), "diff")}`;
      return head;
    }
    case "request":
      return null;
    case "notice":
      return `*${block.detail ? t("{text}：{detail}", { text: block.text, detail: block.detail }) : block.text}*`;
  }
}

/** The visible conversation as Markdown: what was said, tool calls, and notices; thinking is left out. */
export function exportMarkdown(view: SessionView, title: string, now = new Date()): string {
  const header = [
    `# ${title}`,
    "",
    `- ${t("工作区：{path}", { path: `\`${view.cwd}\`` })}`,
    `- ${t("模型：{model}", { model: view.model })}`,
    `- ${t("导出时间：{time}", { time: now.toLocaleString(getLocale()) })}`,
  ];
  const body = blocksOf(view)
    .map(blockMarkdown)
    .filter((part): part is string => part !== null);
  return `${[header.join("\n"), ...body].join("\n\n")}\n`;
}
