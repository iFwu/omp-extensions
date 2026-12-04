import { randomUUID } from "node:crypto";
import { dirname, join, resolve } from "node:path";
import { completeSimple, Effort, type AssistantMessage } from "@oh-my-pi/pi-ai";
import * as AIError from "@oh-my-pi/pi-ai/error";
import type { AgentEndEvent, ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { getPluginSettings } from "@oh-my-pi/pi-coding-agent/extensibility/plugins";
import { appendFeedback, type FallbackAttempt, type FeedbackEvent } from "./feedback";
import { suggestionRows, targetIndices } from "./cards";
import { admitsFallback, fallbackModels } from "./fallback";
import { GATE_THRESHOLD, gateModel, suggestProbability } from "./gate";
import { summarizeError } from "./errors";
import { buildContext, parseSuggestion, PROMPT_VERSION, SYSTEM_PROMPT, type Suggestion } from "./suggestion";


function isCtrlEnterInput(data: string): boolean {
  return data === "\x1b\r" || data === "\x1b[13;5u" || data === "\x1b[13;5~";
}

const WIDGET = "ifwu.next-step";
const EFFORTS = [Effort.Minimal, Effort.Low, Effort.Medium, Effort.High, Effort.XHigh];
interface Sample {
  id: string;
  session: string;
  directory?: string;
  file?: string;
  controller: AbortController;
  pending: boolean;
  displayed: boolean;
  accepted?: string;
  result?: Suggestion;
}

export default function nextStep(pi: ExtensionAPI, timing = {
  now: () => performance.now(),
  timeout: (milliseconds: number) => AbortSignal.timeout(milliseconds),
}) {
  pi.registerFlag("next-step", { type: "boolean", description: "Generate optional next-step drafts after completed turns" });
  pi.registerFlag("next-step-model", { type: "string", description: "Next-step model selector; independent of the main model" });
  pi.registerFlag("next-step-effort", { type: "string", description: "Next-step reasoning effort" });
  pi.registerFlag("next-step-data-dir", { type: "string", description: "Private local next-step dataset directory" });

  let enabled = false;
  let initialized = false;
  let modelSpec = "@smol";
  let effort = Effort.Low;
  let dataEnabled = true;
  let dataDirectory: string | undefined;
  let dataFailed = false;
  let failed = false;
  let warned = false;
  let outcome = "off";
  let lastFailure: (Extract<FeedbackEvent, { type: "failed" }> & { at: string; session: string }) | undefined;
  let current: Sample | undefined;
  let visible = false;
  let selected = 0;
  const checked = new Set<number>();
  let picker: AbortController | undefined;
  let selectDepth = 0;
  let completionEscapeArmed = false;
  let modelDialog: { query: string; uncertain: boolean } | undefined;
  // Ctrl+Enter confirmed the open picker: send the filled draft instead of only filling it.
  let pickSend = false;
  let revision = 0;
  let run = 0;
  let scheduledRun = -1;
  let scheduled: Timer | undefined;
  let context: ExtensionContext | undefined;
  let unsubscribe: (() => void) | undefined;

  function record(sample: Sample, event: FeedbackEvent) {
    if (!dataEnabled || dataFailed || !sample.file || !sample.directory) return;
    try { appendFeedback(sample.directory, sample.file, sample.id, event); }
    catch {
      dataFailed = true;
      try { context?.ui.notify("下一步建议的本地记录写入失败，已停止采集；建议功能不受影响。", "warning"); }
      catch { console.error("[next-step] local collection disabled after a write error"); }
    }
  }

  function hide(ctx: ExtensionContext) {
    visible = false;
    selected = 0;
    checked.clear();
    ctx.ui.setWidget(WIDGET, undefined);
  }

  function invalidate(ctx: ExtensionContext, reason: string) {
    revision++;
    clearTimeout(scheduled);
    scheduled = undefined;
    picker?.abort();
    picker = undefined;
    if (current?.pending) {
      current.pending = false;
      current.controller.abort();
      record(current, { type: "cancelled", reason });
    } else if (current && visible) record(current, { type: "dismissed", reason });
    hide(ctx);
    outcome = reason;
  }

  function end(ctx: ExtensionContext, reason: string) {
    invalidate(ctx, reason);
    if (current) record(current, { type: "ended", reason, displayed: current.displayed, accepted: current.accepted !== undefined });
    current = undefined;
  }

  function fail(ctx: ExtensionContext) {
    if (failed) return;
    failed = true;
    enabled = false;
    current?.controller.abort();
    picker?.abort();
    clearTimeout(scheduled);
    unsubscribe?.();
    try { hide(ctx); ctx.ui.notify("下一步建议因界面异常已停用；输入和对话不受影响，重启 OMP 后恢复。", "warning"); }
    catch { console.error("[next-step] UI disabled after an error"); }
  }

  function ownsInput(ctx: ExtensionContext): boolean {
    return enabled && !failed && ctx.mode === "tui" && ctx.agent.kind === "main" && ctx.isIdle() &&
      !ctx.hasPendingMessages() && !ctx.getPendingPlanReview();
  }

  function available(ctx: ExtensionContext): boolean {
    return ownsInput(ctx) && ctx.ui.getEditorText().length === 0;
  }

  function dismiss(ctx: ExtensionContext) {
    invalidate(ctx, "dismissed");
    if (current) current.result = undefined;
  }

  function render(ctx: ExtensionContext, sample: Sample) {
    const result = sample.result;
    if (!result || result.kind === "none") return;
    const chosen = selected;
    const marked = new Set(checked);
    // Cards stay as read-only reference while typing; keys act on them again once the editor is empty.
    ctx.ui.setWidget(WIDGET, (_tui, theme) => {
      let cached: { width: number; editing: boolean; rows: string[] } | undefined;
      return {
        render: width => {
          const editing = ctx.ui.getEditorText().length > 0;
          if (!cached || cached.width !== width || cached.editing !== editing) {
            cached = { width, editing, rows: suggestionRows(theme, result, chosen, marked, editing, width) };
          }
          return cached.rows;
        },
        invalidate: () => { cached = undefined; },
      };
    }, { placement: "aboveEditor" });
    visible = true;
    if (!sample.displayed) {
      sample.displayed = true;
      record(sample, { type: "displayed" });
    }
    outcome = "shown";
  }

  function accept(ctx: ExtensionContext, indices: number[]): string | undefined {
    const sample = current;
    const result = sample?.result;
    if (!sample || !result || sample.session !== ctx.sessionManager.getSessionId() || !available(ctx)) return;
    const draft = indices.map(index => result.actions[index].draft).join("\n\n");
    invalidate(ctx, "accepted into draft");
    ctx.ui.setEditorText(draft);
    sample.accepted = draft;
    record(sample, { type: "accepted", indices, draft });
    return draft;
  }

  function sendAccepted(ctx: ExtensionContext, sample: Sample, draft: string) {
    record(sample, { type: "submitted", outcome: "accepted", text: draft.slice(0, 16_000), truncated: draft.length > 16_000, displayed: sample.displayed });
    ctx.ui.setEditorText("");
    void pi.sendUserMessage(draft).catch(error => {
      ctx.ui.setEditorText(draft);
      ctx.ui.notify(`下一步建议发送失败，草稿已保留：${error instanceof Error ? error.message : String(error)}`, "warning");
    });
  }

  async function choose(ctx: ExtensionContext) {
    const sample = current;
    if (!sample?.result?.actions.length || picker || sample.session !== ctx.sessionManager.getSessionId() || !available(ctx)) return;
    const captured = revision;
    const controller = new AbortController();
    picker = controller;
    pickSend = false;
    try {
      const options = sample.result.actions.map((action, index) => ({ label: `${index + 1}. ${action.title}`, description: action.draft }));
      const selected = await ctx.ui.select(`${sample.result.question || "下一步"} · Enter 填入输入框 · Ctrl+Enter 直接发送`, options, { signal: controller.signal });
      if (controller.signal.aborted || captured !== revision || current !== sample) return;
      picker = undefined;
      const index = options.findIndex(option => option.label === selected);
      if (index < 0) return;
      const draft = accept(ctx, [index]);
      if (draft !== undefined && pickSend) sendAccepted(ctx, sample, draft);
    } catch { if (!controller.signal.aborted) fail(ctx); }
    finally {
      if (picker === controller) picker = undefined;
      pickSend = false;
    }
  }

  async function generate(event: AgentEndEvent, ctx: ExtensionContext, captured: number) {
    if (captured !== revision || !available(ctx)) return;
    const snapshot = buildContext(event.messages);
    if (!snapshot) { outcome = "no completed text turn"; return; }
    const model = modelSpec === "current" ? ctx.model : ctx.models.resolve(modelSpec);
    if (!model) {
      outcome = "model unavailable";
      if (!warned) { warned = true; ctx.ui.notify(`下一步建议的模型不可用：${modelSpec}。可用 /next-step model 重新设置。`, "warning"); }
      return;
    }
    const sessionFile = ctx.sessionManager.getSessionFile();
    const directory = dataDirectory ? resolve(ctx.cwd, dataDirectory) :
      sessionFile ? join(dirname(sessionFile), "next-step") : undefined;
    const session = ctx.sessionManager.getSessionId();
    const sample: Sample = {
      id: randomUUID(), session, directory, file: directory ? join(directory, `${session}.jsonl`) : undefined,
      controller: new AbortController(), pending: true, displayed: false,
    };
    current = sample;
    const modelName = `${model.provider}/${model.id}`;
    const requested = { context: snapshot, model: modelName, effort, promptVersion: PROMPT_VERSION };
    record(sample, { type: "requested", ...requested });
    outcome = "generating";
    const started = timing.now();
    const signal = AbortSignal.any([sample.controller.signal, timing.timeout(60_000)]);
    const judge = gateModel(ctx);
    if (judge) {
      const gateStarted = timing.now();
      try {
        // Fail open: a gate error or timeout must never cost a suggestion.
        const probability = await suggestProbability(ctx, judge, snapshot, session, AbortSignal.any([signal, timing.timeout(5_000)]));
        if (sample.controller.signal.aborted || current !== sample || captured !== revision || sample.session !== ctx.sessionManager.getSessionId()) return;
        const gated = { model: `${judge.provider}/${judge.id}`, probability, threshold: GATE_THRESHOLD, latencyMs: Math.round(timing.now() - gateStarted) };
        record(sample, { type: "gated", ...gated });
        if (probability < GATE_THRESHOLD) {
          sample.pending = false;
          outcome = "gated";
          return;
        }
      } catch {
        if (sample.controller.signal.aborted || current !== sample || captured !== revision) return;
        record(sample, { type: "gated", model: `${judge.provider}/${judge.id}`, threshold: GATE_THRESHOLD, latencyMs: Math.round(timing.now() - gateStarted), error: "gate unavailable" });
      }
    }
    let stage: "provider" | "parse" = "provider";
    let stopReason: string | undefined;
    let served = model;
    const fallbackFrom: FallbackAttempt[] = [];
    try {
      const targets = [model, ...fallbackModels(ctx, model, modelSpec.startsWith("@") ? modelSpec.slice(1) : undefined)];
      let response: AssistantMessage | undefined;
      // One shared deadline: each failed provider attempt hands the remaining time to the next chain entry.
      for (const [index, target] of targets.entries()) {
        served = target;
        stopReason = undefined;
        const attemptStarted = timing.now();
        let failure: unknown;
        let id: number;
        try {
          response = await completeSimple(target, {
            systemPrompt: [SYSTEM_PROMPT],
            messages: [{ role: "user", content: JSON.stringify(snapshot), timestamp: Date.now() }],
          }, {
            apiKey: ctx.modelRegistry.resolver(target, session), reasoning: target.reasoning ? effort : undefined,
            maxTokens: 2048, signal, statefulResponses: false, storeResponses: false,
            onPayload: payload => {
              // Hosts can apply their normal provider routing to this independent request.
              const request = { payload, model: target };
              pi.events.emit("omp:before-auxiliary-provider-request", request);
              return request.payload;
            },
          });
          stopReason = response.stopReason;
          if (response.stopReason !== "error") break;
          failure = new Error(response.errorMessage || "Provider stopped with error");
          id = AIError.classifyMessage(response);
        } catch (error) {
          failure = error;
          id = AIError.classify(error, target.api);
        }
        if (sample.controller.signal.aborted || current !== sample || captured !== revision || sample.session !== ctx.sessionManager.getSessionId()) return;
        if (signal.aborted || index === targets.length - 1 || !admitsFallback(id)) throw failure;
        fallbackFrom.push({ model: `${target.provider}/${target.id}`, stopReason, error: summarizeError(failure, "provider"), latencyMs: Math.round(timing.now() - attemptStarted) });
      }
      if (sample.controller.signal.aborted || current !== sample || captured !== revision || sample.session !== ctx.sessionManager.getSessionId()) return;
      sample.pending = false;
      if (response!.stopReason !== "stop") throw new Error(response!.errorMessage || `Provider stopped with ${response!.stopReason}`);
      stage = "parse";
      const result = parseSuggestion(response!.content.filter(block => block.type === "text").map(block => block.text).join(""));
      sample.result = result;
      record(sample, { type: "generated", ...requested, model: `${served.provider}/${served.id}`, ...(fallbackFrom.length ? { fallbackFrom } : {}),
        result, latencyMs: Math.round(timing.now() - started) });
      if (!available(ctx)) { record(sample, { type: "skipped", reason: "input or UI became busy" }); outcome = "not displayed"; return; }
      if (result.kind === "none") { outcome = "none"; return; }
      try { render(ctx, sample); } catch { fail(ctx); }
    } catch (error) {
      if (sample.controller.signal.aborted || current !== sample || captured !== revision) return;
      sample.pending = false;
      outcome = signal.aborted ? "generation timeout" : "generation failed";
      lastFailure = {
        type: "failed", at: new Date().toISOString(), session, reason: outcome, model: `${served.provider}/${served.id}`, effort,
        stage, stopReason, error: signal.aborted ? "Generation exceeded the 60-second deadline" : summarizeError(error, stage),
        latencyMs: Math.round(timing.now() - started), ...(fallbackFrom.length ? { fallbackFrom } : {}),
      };
      const { session: _session, ...failure } = lastFailure;
      record(sample, failure);
      if (!warned) { warned = true; ctx.ui.notify("下一步建议生成失败，本轮不显示；可用 /next-step status 查看原因。", "warning"); }
    }
  }

  function escapeInput(data: string): boolean {
    return data === "\x1b" || data === "\x1b[27u";
  }

  function printableInput(data: string): boolean {
    return data.length > 0 && !data.startsWith("\x1b") && ![...data].some(char => char < " " || char === "\x7f");
  }

  function noteModelDialogInput(data: string, ctx: ExtensionContext) {
    if (!modelDialog) return;
    if (escapeInput(data)) {
      if (modelDialog.query) modelDialog.query = "";
      else if (!modelDialog.uncertain) modelDialog = undefined;
      return;
    }
    if (data === "\x7f") {
      modelDialog.query = [...modelDialog.query].slice(0, -1).join("");
      return;
    }
    if (printableInput(data)) {
      const before = ctx.ui.getEditorText();
      modelDialog.query += data;
      setTimeout(() => {
        if (modelDialog && ctx.ui.getEditorText() !== before) modelDialog = undefined;
      }, 0);
      return;
    }
    if (data === "\r" || data === "\x1b[13u") modelDialog.uncertain = true;
  }

  // Kitty CSI-u Ctrl+Alt+F35: decodable as a key, but unbound in stock OMP and nonprinting in dialogs.
  const escapeProxyInput = "\x1b[57398;7u";
  const escapeProxyKey = "ctrl+alt+f35";

  function dismissEscape(ctx: ExtensionContext): boolean {
    if (!ownsInput(ctx)) return false;
    const text = ctx.ui.getEditorText();
    const completionish = /(?:^|\s)[/@$¥￥][^\s]*$/.test(text);
    if (completionish && !completionEscapeArmed) {
      // Native completion has no public open-state probe. Let the first Escape close a possible
      // popup; the next Escape for the unchanged draft dismisses the card.
      completionEscapeArmed = true;
      return false;
    }
    completionEscapeArmed = false;
    dismiss(ctx);
    return true;
  }

  // shortcut: OMP 19.4 exposes no public composer-focus or dialog-open state. The shared UI
  // object does expose extension select calls, so track them to keep selector Escape ahead of cards.
  function trackSelects(ctx: ExtensionContext): () => void {
    type Select = NonNullable<ExtensionContext["ui"]["select"]>;
    const ui = ctx.ui as ExtensionContext["ui"] & { __nextStepSelectTracked?: boolean };
    const host = (Object.getPrototypeOf(ui) ?? ui) as ExtensionContext["ui"] & { __nextStepSelectTracked?: boolean };
    if (typeof host.select !== "function" || host.__nextStepSelectTracked) return () => {};
    const original = host.select.bind(host) as Select;
    host.__nextStepSelectTracked = true;
    host.select = ((message: unknown, options: unknown, selectOptions: unknown) => {
      selectDepth++;
      try {
        const result = original(message as never, options as never, selectOptions as never);
        return Promise.resolve(result).finally(() => { selectDepth = Math.max(0, selectDepth - 1); });
      } catch (error) {
        selectDepth = Math.max(0, selectDepth - 1);
        throw error;
      }
    }) as Select;
    return () => { if (host.__nextStepSelectTracked) { host.select = original; delete host.__nextStepSelectTracked; } };
  }

  async function install(ctx: ExtensionContext) {
    context = ctx;
    if (ctx.mode !== "tui" || ctx.agent.kind !== "main" || failed) return;
    if (!initialized) {
      // The suite exposes the same settings under flag-style names; standalone settings win when both exist.
      const standalone = await getPluginSettings("@ifwu/omp-next-step", ctx.cwd);
      const suite = await getPluginSettings("@ifwu/omp-extensions", ctx.cwd);
      const setting = (key: string, name: string) => standalone[key] ?? suite[name];
      initialized = true;
      enabled = (pi.getFlag("next-step") ?? setting("enabled", "next-step")) === true;
      const flagModel = pi.getFlag("next-step-model") ?? setting("model", "next-step-model");
      if (typeof flagModel === "string" && flagModel) modelSpec = flagModel;
      const flagDirectory = pi.getFlag("next-step-data-dir") ?? setting("dataDir", "next-step-data-dir");
      if (typeof flagDirectory === "string" && flagDirectory) dataDirectory = flagDirectory;
      dataEnabled = setting("collect", "next-step-collect") !== false;
      const flagEffort = pi.getFlag("next-step-effort") ?? setting("effort", "next-step-effort") ?? "low";
      const selectedEffort = EFFORTS.find(value => value === flagEffort);
      if (selectedEffort) effort = selectedEffort;
      else { enabled = false; ctx.ui.notify("Next-step effort 无效；请用 /next-step effort 设置后开启。", "warning"); }
      outcome = enabled ? "ready" : "off";
    }
    unsubscribe?.();
    const disposers: (() => void)[] = [trackSelects(ctx)];
    unsubscribe = () => {
      for (const dispose of disposers.splice(0).reverse()) {
        try { dispose(); } catch (error) { console.error("[next-step] input cleanup failed", error); }
      }
    };
    if (ctx.ui.composer) {
      disposers.push(ctx.ui.composer.addKeyHandler(key => {
        if (failed || !enabled || key.kind === "release" || picker) return false;
        try {
          if (key.id !== "escape" && key.id !== escapeProxyKey) completionEscapeArmed = false;
          const acceptedSample = current;
          if (acceptedSample?.accepted !== undefined && key.id !== "enter") queueMicrotask(() => {
            if (current === acceptedSample && ctx.ui.getEditorText() === "") acceptedSample.accepted = undefined;
          });
          const text = ctx.ui.getEditorText();
          if ((visible || current?.pending || scheduled) && (key.id === "escape" || key.id === escapeProxyKey) && dismissEscape(ctx)) return true;
          if (visible && available(ctx)) {
            const result = current?.result;
            const up = key.id === "up";
            if (result?.kind === "choice" && (up || key.id === "down")) {
              const count = result.actions.length;
              selected = (selected + (up ? count - 1 : 1)) % count;
              render(ctx, current!);
              return true;
            }
            if (result?.kind === "choice" && result.selectionMode === "multiple" && key.id === "space") {
              if (checked.has(selected)) checked.delete(selected);
              else checked.add(selected);
              render(ctx, current!);
              return true;
            }
            if (result && (key.id === "tab" || key.id === "right" || key.id === "enter")) {
              accept(ctx, targetIndices(result, selected, checked));
              return key.id !== "enter";
            }
            if (key.id === "alt+/") { void choose(ctx); return true; }
            const index = (["alt+1", "alt+2", "alt+3"] as const).indexOf(key.id as "alt+1" | "alt+2" | "alt+3");
            if (index >= 0 && current?.result?.actions[index]) { accept(ctx, [index]); return true; }
          }
          if (current?.pending || scheduled) {
            invalidate(ctx, "user input");
            if (current) current.result = undefined;
          }
        } catch { fail(ctx); }
        return false;
      }));
    }
    disposers.push(ctx.ui.onTerminalInput(data => {
      if (failed || !enabled) return undefined;
      if ((data === "\x1bm" || data === "\x1bp") && !modelDialog) modelDialog = { query: "", uncertain: true };
      const nativeDialog = modelDialog;
      noteModelDialogInput(data, ctx);
      const completionish = /(?:^|\s)[/@$¥￥][^\s]*$/.test(ctx.ui.getEditorText());
      // Escape cannot be consumed here: this raw hook runs before focus dispatch, so doing so would
      // also steal cancellation from native dialogs such as /model. Re-encode it as an unbound key;
      // only the composer key path above turns that proxy into a card dismissal. The /model hub is
      // tracked conservatively because OMP exposes no dialog-focus probe; uncertain layers keep Esc native.
      if (!nativeDialog && escapeInput(data) && (visible || current?.pending || scheduled) && !picker && selectDepth === 0 &&
        (!completionish || completionEscapeArmed))
        return { data: escapeProxyInput };
      if (!escapeInput(data)) completionEscapeArmed = false;
      if (picker) {
        // The native picker reports only the chosen label, so remember the key and confirm it as Enter.
        if (!isCtrlEnterInput(data)) return undefined;
        pickSend = true;
        return { data: "\r" };
      }
      if (data.startsWith("\x1b[200~") && (current?.pending || scheduled) && ownsInput(ctx)) {
        invalidate(ctx, "user input");
        if (current) current.result = undefined;
      }
      return undefined;
    }));
  }

  pi.on("session_start", async (_event, ctx) => { try { await install(ctx); } catch { fail(ctx); } });
  pi.on("input", (event, ctx) => {
    if (event.source === "interactive") {
      if (/^\/(?:model|switch)\s*$/.test(event.text.trim())) modelDialog = { query: "", uncertain: false };
      else if (modelDialog) modelDialog = undefined;
    }
    if (event.source !== "interactive" || !current) return;
    try {
      if (!event.text.startsWith("/")) {
        record(current, { type: "submitted", outcome: current.accepted === undefined ? "other" : event.text === current.accepted ? "accepted" : "edited",
          text: event.text.slice(0, 16_000), truncated: event.text.length > 16_000, displayed: current.displayed });
        invalidate(ctx, "submitted");
        current = undefined;
      }
    } catch { fail(ctx); }
  });
  pi.on("agent_start", (_event, ctx) => { run++; try { end(ctx, "new turn"); } catch { fail(ctx); } });
  pi.on("agent_end", (event, ctx) => {
    if (!enabled || failed || ctx.mode !== "tui" || ctx.agent.kind !== "main" || event.willContinue || event.awaitingAsyncWork || ctx.hasPendingMessages()) return;
    if (scheduledRun === run) return;
    scheduledRun = run;
    try {
      end(ctx, "completed turn");
      const captured = revision;
      scheduled = setTimeout(() => {
        scheduled = undefined;
        void generate(event, ctx, captured).catch(() => fail(ctx));
      }, 0);
    } catch { fail(ctx); }
  });
  const beforeSessionChange = (event: { type: string }, ctx: ExtensionContext) => {
    try { end(ctx, event.type); } catch { fail(ctx); }
  };
  const afterSessionChange = async (event: { type: string }, ctx: ExtensionContext) => {
    run++;
    try { end(ctx, event.type); await install(ctx); } catch { fail(ctx); }
  };
  pi.on("session_before_switch", beforeSessionChange);
  pi.on("session_before_branch", beforeSessionChange);
  pi.on("session_before_tree", beforeSessionChange);
  pi.on("session_before_compact", beforeSessionChange);
  pi.on("session_switch", afterSessionChange);
  pi.on("session_branch", afterSessionChange);
  pi.on("session_tree", afterSessionChange);
  pi.on("session_shutdown", (_event, ctx) => {
    try { end(ctx, "session shutdown"); } finally { unsubscribe?.(); }
  });
  pi.registerCommand("next-step", {
    description: "Optional next-step drafts: on|off|status|model <selector>|effort <level>|data on|off|pick",
    handler: async (args, ctx) => {
      const [action = "status", ...rest] = args.trim().split(/\s+/);
      const value = rest.join(" ");
      if (ctx.mode !== "tui") { ctx.ui.notify("Next-step 仅用于 TUI。", "info"); return; }
      if (failed) { ctx.ui.notify("Next-step UI 已停用，需要重启加载。", "warning"); return; }
      if (action === "pick") { await choose(ctx); return; }
      if (action === "on") { enabled = true; warned = false; outcome = "ready for next completed turn"; }
      else if (action === "off") { end(ctx, "disabled"); enabled = false; }
      else if (action === "model" && value) {
        if (!(value === "current" ? ctx.model : ctx.models.resolve(value))) { ctx.ui.notify(`模型不可用：${value}`, "warning"); return; }
        end(ctx, "model changed"); modelSpec = value; warned = false;
      } else if (action === "effort" && value) {
        const selected = EFFORTS.find(level => level === value);
        if (!selected) { ctx.ui.notify(`effort: ${EFFORTS.join(" | ")}`, "warning"); return; }
        end(ctx, "effort changed"); effort = selected; warned = false;
      } else if (action === "data" && (value === "on" || value === "off")) {
        end(ctx, "collection changed"); dataEnabled = value === "on"; dataFailed = false;
      } else if (action !== "status" && action !== "") {
        ctx.ui.notify("/next-step on|off|status|model <selector>|effort minimal|low|medium|high|xhigh|data on|off|pick", "info"); return;
      }
      const sessionFile = ctx.sessionManager.getSessionFile();
      const location = dataDirectory ? resolve(ctx.cwd, dataDirectory) : sessionFile ? join(dirname(sessionFile), "next-step") : "unavailable in ephemeral session";
      const failure = lastFailure?.session === ctx.sessionManager.getSessionId() ? lastFailure : undefined;
      const tried = failure?.fallbackFrom?.map(attempt => `\n先前出口：${attempt.model} · ${attempt.error}`).join("") ?? "";
      const detail = failure ? `\n最近失败：${failure.at} · ${failure.model} / ${failure.effort} · ${failure.stage}${failure.stopReason ? ` / ${failure.stopReason}` : ""}\n${failure.error}${tried}` : "";
      ctx.ui.notify(`下一步建议：${enabled ? "开启" : "关闭"} · ${modelSpec} / ${effort} · ${outcome}${detail}\n本地采集：${dataEnabled && !dataFailed ? location : "关闭"}（含对话摘录、候选和下一条发送内容，仅存本机）`, "info");
    },
  });
}
