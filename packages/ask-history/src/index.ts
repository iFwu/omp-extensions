import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { lookup } from "@oh-my-pi/pi-coding-agent/config/registry";

const messageType = "dotfiles.ask-history";

type Answer = { name?: string; question?: string; answer?: string; selectedOptions?: string[] };

function answerRows(details: unknown, content: string): string[] {
  const source = details as { answers?: Answer[]; results?: Answer[] } | undefined;
  const answers = source?.answers ?? source?.results ?? [];
  const rows = answers.map(item => {
    const answer = item.answer ?? item.selectedOptions?.join(", ") ?? "";
    return item.question ? `${item.question}: ${answer}` : answer;
  }).filter(Boolean);
  // Structured current answers carry the full question. Legacy fixtures predate that
  // shape, so their stored text is the only faithful transcript of what the user saw.
  if (answers.some(item => item.answer !== undefined)) return rows;
  const lines = content.split(/\r?\n/).filter(Boolean);
  return lines.length ? lines : rows;
}

export default function (pi: ExtensionAPI) {
  const toolActivity = lookup("display.toolActivity");
  // The extension's purpose is a display-only transcript choice. Enable the host seam for
  // this process only; the operator's tool-activity visibility choice remains authoritative.
  try { lookup("extensionRenderers.transcriptPresenters")?.override(pi.pi.settings, true); }
  catch (error) { console.error("[ask-history] could not enable transcript presenters", error); }

  pi.registerTranscriptPresenter(block => {
    if (block.type !== "message" || !("customType" in block.message) || block.message.customType !== messageType) return;
    const activity = toolActivity?.get(pi.pi.settings);
    if (activity && activity !== "hidden") return "hidden";
    const content = String("content" in block.message ? block.message.content : "").trim();
    const rows = answerRows("details" in block.message ? block.message.details : undefined, content);
    if (!rows.length) return "hidden";
    return {
      compact: {
        label: [{ t: "Ask", s: "toolTitle" }],
        rows: rows.map(line => [{ t: line, s: "muted" }]),
      },
    };
  });

  pi.registerMessageRenderer(messageType, message => ({
    render(width) {
      const lines = answerRows(message.details, String(message.content ?? ""));
      return lines.map(line => line.slice(0, Math.max(0, width)));
    },
    isTranscriptBlockCompact: () => true,
  }));

  pi.on("tool_execution_end", (event, ctx) => {
    if (event.toolName !== "ask" || ctx.agent.kind !== "main") return;
    const result = event.result as { content: { type: string; text?: string }[]; details?: unknown };
    const content = result.content
      .filter(part => part.type === "text")
      .map(part => part.text)
      .join("\n");
    pi.sendMessage({
      customType: messageType,
      content,
      details: result.details,
      display: true,
    }, ctx.isIdle() ? {} : { deliverAs: "aside" });
  });

  pi.on("context", event => ({
    messages: event.messages.filter(message => message.role !== "custom" || message.customType !== messageType),
  }));
}
