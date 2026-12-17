#!/usr/bin/env python3
"""fake-pi：本地假 模型服务（openai-completions SSE），parity 对拍的模型后端。

零外网、零 模型服务 额度。按最后一条用户消息的路由词回不同形状的响应：

  默认                 → 文本「收到」（两个字）
  THINK <text>         → reasoning_content 思考块 + 文本
  LONGSTREAM           → 8 个 chunk 的长文本（测流式重建 / 增量渲染）
  TOOLCALL             → 调 bash 工具 `echo fixture-tool-ok`（测工具调用链）
  TOOLCALL-READ        → 调 read 工具读 FIXTURE-README（测另一种渲染）
  LONGRUN              → 20 个慢 chunk（测 abort / working 指示 / steering）

SSE 形状对着 pi-ai 的 openai-completions.js 适配器写：
  choices[0].delta.{content,reasoning_content,tool_calls}、顶层 chunk.usage、
  choice.finish_reason（"stop" / "tool_calls"）。
用法：python3 fake_provider.py <port>   （stdout 打印 JSON {"port":N} 就绪行）
"""
import json
import sys
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

CHUNK_TMPL = {
    "id": "chatcmpl-fixture",
    "object": "chat.completion.chunk",
    "created": 0,
    "model": "parity-model",
}
USAGE = {
    "prompt_tokens": 111,
    "completion_tokens": 22,
    "total_tokens": 133,
}


def sse(obj):
    return f"data: {json.dumps(obj, ensure_ascii=False)}\n\n".encode()


