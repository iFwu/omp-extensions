"""Optional display failures must preserve the same OMP process and conversation."""
from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import select
import shutil
import struct
import subprocess
import tempfile
import threading
import time
import unittest

from test_support import OMP_BIN, extension_path, isolated_env, set_grouping_time, write_grouping_clock, write_yaml

if os.name == "posix":
    import fcntl
    import pty
    import termios


@unittest.skipUnless(os.name == "posix" and OMP_BIN, "POSIX OMP TUI required")
class ExtensionIsolationTests(unittest.TestCase):
    @contextmanager
    def session(self, *extensions, gated_final=False, stream_chunks=False):
        requests = []
        gate = threading.Event()
        gate.set()
        blocked = [None]
        with tempfile.TemporaryDirectory(prefix="omp-isolation-") as directory:
            root = Path(directory)
            (root / "input.txt").write_text("LOCAL_TOOL_RESULT\n")

            class Handler(BaseHTTPRequestHandler):
                def log_message(self, *args):
                    pass

                def do_POST(self):
                    requests.append(json.loads(self.rfile.read(int(self.headers["Content-Length"]))))
                    turn = len(requests)
                    if turn == blocked[0] and not gate.wait(20):
                        self.send_error(504)
                        return
                    text = "BEFORE_TOOLS" if turn == 1 else "LIVE_BODY" if turn == 2 else f"FOLLOWUP_{turn}_OK"
                    if stream_chunks and turn == 2:
                        text = "STREAM_BODY " + " ".join(f"chunk{n}" for n in range(24))
                    long_final = gated_final and turn == 1
                    if long_final:
                        text = "FINAL_STREAM_START\nFINAL_STREAM_END"
                    output = [{"type": "message", "id": f"msg_{turn}", "role": "assistant", "status": "completed",
                               "phase": "final_answer" if long_final or turn >= 3 else "commentary",
                               "content": [{"type": "output_text", "text": text, "annotations": []}]}]
                    if turn == 1 and not long_final:
                        output += [{"type": "function_call", "id": f"fc_{i}", "call_id": f"call_{i}", "name": "read",
                                    "status": "completed", "arguments": json.dumps({"path": str(root / "input.txt"), "i": "Reading fixture"})}
                                   for i in range(3)]
                    if turn == 2:
                        output.insert(0, {"type": "reasoning", "id": "rs_before", "summary": [{"type": "summary_text", "text": "Initial reasoning"}]})
                        output.append({"type": "reasoning", "id": "rs_after", "summary": [{"type": "summary_text", "text": "Continued reasoning"}]})
                    response = {"id": f"resp_{turn}", "object": "response", "status": "completed", "output": output,
                                "usage": {"input_tokens": 100, "output_tokens": 20, "total_tokens": 120}}
                    self.send_response(200)
                    self.send_header("Content-Type", "text/event-stream")
                    self.end_headers()

                    def event(kind, **data):
                        self.wfile.write((f"event: {kind}\ndata: " + json.dumps({"type": kind, **data}) + "\n\n").encode())
                        self.wfile.flush()

                    try:
                        event("response.created", response=response | {"status": "in_progress", "output": []})
                        for index, item in enumerate(output):
                            initial = item | ({"summary": []} if item["type"] == "reasoning" else
                                              {"content": []} if item["type"] == "message" else {"arguments": ""})
                            event("response.output_item.added", output_index=index, item=initial)
                            if item["type"] == "reasoning":
                                event("response.reasoning_summary_part.added", output_index=index, item_id=item["id"], summary_index=0,
                                      part={"type": "summary_text", "text": ""})
                                event("response.reasoning_summary_text.delta", output_index=index, item_id=item["id"], summary_index=0,
                                      delta=item["summary"][0]["text"])
                                time.sleep(0.3)
                            elif item["type"] == "message":
                                if long_final:
                                    event("response.output_text.delta", output_index=index, item_id=item["id"], delta="FINAL_STREAM_START\n")
                                    if not gate.wait(20):
                                        return
                                    event("response.output_text.delta", output_index=index, item_id=item["id"], delta="FINAL_STREAM_END")
                                else:
                                    if stream_chunks and turn == 2:
                                        for number, chunk in enumerate(text.split(" ")):
                                            event("response.output_text.delta", output_index=index, item_id=item["id"], delta=(" " if number else "") + chunk)
                                            time.sleep(0.4 if number % 6 == 5 else 0.12)
                                        time.sleep(0.5)
                                    else:
                                        event("response.output_text.delta", output_index=index, item_id=item["id"], delta=text)
                            else:
                                event("response.function_call_arguments.delta", output_index=index, item_id=item["id"], delta=item["arguments"])
                            event("response.output_item.done", output_index=index, item=item)
                        event("response.completed", response=response)
                    except (BrokenPipeError, ConnectionResetError):
                        pass

            server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
            threading.Thread(target=server.serve_forever, daemon=True).start()
            write_yaml(root / "models.yml", {"providers": {"isolation": {
                "baseUrl": f"http://127.0.0.1:{server.server_port}/v1", "api": "openai-responses", "auth": "apiKey",
                "apiKey": "test-only-key", "models": [{"id": "fixture", "name": "Isolation Fixture", "reasoning": True,
                "input": ["text"], "contextWindow": 100000, "maxTokens": 1024}],
            }}})
            write_yaml(root / "config.yml", {
                "startup": {"setupWizard": False, "checkUpdate": False, "quiet": True},
                "display": {"toolActivity": "hidden"}, "hideThinkingBlock": True,
                "providers": {"cacheWarming": "off"}, "retry": {"enabled": False, "modelFallback": False},
                "compaction": {"enabled": False}, "completion": {"notify": "off"},
            })
            write_yaml(root / "shared.yml", {"display": {"toolActivity": "hidden"}})
            write_yaml(root / "keybindings.yml", {"app.tools.toggleVisibility": "Ctrl+O"})
            injector = root / "injector.ts"
            injector.write_text('''
import { defineRolePainter, painterFor } from "@oh-my-pi/pi-tui/term/paint";
import { lookup } from "@oh-my-pi/pi-coding-agent/config/registry";
export default function(pi) {
 let grouping=false, queue=false, visibility=false, visibilityNow=false, ask="", askRecords=0;
 const stringify=JSON.stringify;
 JSON.stringify=function(value,replacer,space) {
   if(grouping && Array.isArray(value) && value.length===3 && typeof value[0]==="number" && typeof value[2]==="string") {
     grouping=false;
     throw new Error("Injected grouping display failure");
   }
   return stringify.call(this,value,replacer,space);
 };
 const startsWith=String.prototype.startsWith;
 String.prototype.startsWith=function(search,...args) {
   if(grouping && typeof search==="string" && startsWith.call(search,"\\n\\n**")) {
     grouping=false;
     throw new Error("Injected grouping display failure");
   }
   return startsWith.call(this,search,...args);
 };
 const trim=String.prototype.trim;
 String.prototype.trim=function(...args) {
   if(false) {
     ask="";
     throw new Error("Injected Ask factory failure");
   }
   return trim.apply(this,args);
 };
 const split=String.prototype.split;
 String.prototype.split=function(...args) {
   if((ask==="render"||ask==="factory") && this.valueOf().includes("QUESTION: Storage mode")) {
     ask="";
     throw new Error(ask==="factory"?"Injected Ask factory failure":"Injected Ask render failure");
   }
   return split.apply(this,args);
 };
 const toolActivity=lookup("display.toolActivity");
 const get=toolActivity.get;
 toolActivity.get=function(...args) {
   if(ask==="factory") {
     ask="";
     throw new Error("Injected Ask factory failure");
   }
   return get.apply(this,args);
 };
 pi.on("session_start",(_event,ctx)=>{
   ctx.ui.onTerminalInput(data=>{
     if(visibility && data==="\\x0f") visibilityNow=true;
   });
 });
 function armQueuePainter() {
   const probe={kind:"col",props:()=>({term:{role:"omp.queue"}})};
   const original=painterFor(probe);
   if(!original) throw new Error("Queue painter unavailable");
   defineRolePainter("col","omp.queue",(node,cx)=>{
     const armed=queue || (visibility && visibilityNow);
     if(armed) {
       queue=false; visibility=false; visibilityNow=false;
       const theme=new Proxy(cx.theme,{get(target,property,receiver) {
         const value=Reflect.get(target,property,receiver);
         if(property!=="style") return value;
         return (...args)=>{
           if(String(args[1]).includes("▌")) throw new Error("Injected queue styling failure");
           return value.apply(target,args);
         };
       }});
       return original(node,{...cx,theme});
     }
     return original(node,cx);
   });
 }
 pi.registerCommand("ask-record", {description:"Insert an Ask history fixture",handler:(answer,ctx)=>{
   pi.sendMessage({customType:"dotfiles.ask-history",content:"QUESTION: Followup marker\\nANSWER: UNIQUE_ANSWER_"+(++askRecords),display:true});
   ctx.ui.setWidget("ask-record-pulse",["Ask record inserted"]);
 }});
 pi.registerCommand("inject-failure", {description:"Inject an isolated display failure",handler:(mode,ctx)=>{
   if(mode==="grouping") grouping=true;
   if(mode==="queue") {queue=true;armQueuePainter();}
   if(mode==="visibility") {visibility=true;visibilityNow=false;armQueuePainter();}
   if(mode.startsWith("ask-")) {
     const requested=mode.slice(4);
     pi.sendMessage({customType:"dotfiles.ask-history",content:"QUESTION: Storage mode\\nANSWER: Keep",display:true});
     queueMicrotask(()=>{ask=requested});
   }
   ctx.ui.setWidget("injection-pulse",["Fault armed: "+mode]);
 }});
 pi.on("session_shutdown",()=>{
   JSON.stringify=stringify;
   String.prototype.startsWith=startsWith;
   String.prototype.trim=trim;
   String.prototype.split=split;
   toolActivity.get=get;
 });
}
''')
            capture = root / "capture.ts"
            capture.write_text('''
import { appendFileSync, writeFileSync } from "node:fs";
export default function(pi) {
 const timestamps=new Set();
 const captured=new Map();
 writeFileSync(new URL("./frames.jsonl",import.meta.url),"");
 pi.registerAssistantTextRenderer(context=>{
   const text=context.text.replace(/\\*\\*/g,"");
   captured.set(String(context.message.timestamp)+":"+context.contentIndex,text);
   if(context.streaming) appendFileSync(new URL("./frames.jsonl",import.meta.url),JSON.stringify(text.split(/\\r?\\n/))+"\\n");
 });
 pi.on("message_start",event=>{
   if(event.message.role==="assistant" && typeof event.message.timestamp==="number") timestamps.add(event.message.timestamp);
 });
 pi.registerCommand("capture-transcript", {description:"Inspect native transcript",handler:(_args,ctx)=>{
   for(const timestamp of timestamps) {
     try { ctx.ui.rerenderMessage(timestamp); } catch {}
   }
   writeFileSync(new URL("./host-clock.json",import.meta.url),JSON.stringify({monotonic:performance.now(),wall:Date.now()}));
   setTimeout(()=>{
     const blocks=[...captured.entries()].sort((a,b)=>{
       const [at,ai]=a[0].split(":").map(Number),[bt,bi]=b[0].split(":").map(Number);
       return at-bt || ai-bi;
     }).map(([,text])=>text.split(/\\r?\\n/).filter(line=>line.trim()));
     writeFileSync(new URL("./snapshot.json",import.meta.url),JSON.stringify(blocks));
   },200);
 }});
}
''')
            if stream_chunks:
                observer = root / "frames.ts"
                observer.write_text('''
import { TranscriptContainer } from "@oh-my-pi/pi-tui/chrome/transcript-container";
import { AssistantMessageComponent } from "@oh-my-pi/pi-tui/chat/assistant-message";
import { appendFileSync } from "node:fs";
export default function(pi) {
 pi.on("session_start",(_event,ctx)=>{
  ctx.ui.setWidget("frame-observer",tui=>{
   const seen=new WeakSet();
   tui.addPaintListener(()=>{
    for(const root of tui.children) if(root instanceof TranscriptContainer) {
     for(const child of root.children) if(child instanceof AssistantMessageComponent && !seen.has(child)) {
      seen.add(child);
      const render=child.render;
      child.render=function(width) {
       const rows=render.call(this,width);
       appendFileSync(new URL("./frames.jsonl",import.meta.url),JSON.stringify(rows.map(row=>Bun.stripANSI(row)))+"\\n");
       return rows;
      };
     }
    }
   });
   return {render:()=>[],invalidate(){}};
  });
  ctx.ui.setWidget("frame-observer",undefined);
 });
}
''')
            env = isolated_env(directory)
            env.update(PI_CODING_AGENT_DIR=directory, TERM="xterm-256color", NOTIFY_DRY_RUN="1")
            env["PI_CONFIG_FILES"] = str(root / "shared.yml")
            master, slave = pty.openpty()
            fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", 45, 100, 0, 0))
            command = [OMP_BIN, "--cwd", directory, "--model", "isolation/fixture", "--tools", "read",
                       "--no-extensions", "-e", str(injector), "--no-skills", "--no-rules", "--no-lsp", "--no-title", "--thinking", "low"]
            for extension in extensions:
                entrypoint = write_grouping_clock(root) if extension == "transcript-grouping" else extension_path(extension)
                command.extend(["-e", str(entrypoint)])
            # The capture renderer must run after the extension transforms it inspects.
            command.extend(["-e", str(capture)])
            process = subprocess.Popen(command, env=env, stdin=slave, stdout=slave, stderr=slave, start_new_session=True)
            os.close(slave)
            output = bytearray()

            def drain():
                if select.select([master], [], [], 0.05)[0]:
                    try:
                        output.extend(os.read(master, 65536))
                    except OSError:
                        pass

            def until(predicate, label, timeout=15):
                deadline = time.monotonic() + timeout
                while time.monotonic() < deadline:
                    drain()
                    if predicate():
                        return
                    if process.poll() is not None:
                        if predicate():
                            return
                        break
                self.fail(f"{label}; exit={process.poll()}; output={output[-6000:].decode(errors='replace')}")

            def see(text):
                until(lambda: text.encode() in output, text)

            def send(text, submit=True):
                os.write(master, text.encode() + (b"\r" if submit else b""))

            def settled(turn, timeout=15):
                expected = "FINAL_STREAM_START\nFINAL_STREAM_END" if gated_final and turn == 1 else (
                    "LIVE_BODY" if turn == 2 else f"FOLLOWUP_{turn}_OK")
                if stream_chunks and turn == 2:
                    expected = "STREAM_BODY " + " ".join(f"chunk{n}" for n in range(24))
                until(lambda: any(json.loads(line).get("message", {}).get("role") == "assistant" and
                      json.loads(line).get("message", {}).get("stopReason") == "stop" and
                      any(block.get("text") == expected
                          for block in json.loads(line)["message"].get("content", []))
                      for path in (root / "sessions").rglob("*.jsonl") for line in path.read_text().splitlines()), "settled reply", timeout)

            try:
                see("Isolation Fixture")
                yield root, process, requests, gate, blocked, send, see, until, settled, output
            finally:
                gate.set()
                if process.poll() is None:
                    process.kill()
                process.wait(timeout=5)
                os.close(master)
                server.shutdown()
                server.server_close()

    def test_bundle_preserves_input_and_grouping_after_ask_styling_failure(self):
        with self.session("composer", "transcript-grouping", "ask-history", "skill-completion", "model-switch") as (
                root, process, requests, gate, blocked, send, see, until, settled, output):
            send("/inject-failure ask-factory")
            see("ANSWER: Keep")
            see("Ask history styling disabled after an error")
            send("BUNDLE_INPUT_UNCHANGED ￥100")
            settled(2)
            self.assertIn("BUNDLE_INPUT_UNCHANGED ￥100", json.dumps(requests[0], ensure_ascii=False))
            self.assertNotIn("QUESTION: Storage mode", json.dumps(requests))
            send("/capture-transcript")
            until(lambda: (root / "snapshot.json").exists(), "bundle transcript after Ask failure")
            rows = json.loads((root / "snapshot.json").read_text())
            body = "\n".join(row for message in rows for row in message)
            self.assertIn("3 tools", body)
            self.assertIn("LIVE_BODY", body)
            send("Continue with the other extensions still active.")
            settled(3)
            self.assertNotIn("Grouping disabled", output.decode(errors="replace"))

    def test_grouping_live_thinking_and_fault_do_not_interrupt_followups(self):
        with self.session("transcript-grouping") as (root, process, requests, gate, blocked, send, see, until, settled, output):
            send("Exercise hidden thinking and grouping.")
            settled(2)
            send("/capture-transcript")
            until(lambda: (root / "snapshot.json").exists(), "grouped native transcript")
            snapshot = json.loads((root / "snapshot.json").read_text())
            body = "\n".join(row for message in snapshot for row in message)
            self.assertIn("3 tools", body)
            self.assertIn("LIVE_BODY", body)
            self.assertNotIn("Grouping disabled", output.decode(errors="replace"))
            send("/inject-failure grouping")
            set_grouping_time(root, 10_000)
            send("Continue after the display failure.")
            see("Grouping disabled after an error")
            settled(3)
            send("/grouping")
            see("Grouping is disabled after an error")
            send("/new")
            see("New session started")
            send("Continue in a new conversation.")
            settled(4)
            self.assertIsNone(process.poll())
            self.assertNotIn("dotfiles.grouping", json.dumps(requests))

    def test_queue_fault_preserves_queued_delivery(self):
        with self.session("composer") as (root, process, requests, gate, blocked, send, see, until, settled, output):
            send("Complete the first turn.")
            settled(2)
            blocked[0] = 3
            gate.clear()
            send("Start a blocking turn.")
            until(lambda: len(requests) == 3, "blocked request")
            send("/inject-failure queue")
            see("Fault armed: queue")
            send("QUEUED_MESSAGE_SURVIVES")
            see("Queue enhancements disabled after an error")
            see("QUEUED_MESSAGE_SURVIVES")
            gate.set()
            settled(4)
            last_input = requests[-1]["input"]
            user_texts = [part.get("text", "") for item in last_input if item.get("role") == "user"
                          for part in item.get("content", []) if part.get("type") == "input_text"]
            self.assertEqual(sum(text.count("QUEUED_MESSAGE_SURVIVES") for text in user_texts), 1)
            self.assertIsNone(process.poll())

    def test_visibility_microtask_fault_preserves_native_toggle_and_followup(self):
        with self.session("composer") as (root, process, requests, gate, blocked, send, see, until, settled, output):
            send("Complete the first turn.")
            settled(2)
            blocked[0] = 3
            gate.clear()
            send("Start a blocking turn.")
            until(lambda: len(requests) == 3, "blocked request")
            send("/inject-failure visibility")
            see("Fault armed: visibility")
            send("\x0f", submit=False)
            send("QUEUED_AFTER_TOGGLE")
            see("Queue enhancements disabled after an error")
            see("QUEUED_AFTER_TOGGLE")
            gate.set()
            settled(4)
            self.assertIsNone(process.poll())

    def test_ask_lazy_render_fault_preserves_answers_and_followup(self):
        with self.session("ask-history") as (root, process, requests, gate, blocked, send, see, until, settled, output):
            send("/ask-record")
            see("ANSWER: UNIQUE_ANSWER_1")
            send("Continue after the unfaulted Ask record.")
            settled(2)
            self.assertIsNone(process.poll())
            self.assertNotIn("UNIQUE_ANSWER_1", json.dumps(requests))
        with self.session("ask-history") as (root, process, requests, gate, blocked, send, see, until, settled, output):
            send("/inject-failure ask-render")
            see("ANSWER: Keep")
            see("Ask history styling disabled after an error")
            send("/ask-record")
            see("ANSWER: UNIQUE_ANSWER_1")
            send("Continue after the Ask display failure.")
            settled(2)
            self.assertIsNone(process.poll())
            payload = json.dumps(requests)
            self.assertNotIn("QUESTION: Storage mode", payload)
            self.assertNotIn("UNIQUE_ANSWER_1", payload)

    def test_streamed_gap_marker_stays_visible_on_every_frame(self):
        with self.session("transcript-grouping", stream_chunks=True) as (root, process, requests, gate, blocked, send, see, until, settled, output):
            send("Stream commentary after tool work.")
            settled(2)
            frames = [json.loads(line) for line in (root / "frames.jsonl").read_text().splitlines()]
            visible = [rows for rows in frames if any("STREAM_BODY" in row for row in rows)]
            # Inspect actual render calls during streaming, not a post-completion snapshot.
            self.assertGreaterEqual(len({"\n".join(rows) for rows in visible}), 5)
            missing = [rows for rows in visible if not any("3 tools" in row for row in rows)]
            self.assertFalse(missing, f"3 tools disappeared in {len(missing)}/{len(visible)} streaming frames; first={missing[:1]}")
            self.assertNotIn("Grouping disabled", output.decode(errors="replace"))
            print(f"Real OMP: 3 tools stable in all {len(visible)} streaming frames")
            send("Continue after streaming.")
            settled(3)

    def test_final_crossing_two_minutes_during_stream_gets_completed_marker(self):
        with self.session("transcript-grouping", gated_final=True) as (root, process, requests, gate, blocked, send, see, until, settled, output):
            gate.clear()
            send("Stream a final answer across the two-minute threshold.")
            see("FINAL_STREAM_START")
            snapshot_path = root / "snapshot.json"
            host_clock_path = root / "host-clock.json"
            send("/capture-transcript")
            until(lambda: snapshot_path.exists() and host_clock_path.exists(), "early final snapshot")
            self.assertNotIn("Done", snapshot_path.read_text())
            host_before = json.loads(host_clock_path.read_text())
            set_grouping_time(root, 121000)
            gate.set()
            settled(1)
            snapshot_path.unlink()
            host_clock_path.unlink()
            send("/capture-transcript")
            until(lambda: snapshot_path.exists() and host_clock_path.exists(), "completed final snapshot")
            rows = [row for message in json.loads(snapshot_path.read_text()) for row in message]
            marker = next(row for row in rows if "Done" in row)
            self.assertRegex(marker, r"^══ Done · 2m01s ═+$")
            self.assertNotIn("✦", "\n".join(rows))
            self.assertIn("FINAL_STREAM_START", "\n".join(rows))
            self.assertIn("FINAL_STREAM_END", "\n".join(rows))
            host_after = json.loads(host_clock_path.read_text())
            self.assertGreater(host_after["monotonic"], host_before["monotonic"])
            for clock in ("monotonic", "wall"):
                elapsed = host_after[clock] - host_before[clock]
                self.assertGreaterEqual(elapsed, 0)
                self.assertLess(elapsed, 120000, f"grouping clock leaked into host {clock} clock")
            self.assertNotIn("Grouping disabled", output.decode(errors="replace"))
            send("Continue after the long final.")
            settled(2)
            self.assertIsNone(process.poll())
            print(f"Real OMP: gated final completed at grouping time 121000ms -> {marker.strip()}")


if __name__ == "__main__":
    unittest.main()
