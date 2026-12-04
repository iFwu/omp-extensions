import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { defineRolePainter, EMPTY_BLOCK, type Painter } from "@oh-my-pi/pi-tui/term/paint";
import { truncate } from "@oh-my-pi/pi-tui/text/width";

type RichText = unknown;
type RichPart = string | { type?: string; data?: string; content?: unknown; n?: number; ref?: number; name?: string; label?: string; url?: string; ephemeral?: boolean; id?: string; selector?: string; link?: string };

type QueueGroup = {
  kind: "steering" | "follow-up";
  messages: readonly RichText[];
};

function termGroups(node: Parameters<Painter>[0]): { groups?: readonly QueueGroup[]; key?: string } {
  const props = node.props() as { term?: { groups?: readonly QueueGroup[]; key?: string } };
  return props.term ?? {};
}

function flattenRichText(rich: unknown): RichPart[] {
  if (typeof rich === "string") return [rich];
  if (!Array.isArray(rich)) return [];
  const out: RichPart[] = [];
  for (const part of rich) {
    if (typeof part === "string") { out.push(part); continue; }
    if (!part || typeof part !== "object") continue;
    const atom = part as Exclude<RichPart, string>;
    if (atom.type === "md") out.push(typeof atom.data === "string" ? atom.data : "");
    else out.push(atom);
  }
  return out;
}

function oneLine(text: string): string {
  return text.replace(/\t/g, "  ").replace(/[^\S\r\n]+/g, " ").replace(/ *(?:\r\n|[\r\n]) */g, " ↵ ").replace(/ {2,}/g, " ");
}

function atomCopy(atom: Exclude<RichPart, string>): string {
  switch (atom.type) {
    case "secret": return atom.ephemeral || !atom.id ? "" : `@s:${atom.id}`;
    case "image": case "video": return "";
    case "paste": return flattenRichText(atom.content).map(part => typeof part === "string" ? part : atomCopy(part)).join("");
    case "model": return atom.selector ? `^${atom.selector}` : "";
    case "skill": return `/skill:${atom.name ?? ""}`;
    case "mention": return atom.url ?? "";
    default: return "";
  }
}

function atomLabel(atom: Exclude<RichPart, string>, symbol: (name: string) => string): { text: string; style: string } {
  const numbered = (icon: string, n?: number) => `${icon}${n === undefined ? "" : ` #${n}`}`;
  switch (atom.type) {
    case "secret": return { text: numbered(symbol("chip.secret"), atom.ephemeral ? (atom.n ?? 1) : Number(atom.id) || undefined), style: "warning strong" };
    case "image": case "video": return { text: numbered(symbol(`chip.${atom.type}`), atom.ref ?? atom.n), style: "accent strong" };
    case "paste": return { text: numbered(symbol("chip.paste"), atom.ref ?? atom.n), style: "accent strong" };
    case "model": return { text: `${symbol("mention.model")} ${atom.name ?? atomCopy(atom)}`.trim(), style: "statusLineModel strong" };
    case "skill": return { text: `${symbol("icon.extensionSkill")} ${atom.name ?? ""}`.trim(), style: "customMessageLabel strong" };
    case "mention": return { text: atom.label ?? atom.url ?? "", style: "accent strong" };
    default: return { text: atomCopy(atom), style: "text" };
  }
}

// Native 19.4 owns the queue model, dequeue interaction and message rows. This role painter
// keeps the extension's visual contract: accent uppercase headings and full text rows.
const paintQueueRows: Painter = (node, cx) => {
  const { groups, key } = termGroups(node);
  if (!groups?.length) return EMPTY_BLOCK;
  const theme = cx.theme;
  const room = Math.max(1, cx.width - 2);
  const rows = [""];
  for (const group of groups) {
    if (!group.messages.length) continue;
    const label = group.kind === "steering" ? "STEERING" : "FOLLOW-UP";
    rows.push(` ${truncate(theme.style("accent strong", `▌ ${label} · ${group.messages.length}`), room)}`);
    group.messages.forEach((message, index) => {
      let text = theme.fg("text", `  ${index + 1}. `);
      for (const part of flattenRichText(message)) {
        if (typeof part === "string") { text += theme.fg("text", oneLine(part)); continue; }
        const chip = atomLabel(part, name => theme.symbols.symbol(name));
        text += theme.style(chip.style, oneLine(chip.text));
      }
      rows.push(` ${truncate(text, room)}`);
    });
  }
  rows.push(` ${truncate(theme.fg("dim", `  ${theme.symbols.symbol("tree.hook")} ${key ?? "alt+up"} to edit`), room)}`);
  return { rows };
};

const paintQueueFallback: Painter = (node, cx) => {
  const { groups, key } = termGroups(node);
  if (!groups?.length) return EMPTY_BLOCK;
  const room = Math.max(1, cx.width - 2);
  const rows = [""];
  for (const group of groups) {
    if (!group.messages.length) continue;
    const label = group.kind === "steering" ? "STEERING" : "FOLLOW-UP";
    rows.push(` ${truncate(`▌ ${label} · ${group.messages.length}`, room)}`);
    group.messages.forEach((message, index) => {
      let text = `  ${index + 1}. `;
      for (const part of flattenRichText(message)) {
        text += typeof part === "string" ? oneLine(part) : oneLine(atomCopy(part) || atomLabel(part, () => "").text);
      }
      rows.push(` ${truncate(text, room)}`);
    });
  }
  rows.push(` ${truncate(`  hook ${key ?? "alt+up"} to edit`, room)}`);
  return { rows };
};

let registered = false;

export function createQueueEnhancements(_pi: ExtensionAPI, displayFailure: (name: string, error: unknown) => void) {
  let queueFailed = false;
  const paintQueue: Painter = (node, cx) => {
    if (queueFailed) return paintQueueFallback(node, cx);
    try {
      return paintQueueRows(node, cx);
    } catch (error) {
      queueFailed = true;
      displayFailure("Queue enhancements", error);
      return paintQueueFallback(node, cx);
    }
  };
  function install() {
    if (registered || queueFailed) return;
    try {
      // shortcut: OMP 19.4 exposes no public queue-render hook; this painter replaces only
      // the terminal role the native dock itself defines. Remove it if a public hook appears.
      defineRolePainter("col", "omp.queue", paintQueue);
      registered = true;
    } catch (error) {
      queueFailed = true;
      displayFailure("Queue enhancements", error);
    }
  }
  return {
    session(_event: "session_start" | "session_switch" | "agent_start", _ctx: ExtensionContext) { install(); },
    shutdown() {},
  };
}