def route(messages):
    """按请求状态选响应脚本。返回 list[dict]（delta 序列 + 元数据）。

    优先看工具结果状态：OpenAI 格式里 assistant(tool_calls) 之后跟 role=="tool"
    的消息 = 工具已执行完等收尾 → 固定回「收到」（否则按最后 user 路由词
    死循环工具调用——2026-12-17 对拍实测踩过）。"""
    tail = [m for m in (messages or []) if isinstance(m, dict)]
    if tail and tail[-1].get("role") == "tool":
        return [{"delta": {"content": "收到"}}, {"finish_reason": "stop"}]

    last_user = ""
    for m in reversed(messages or []):
        if m.get("role") == "user":
            content = m.get("content")
            if isinstance(content, str):
                last_user = content
            elif isinstance(content, list):
                last_user = " ".join(
                    p.get("text", "") for p in content if isinstance(p, dict)
                )
            break
    text = last_user.strip()

    if text.startswith("THINK"):
        return [
            {"delta": {"reasoning_content": "先想一想："}, "sleep": 0.05},
            {"delta": {"reasoning_content": "用户要测思考块。"}, "sleep": 0.05},
            {"delta": {"content": "思考完成，正文如下。"}},
            {"delta": {"content": text[5:].strip() or "收到"}},
            {"finish_reason": "stop"},
        ]
    if text.startswith("BIG"):
        # ~600 token 中文长文（×N 轮即可超过 keepRecentTokens，让 /compact 有东西可压）
        para = "这是一段用于压缩测试的填充正文，包含足量的字符以累计可观的token计数。" * 18
        return [
            {"delta": {"content": para[:len(para) // 2]}},
            {"delta": {"content": para[len(para) // 2:]}},
            {"delta": {"content": "BIG完。"}},
            {"finish_reason": "stop"},
        ]
    if text.startswith("LONGSTREAM"):
        parts = ["长流第%d段。" % i for i in range(1, 9)]
        out = [{"delta": {"content": p}, "sleep": 0.04} for p in parts]
        out.append({"finish_reason": "stop"})
        return out
    if text.startswith("TOOLCALL-READ"):
        return [
            {
                "delta": {
                    "tool_calls": [
                        {
                            "index": 0,
                            "id": "call-fixture-read",
                            "type": "function",
                            "function": {
                                "name": "read",
                                "arguments": "",
                            },
                        }
                    ]
                }
            },
            {
                "delta": {
                    "tool_calls": [
                        {
                            "index": 0,
                            "function": {
                                "arguments": json.dumps(
                                    {"path": "FIXTURE-README", "offset": 1, "limit": 3}
                                )
                            },
                        }
                    ]
                }
            },
            {"finish_reason": "tool_calls"},
        ]
    if text.startswith("TOOLCALL-FX"):
        # host 侧扩展 UI 转发链路（layer-2）：调 fixture 扩展的 fx_ui 工具。
        # notify 类 fire-and-forget（无交互）；confirm 会阻塞等客户端回答。
        return [
            {
                "delta": {
                    "tool_calls": [
                        {
                            "index": 0,
                            "id": "call-fixture-fx",
                            "type": "function",
                            "function": {"name": "fx_ui", "arguments": ""},
                        }
                    ]
                }
            },
            {
                "delta": {
                    "tool_calls": [
                        {
                            "index": 0,
                            "function": {"arguments": json.dumps({"kind": "notify"})},
                        }
                    ]
                }
            },
            {"finish_reason": "tool_calls"},
        ]
    if text.startswith("TOOLCALL"):
        return [
            {
                "delta": {
                    "tool_calls": [
                        {
                            "index": 0,
                            "id": "call-fixture-bash",
                            "type": "function",
                            "function": {"name": "bash", "arguments": ""},
                        }
                    ]
                }
            },
            {
                "delta": {
                    "tool_calls": [
                        {
                            "index": 0,
                            "function": {
                                "arguments": json.dumps(
                                    {"command": "echo fixture-tool-ok", "timeout": 10}
                                )
                            },
                        }
                    ]
                }
            },
            {"finish_reason": "tool_calls"},
        ]
    if text.startswith("LONGRUN"):
        out = []
        for i in range(20):
            out.append({"delta": {"content": "慢慢说%d。" % i}, "sleep": 0.15})
        out.append({"finish_reason": "stop"})
        return out
    # 默认：两个字
    return [
        {"delta": {"content": "收到"}},
        {"finish_reason": "stop"},
    ]


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, fmt, *args):
        pass  # 静默；调试时改 print

    def _cors_headers(self):
        self.send_header("Content-Type", "application/json")
        self.end_headers()

    def do_GET(self):
        if self.path == "/v1/models":
            body = json.dumps(
                {
                    "object": "list",
                    "data": [
                        {
                            "id": "parity-model",
                            "object": "model",
                            "created": 0,
                            "owned_by": "fixture",
                        }
                    ],
                }
            ).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            return
        self.send_response(404)
        self._cors_headers()

    def do_POST(self):
        if not self.path.endswith("/chat/completions"):
            self.send_response(404)
            self._cors_headers()
            return
        try:
            length = int(self.headers.get("Content-Length") or 0)
            req = json.loads(self.rfile.read(length) or b"{}")
        except Exception:
            req = {}
        steps = route(req.get("messages"))
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.send_header("Cache-Control", "no-cache")
        self.send_header("Transfer-Encoding", "chunked")
        self.end_headers()

        def write_chunk(payload):
            data = sse(payload)
            self.wfile.write(("%x\r\n" % len(data)).encode() + data + b"\r\n")
            self.wfile.flush()

        try:
            for step in steps:
                if step.get("sleep"):
                    time.sleep(step["sleep"])
                chunk = dict(CHUNK_TMPL)
                choice = {"index": 0, "delta": step.get("delta", {})}
                if "finish_reason" in step:
                    choice["finish_reason"] = step["finish_reason"]
                chunk["choices"] = [choice]
                if "finish_reason" in step:
                    chunk["usage"] = USAGE  # 收尾 chunk 带 usage（适配器读 chunk.usage）
                write_chunk(chunk)
            # stream_options.include_usage 形状：空 choices 的 usage chunk
            tail = dict(CHUNK_TMPL)
            tail["choices"] = []
            tail["usage"] = USAGE
            write_chunk(tail)
            self.wfile.write(b"0\r\n\r\n")
            self.wfile.flush()
        except (BrokenPipeError, ConnectionResetError):
            pass  # 客户端 abort（LONGRUN 测中断）


def main():
    port = int(sys.argv[1]) if len(sys.argv) > 1 else 0
    srv = ThreadingHTTPServer(("127.0.0.1", port), Handler)
    print(json.dumps({"port": srv.server_address[1]}), flush=True)
    srv.serve_forever()


if __name__ == "__main__":
    main()
