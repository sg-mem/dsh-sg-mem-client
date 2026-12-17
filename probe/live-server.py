#!/usr/bin/env python3
"""起一个临时 sg-mem 服务（桩 LLM），跑 `probe/probe-live.mjs`，然后收摊。

用法：
    python3 probe/live-server.py

环境：
    SG_MEM_SERVER_DIR  服务端仓库（默认 /data/ai/sg-mem/sg-mem-server）
    SG_MEM_KEEP=1      跑完保留临时目录（排查用）
"""

from __future__ import annotations

import json
import os
import shutil
import socket
import subprocess
import sys
import tempfile
import threading
import time
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

SERVER_DIR = os.environ.get("SG_MEM_SERVER_DIR", "/data/ai/sg-mem/sg-mem-server")
sys.path.insert(0, SERVER_DIR)

from server.app import create_app  # noqa: E402
from server.repositories import registry  # noqa: E402
from server.services import setup  # noqa: E402
import uvicorn  # noqa: E402


class StubLLM(BaseHTTPRequestHandler):
    """OpenAI 兼容的最小桩：记忆召回给文本，决策给 JSON。"""

    def log_message(self, *_args):  # noqa: A003
        pass

    def do_POST(self):  # noqa: N802
        length = int(self.headers.get("content-length") or 0)
        body = json.loads(self.rfile.read(length).decode("utf-8"))
        prompt = "\n".join(str(item.get("content")) for item in body.get("messages") or [])
        if '"options"' in prompt:
            content = json.dumps({"selected": "方案 B", "answer": "探针选择方案 B",
                                  "rationale": "证据与上下文支持 B", "confidence": 0.8},
                                 ensure_ascii=False)
        else:
            content = "探针召回：记忆里提到过探针正文。"
        data = json.dumps({"choices": [{"message": {"content": content}}]},
                          ensure_ascii=False).encode("utf-8")
        self.send_response(200)
        self.send_header("content-type", "application/json")
        self.send_header("content-length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)


def free_port() -> int:
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        return sock.getsockname()[1]


def main() -> int:
    tmp = tempfile.mkdtemp(prefix="sg-mem-live-")
    data_dir = os.path.join(tmp, "data")
    os.makedirs(data_dir, exist_ok=True)

    llm_server = ThreadingHTTPServer(("127.0.0.1", 0), StubLLM)
    threading.Thread(target=llm_server.serve_forever, daemon=True).start()
    llm_base = f"http://127.0.0.1:{llm_server.server_address[1]}/v1"

    port = free_port()
    config = {
        "host": "127.0.0.1",
        "port": port,
        "data_dir": data_dir,
        "config_path": os.path.join(tmp, "service.json"),
        "embedding": {},
        "llm": {},
        "agent": {"enabled": True, "baseURL": llm_base, "model": "stub", "apiKey": ""},
        "providers": {"embedding": [], "llm": []},
        "providerDefaults": {"embedding": "", "llm": "", "agent": ""},
        "capture": {"enabled": True},
        "trash": {"enabled": True, "path": "trash", "retentionDays": 30, "autoPurge": True},
        "spaces": {"maxPerUser": 0, "defaultMemoryAccess": "self"},
        "auth": {"sessionTtlHours": 8, "minPasswordLength": 6},
        "defaults": {},
    }

    boot = setup.bootstrap_admin(config, "probe-admin", "probe-pass-123")
    if not boot.get("ok"):
        print("引导管理员失败：", boot, file=sys.stderr)
        return 1
    space_id = boot["space"]["id"]
    user_id = boot["user"]["id"]
    key = registry.create_key(data_dir, user_id, "probe-live",
                              [{"spaceId": space_id, "permission": "write"}])
    token = key["token"]

    app = create_app(config)
    server = uvicorn.Server(uvicorn.Config(app, host="127.0.0.1", port=port, log_level="error"))
    thread = threading.Thread(target=server.run, daemon=True)
    thread.start()

    base = f"http://127.0.0.1:{port}"
    for _ in range(100):
        try:
            with urllib.request.urlopen(base + "/health", timeout=1) as response:
                if response.status == 200:
                    break
        except Exception:  # noqa: BLE001 - 还没起来
            time.sleep(0.05)
    else:
        print("临时服务没有起来", file=sys.stderr)
        return 1

    env = dict(os.environ, SG_MEM_BASE=base, SG_MEM_KEY=token, SG_MEM_SPACE=space_id)
    probe = os.path.join(os.path.dirname(os.path.abspath(__file__)), "probe-live.mjs")
    result = subprocess.run(["node", probe], env=env, text=True)
    code = result.returncode

    server.should_exit = True
    thread.join(timeout=5)
    llm_server.shutdown()

    if os.environ.get("SG_MEM_KEEP") == "1":
        print(f"临时目录保留：{tmp}")
    else:
        shutil.rmtree(tmp, ignore_errors=True)
    return code


if __name__ == "__main__":
    raise SystemExit(main())
