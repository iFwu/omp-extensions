import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { lookup } from "@oh-my-pi/pi-coding-agent/config/registry";
import { renderGroupingLabel } from "./render";
import { GroupingState } from "./state";

const ansi = /\x1b\[[0-9;]*m/g;

function markerMarkdown(marker: Parameters<typeof renderGroupingLabel>[0], width: number): string | undefined {
  const themeless = {
    isLight: false,
    fg: (_color: "dim" | "mdLink" | "mdLinkUrl" | "mdHr" | "borderMuted", text: string) => text,
  };
  const plain = renderGroupingLabel(marker, Math.max(24, width - 8), themeless).replace(ansi, "").trim();
  if (!plain) return;
  return `\n\n**${plain}**\n\n`;
}

export default function (pi: ExtensionAPI, now?: () => number) {
  let state = new GroupingState(now);
  let enabled = true;
  let context: ExtensionContext | undefined;
  let failed = false;

  function fail(error: unknown) {
    if (failed) return;
    failed = true;
    enabled = false;
    console.error("[transcript-grouping] disabled after an extension error", error);
    queueMicrotask(() => {
      try {
        context?.ui.notify("Grouping disabled after an error; native transcript remains active. Restart OMP to retry.", "warning");
      } catch (notificationError) {
        console.error("[transcript-grouping] could not display failure notice", notificationError);
      }
    });
  }

  function guard(action: () => void) {
    if (failed) return;
    try { action(); } catch (error) { fail(error); }
  }

  // Installing this extension is the opt-in for its assistant reply transform; the runtime
  // override is session-local and does not rewrite user configuration.
  try { lookup("extensionRenderers.assistantText")?.override(pi.pi.settings, true); }
  catch (error) { console.error("[transcript-grouping] could not enable assistant text renderers", error); }

  pi.registerAssistantTextRenderer(renderContext => {
    if (!enabled || failed) return;
    try {
      const group = state.find(renderContext.message, renderContext.contentIndex);
      const marker = group?.marker;
      if (!marker) return;
      const label = markerMarkdown(marker, 80);
      if (!label) return;
      return renderContext.text.startsWith(label) ? renderContext.text : label + renderContext.text;
    } catch (error) {
      fail(error);
      return;
    }
  });

  pi.on("session_start", (_event, ctx) => { context = ctx; });
  pi.on("agent_start", () => guard(() => state.begin()));
  pi.on("tool_execution_start", event => guard(() => state.toolStarted(event.toolCallId)));
  pi.on("tool_execution_end", event => guard(() => state.toolFinished(event.toolCallId, !!event.isError)));
  pi.on("message_start", event => guard(() => {
    if (event.message.role === "assistant") state.observe(event.message, true);
  }));
  pi.on("message_update", event => guard(() => {
    if (event.message.role === "assistant") state.observe(event.message);
  }));
  pi.on("message_end", event => guard(() => {
    if (event.message.role === "assistant") {
      state.observe(event.message);
      state.textEnded();
    }
  }));
  pi.on("agent_end", event => guard(() => {
    const last = event.messages.at(-1);
    const message = state.finish(last?.role === "assistant" ? last : undefined);
    const timestamp = message?.timestamp;
    if (timestamp !== undefined && context?.hasUI) {
      try { context.ui.rerenderMessage(timestamp); } catch { /* final draw may already have settled */ }
    }
  }));
  pi.on("session_switch", () => guard(() => { state = new GroupingState(now); }));
  pi.on("session_shutdown", () => guard(() => { state = new GroupingState(now); }));

  pi.registerCommand("grouping", {
    description: "Toggle transcript grouping separators",
    handler: async (_args, ctx) => {
      enabled = !enabled;
      await ctx.ui.notify(`Transcript grouping ${enabled ? "enabled" : "disabled"}`, "info");
    },
  });
}
