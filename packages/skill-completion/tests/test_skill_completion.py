"""Dollar skill selection through the installed OMP editor and invocation pipeline."""
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import select
import re
import shutil
import struct
import subprocess
import tempfile
import threading
import time
import unittest

import pyte

from test_support import OMP_BIN, extension_path, isolated_env, write_yaml

if os.name == "posix":
    import fcntl
    import pty
    import termios


@unittest.skipUnless(os.name == "posix" and OMP_BIN, "POSIX OMP TUI required")
class SkillCompletionTests(unittest.TestCase):
    def test_dollar_popup_selection_and_native_invocation(self):
        requests = []

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def do_POST(self):
                body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
                if body["model"] == "skill-summary":
                    text = "Use for fixture selection."
                else:
                    if body["model"] != "fixture":
                        raise ValueError(f"Unexpected fixture model: {body['model']}")
                    requests.append(body)
                    text = f"SKILL_REPLY_{len(requests)}"
                item = {"type": "message", "id": "msg", "role": "assistant", "status": "completed",
                        "content": [{"type": "output_text", "text": text, "annotations": []}]}
                response = {"id": "resp", "object": "response", "status": "completed", "output": [item],
                            "usage": {"input_tokens": 100, "output_tokens": 10, "total_tokens": 110}}
                self.send_response(200)
                self.send_header("Content-Type", "text/event-stream")
                self.end_headers()
                for kind, data in [
                    ("response.created", {"response": response | {"status": "in_progress", "output": []}}),
                    ("response.output_item.added", {"output_index": 0, "item": item | {"content": []}}),
                    ("response.output_text.delta", {"output_index": 0, "item_id": "msg", "delta": text}),
                    ("response.output_item.done", {"output_index": 0, "item": item}),
                    ("response.completed", {"response": response}),
                ]:
                    self.wfile.write(f"event: {kind}\ndata: {json.dumps({'type': kind} | data)}\n\n".encode())
                    self.wfile.flush()

        server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        with tempfile.TemporaryDirectory(prefix="omp-skill-completion-") as directory:
            root = Path(directory)
            snapshot = root / "snapshot.json"
            fault = root / "fault"
            for name in ("fixture-alpha", "fixture-beta"):
                skill = root / "skills" / name / "SKILL.md"
                skill.parent.mkdir(parents=True)
                skill.write_text(f"---\nname: {name}\ndescription: Choose {name}\n---\nSKILL_BODY_{name}\n")
            (root / "fixture-file.txt").write_text("File completion fixture\n")
            observer = root / "observer.ts"
            observer.write_text('''
import { writeFileSync, existsSync, unlinkSync } from "node:fs";
export default function(pi) {
 pi.on("session_start",(_event,ctx)=>{
  ctx.ui.addAutocompleteProvider(current=>{
   return {
   getSuggestions:async(...args)=>{
    const result=await current.getSuggestions(...args);
    // Keep filtering pending long enough to distinguish a settled result from the previous popup.
    if(args[0][0]==="/skill:fixture-b") await new Promise(resolve=>setTimeout(resolve,900));
    if(existsSync(''' + json.dumps(str(fault)) + ''') && args[0][0].startsWith("/skill:")) {
     unlinkSync(''' + json.dumps(str(fault)) + ''');
     return {get items(){throw new Error("Injected dollar result failure");}};
    }
    return result;
   },
   applyCompletion:current.applyCompletion.bind(current),
   getForceFileSuggestions:current.getForceFileSuggestions?.bind(current),
   shouldTriggerFileCompletion:current.shouldTriggerFileCompletion?.bind(current),
   getInlineHint:current.getInlineHint?.bind(current),
   trySyncSlashCompletion:current.trySyncSlashCompletion?.bind(current),
   trySyncInlineReplace:current.trySyncInlineReplace?.bind(current),
  };
  });
 });
 pi.registerShortcut("ctrl+alt+s",{description:"Snapshot fixture editor",handler:(ctx)=>{
  writeFileSync(''' + json.dumps(str(snapshot)) + ''',JSON.stringify({text:ctx.ui.getEditorText()}));
 }});
}
''')

            write_yaml(root / "models.yml", {"providers": {"skills-test": {
                "baseUrl": f"http://127.0.0.1:{server.server_port}/v1", "api": "openai-responses",
                "auth": "apiKey", "apiKey": "test-only", "models": [{"id": "fixture", "name": "Skill Fixture",
                "reasoning": False, "input": ["text"], "contextWindow": 100000, "maxTokens": 1024},
                {"id": "skill-summary", "name": "Skill Summary Fixture", "reasoning": False,
                 "input": ["text"], "contextWindow": 100000, "maxTokens": 1024}],
            }}})
            write_yaml(root / "config.yml", {
                "startup": {"setupWizard": False, "checkUpdate": False, "quiet": True},
                "modelRoles": {"smol": "skills-test/skill-summary"},
                "providers": {"cacheWarming": "off"}, "retry": {"enabled": False, "modelFallback": False},
                "compaction": {"enabled": False}, "completion": {"notify": "off"},
                "skills": {"enableSkillCommands": True, "includeSkills": ["fixture-*"]}, "spelling": {"enabled": False},
            })
            env = isolated_env(directory)
            env.update(PI_CODING_AGENT_DIR=directory, TERM="xterm-256color", NOTIFY_DRY_RUN="1")
            env.pop("PI_CONFIG_FILES", None)
            master, slave = pty.openpty()
            fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", 40, 80, 0, 0))
            process = subprocess.Popen([
                OMP_BIN, "--cwd", directory, "--model", "skills-test/fixture", "--tools", "read",
                "--no-extensions", "-e", str(observer), "-e", str(extension_path("skill-completion")),
                "--no-rules", "--no-lsp", "--no-title", "--thinking", "off", "--session-dir", str(root / "sessions"),
            ], env=env, stdin=slave, stdout=slave, stderr=slave, start_new_session=True)
            os.close(slave)
            output = bytearray()
            screen = pyte.Screen(80, 40)
            stream = pyte.Stream(screen)

            def drain(seconds=0.15):
                deadline = time.monotonic() + seconds
                while time.monotonic() < deadline:
                    if select.select([master], [], [], max(0, deadline - time.monotonic()))[0]:
                        try:
                            chunk = os.read(master, 65536)
                        except OSError:
                            break
                        if not chunk:
                            break
                        output.extend(chunk)
                        stream.feed(chunk.decode(errors="replace"))

            def wait_for(text):
                deadline = time.monotonic() + 30
                while text.encode() not in output and time.monotonic() < deadline and process.poll() is None:
                    drain()
                self.assertIn(text.encode(), output, output[-6000:].decode(errors="replace"))

            def send(text):
                os.write(master, text.encode())
                drain(0.3)

            def capture(predicate=lambda state: True):
                deadline = time.monotonic() + 5
                state = None
                while time.monotonic() < deadline:
                    snapshot.unlink(missing_ok=True)
                    send("\x1b\x13")
                    while not snapshot.exists() and time.monotonic() < deadline:
                        drain()
                    self.assertTrue(snapshot.exists(), output[-6000:].decode(errors="replace"))
                    state = json.loads(snapshot.read_text())
                    all_rows = ["".join(screen.buffer[y][x].data for x in range(screen.columns)).rstrip()
                                for y in range(screen.lines)]
                    composer = max((index for index, row in enumerate(all_rows) if row.startswith("╰─")), default=0)
                    rows = all_rows[composer + 1:]
                    state["rows"] = rows
                    state["narrow"] = rows
                    state["active"] = any("Choose fixture-" in row for row in rows)
                    # OMP 19.4 renders accepted skills as chips; compare the command they represent.
                    state["text"] = re.sub(r"✦ (fixture-(?:alpha|beta)(?:/[a-z0-9-]+)?)", r"/skill:\1", state["text"])
                    if predicate(state):
                        return state
                self.fail(f"Editor state did not settle: {state}")

            def filtered_beta(state):
                rows = "\n".join(state["rows"])
                return state["active"] and "fixture-beta" in rows and "fixture-alpha" not in rows

            def clear():
                if capture()["active"]:
                    # Encode Escape as a complete key so it cannot prefix Ctrl+U.
                    send("\x1b[27u")
                    capture(lambda state: not state["active"])
                send("\x15")
                capture(lambda state: state["text"] == "" and not state["active"])

            try:
                wait_for("Skill Fixture")
                send("$")
                state = capture(lambda state: state["active"] and "fixture-alpha" in "\n".join(state["rows"]))
                self.assertEqual(state["text"], "$")
                self.assertTrue(state["active"], state)
                self.assertIn("fixture-alpha", "\n".join(state["rows"]))
                self.assertIn("fixture-beta", "\n".join(state["narrow"]))
                send("fixture-b")
                state = capture(filtered_beta)
                self.assertIn("fixture-beta", "\n".join(state["rows"]))
                self.assertNotIn("fixture-alpha", "\n".join(state["rows"]))
                send("\t")
                self.assertEqual(capture()["text"], "/skill:fixture-beta ")
                send("requested argument\r")
                wait_for("SKILL_REPLY_1")
                serialized = json.dumps(requests[0])
                self.assertIn("SKILL_BODY_fixture-beta", serialized)
                self.assertIn("requested argument", serialized)

                send("Please $fixture-a suffix")
                send("\x1b[D" * len(" suffix"))
                send("\t")
                send("\r")
                self.assertEqual(capture()["text"], "Please /skill:fixture-alpha  suffix")
                self.assertEqual(len(requests), 1, "Accepting a skill must not submit the draft")
                send("\r")
                wait_for("SKILL_REPLY_2")
                self.assertIn("SKILL_BODY_fixture-alpha", json.dumps(requests[-1]))
                self.assertIn("Please", json.dumps(requests[-1]))
                self.assertIn("suffix", json.dumps(requests[-1]))
                send("$")
                send("\x1b")
                state = capture()
                self.assertEqual(state["text"], "$")
                self.assertFalse(state["active"])
                clear()

                for literal in ("$HOME", "${HOME}", "$(pwd)", "\\$fixture", "!echo $fixture", "`$fixture", "$99", "$unknown"):
                    with self.subTest(literal=literal):
                        send(literal)
                        state = capture()
                        self.assertEqual(state["text"], literal)
                        self.assertFalse(state["active"], state)
                    clear()
                send("/skill:fixture-a")
                send("\t")
                self.assertEqual(capture()["text"], "/skill:fixture-alpha ")
                clear()
                send("@fixture-file")
                send("\t")
                self.assertEqual(capture()["text"], "@fixture-file.txt ")
                clear()
                for sigil, prose in (("¥", ""), ("￥", "检查 ")):
                    with self.subTest(sigil=sigil):
                        send(prose)
                        send(sigil)
                        state = capture(lambda state: state["active"] and "fixture-alpha" in "\n".join(state["rows"]))
                        self.assertEqual(state["text"], prose + sigil)
                        self.assertTrue(state["active"], state)
                        self.assertIn("fixture-alpha", "\n".join(state["rows"]))
                        send("100")
                        state = capture(lambda state: not state["active"])
                        self.assertEqual(state["text"], prose + sigil + "100")
                        self.assertFalse(state["active"], state)
                        clear()
                        send(prose)
                        send(sigil)
                        send("fixture-b")
                        state = capture(filtered_beta)
                        self.assertIn("fixture-beta", "\n".join(state["rows"]))
                        self.assertNotIn("fixture-alpha", "\n".join(state["rows"]))
                        send("\r")
                        self.assertEqual(capture()["text"], prose + "/skill:fixture-beta ")
                        next_reply = len(requests) + 1
                        send("yuan argument\r")
                        wait_for(f"SKILL_REPLY_{next_reply}")
                        self.assertIn("SKILL_BODY_fixture-beta", json.dumps(requests[-1]))
                        self.assertIn("yuan argument", json.dumps(requests[-1]))
                        if prose:
                            self.assertIn(prose.strip(), json.dumps(requests[-1], ensure_ascii=False))

                for sigil in ("$", "¥", "￥"):
                    send("> xxx")
                    send("\n")
                    send("\n")
                    send(sigil)
                    state = capture(lambda state: state["active"] and "fixture-alpha" in "\n".join(state["rows"]))
                    self.assertEqual(state["text"], "> xxx\n\n" + sigil)
                    send("fixture-b")
                    state = capture(filtered_beta)
                    self.assertNotIn("fixture-alpha", "\n".join(state["rows"]))
                    send("\t")
                    self.assertEqual(capture()["text"], "> xxx\n\n/skill:fixture-beta ")
                    before = len(requests)
                    send("quoted argument\r")
                    wait_for(f"SKILL_REPLY_{before + 1}")
                    body = json.dumps(requests[-1], ensure_ascii=False)
                    self.assertIn("> xxx", body)
                    self.assertIn("SKILL_BODY_fixture-beta", body)
                    self.assertIn("quoted argument", body)

                fault.write_text("inject once")
                send("$")
                state = capture(lambda state: not fault.exists() and not state["active"])
                self.assertFalse(fault.exists(), "Fault injection did not reach the completion path")
                self.assertEqual(state["text"], "$")
                self.assertFalse(state["active"])
                clear()
                next_reply = len(requests) + 1
                send("Still works after failure\r")
                wait_for(f"SKILL_REPLY_{next_reply}")
                self.assertIn("Still works after failure", json.dumps(requests[-1]))
                send("/new\r")
                drain(1)
                send("$")
                self.assertFalse(capture()["active"])
                clear()
                send("/skill:fixture-a")
                send("\t")
                self.assertEqual(capture()["text"], "/skill:fixture-alpha ")
                print("Real OMP: dollar popup, filtering, selection, native skill body/args, draft suffix, shell exclusions, native file/slash completion and failure recovery passed")
            finally:
                if process.poll() is None:
                    os.write(master, b"\x03\x03")
                    drain(1)
                if process.poll() is None:
                    process.terminate()
                process.wait(timeout=10)
                os.close(master)


if __name__ == "__main__":
    unittest.main()
