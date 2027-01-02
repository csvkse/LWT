import hashlib
import http.client
import json
from pathlib import Path
import socket
import tempfile
import threading
import time
import unittest

import worker


FAKE = '''
import sys, json, time
from pathlib import Path
if "render" in sys.argv:
    assert "--view" in sys.argv and "maxPoints=4" in sys.argv
    print(json.dumps(dict(ok=True, prompts=[dict(id="archive/notes", version="20270101-001", sha256="a"*16)],
                          truncated=False, markdown="最多 4")))
    sys.exit()
assert "--full" in sys.argv and "--no-advisor" in sys.argv
task = json.loads(Path(sys.argv[sys.argv.index("--task")+1]).read_text())
assert task["allowWrites"] is False and task["constraints"]["isolateMcp"]
assert "保留时间码" in task["prompt"] and "最多 4" in task["prompt"]
profile = sys.argv[sys.argv.index("--profile")+1]
if profile == "critic":
    assert "--specialist" in sys.argv and "@archive" in sys.argv and "复核" in task["prompt"]
if task["taskId"] == "slow":
    time.sleep(10)
if task["taskId"] == "bad":
    print("secret error")
else:
    print(json.dumps({"ok": True, "runId": "ao-review" if profile=="critic" else "ao-1", "usage":{"input_tokens":3,"outputTokens":2,"costUsd":0.01}, "observedModel": "example",
        "text": json.dumps({"summary":"ok","chapters":[{"title":"chapter","paragraph":1,"evidence":"proof"}]})}))
'''


class WorkerTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        root = Path(tmp.name)
        fake = root / "agentctl.py"
        fake.write_text(FAKE)
        config = json.loads(Path(__file__).with_name("config.example.json").read_text())
        config["agentctl"] = str(fake)
        self.approved = root / "approved"
        self.approved.mkdir()
        config.update(approvedDir=str(self.approved), specialists=["@archive"],
                      aoTemplates={"archive/notes@20270101-001":"a"*16})
        config["profiles"].append("critic")
        self.socket = str(root / "worker.sock")
        self.server = worker.Server(self.socket, worker.Worker(config, Path(__file__).parent.resolve()))
        thread = threading.Thread(target=self.server.serve_forever, args=(0.02,))
        thread.start()
        self.addCleanup(self.server.server_close)
        self.addCleanup(self.server.shutdown)
        self.req = dict(revision=self.server.worker.revision, id="demo", profile=config["profiles"][0], skills=list(config["skills"]),
                        promptTemplate=next(iter(config["templates"])), promptVars={"maxPoints":4},
                        text="proof", timeoutSeconds=3)

    def call(self, path, body=None):
        conn = http.client.HTTPConnection("localhost")
        conn.sock = socket.socket(socket.AF_UNIX)
        conn.sock.settimeout(5)
        conn.sock.connect(self.socket)
        try:
            conn.request("GET" if body is None else "POST", path, None if body is None else json.dumps(body))
            resp = conn.getresponse()
            return resp.status, json.loads(resp.read())
        finally:
            conn.close()

    def test_run(self):
        status, caps = self.call("/capabilities")
        self.assertEqual((status, caps["skills"]), (200, self.req["skills"]))
        status, result = self.call("/run", self.req)
        self.assertEqual((status, result["summary"], result["model"], result["runId"]), (200, "ok", "example", "ao-1"))

    def test_validation(self):
        for change in (dict(skills=["../foo"]), dict(promptTemplate="unknown"), dict(profile="other"),
                       dict(promptVars={"maxPoints":True}), dict(path="/tmp"), dict(revision="stale"), dict(id="../x")):
            self.assertEqual(self.call("/run", self.req | change)[0], 400)
        status, err = self.call("/run", self.req | dict(id="bad"))
        self.assertEqual(status, 502)
        self.assertNotIn("secret", str(err))

    def test_cancel(self):
        result = []
        t = threading.Thread(target=lambda: result.append(self.call("/run", self.req | dict(id="slow"))))
        t.start()
        for _ in range(100):
            if self.server.worker.active:
                break
            time.sleep(.01)
        self.assertEqual(self.call("/run", self.req)[0], 409)
        self.assertEqual(self.call("/cancel/slow", {})[0], 200)
        t.join(4)
        self.assertEqual(result[0][0], 409)

    def test_timeout(self):
        self.assertEqual(self.call("/run", self.req | dict(id="slow", timeoutSeconds=1))[0], 504)

    def test_dynamic_skills(self):
        raw = "保留时间码".encode()
        ref = "demo@" + hashlib.sha256(raw).hexdigest()[:16]
        d = self.approved / ref
        d.mkdir()
        (d/"SKILL.md").write_bytes(raw)
        caps = self.call("/capabilities")[1]
        self.assertIn(ref, caps["skills"])
        req = self.req | {"skills":[ref]}
        self.assertEqual(self.call("/run", req)[0], 400)
        self.assertEqual(self.call("/run", req | {"revision":caps["revision"]})[0], 200)
        (d/"SKILL.md").write_text("drift")
        self.assertNotIn(ref, self.call("/capabilities")[1]["skills"])

    def test_review(self):
        req = self.req | dict(reviewProfile="critic", specialists=["@archive"],
                              promptTemplate="archive/notes@20270101-001", text=("proof"+"x"*60000+"\n")*3)
        status, result = self.call("/run", req)
        self.assertEqual(status, 200)
        self.assertEqual(result["reviewRunId"], "ao-review")
        self.assertEqual(result["usage"], {"inputTokens":18, "outputTokens":12, "costUsd":.06})
        self.assertEqual([c["paragraph"] for c in result["chapters"]], [1,2,3])
        self.assertEqual(self.call("/run", req | dict(specialists=["@bad"]))[0], 400)
