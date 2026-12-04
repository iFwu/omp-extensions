import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { defineRolePainter, EMPTY_BLOCK, type Painter } from "@oh-my-pi/pi-tui/term/paint";
import { truncate } from "@oh-my-pi/pi-tui/text/width";

type QueueGroup = {
  kind: "steering" | "followUp";
  messages: readonly { text: string; richText?: unknown }[];
};

const paintQueue: Painter = (node, cx) => {
  const term = (node.props() as { term?: { groups?: QueueGroup[] } }).term;
  if (!term?.groups?.length) return EMPTY_BLOCK;
  const rows: string[] = [""];
  for (const group of term.groups) {
    const label = group.kind === "steering" ? "STEERING" : "FOLLOW-UP";
    rows.push(cx.theme.style("accent strong", truncate(` ▌ ${label} · ${group.messages.length}`, cx.width)));
    group.messages.forEach((message, index) => {
      const text = String(message.text).replaceAll("\n", " ");
      rows.push(cx.theme.fg("text", truncate(`  ${index + 1}. ${text}`, cx.width)));
    });
    rows.push(cx.theme.style("dim", truncate("     ^E edit", cx.width)));
  }
  return { rows };
};

let registered = false;

export function createQueueEnhancements(_pi: ExtensionAPI, displayFailure: (name: string, error: unknown) => void) {
  let queueFailed = false;
  function install() {
    if (registered || queueFailed) return;
    try {
      defineRolePainter("box" as never, "omp.queue", paintQueue);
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
