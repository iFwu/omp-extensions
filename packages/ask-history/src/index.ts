import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { lookup } from "@oh-my-pi/pi-coding-agent/config/registry";

const messageType = "dotfiles.ask-history";

export default function (pi: ExtensionAPI) {
  // The extension's whole purpose is a display-only transcript choice; keep the host
  // presenter gate enabled for this session without writing user configuration.
  try { lookup("extensionRenderers.transcriptPresenters")?.override(pi.pi.settings, true); }
  catch (error) { console.error("[ask-history] could not enable transcript presenters", error); }

  pi.registerTranscriptPresenter(block => {
    if (block.type !== "message" || !("customType" in block.message) || block.message.customType !== messageType) return;
    const text = String("content" in block.message ? block.message.content : "").trim();
    if (!text) return "hidden";
    return {
      compact: {
        label: [{ t: "Ask", s: "toolTitle" }],
        rows: text.split(/\r?\n/).map(line => [{ t: line, s: "muted" }]),
      },
    };
  });

  // Keep a plain-rows custom renderer as the fallback for hosts or views that do not
  // consult transcript presenters. It deliberately never mutates the stored answer.
  pi.registerMessageRenderer(messageType, message => ({
    render(width) {
      const text = String(message.content ?? "");
      return text ? text.split(/\r?\n/).map(line => line.slice(0, Math.max(0, width))) : [];
    },
    isTranscriptBlockCompact: () => true,
  }));
}
