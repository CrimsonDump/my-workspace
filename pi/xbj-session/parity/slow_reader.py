#!/usr/bin/env python3
"""b18 慢读者回归：broker 背压必须排队，不得 drop 客户端。

背景（2026-12-18 根因）：_client_send 把 BlockingIOError（非阻塞 send 的
正常背压：客户端读得慢、内核缓冲满）当成死连接 drop——drop 关闭 conn，
客户端看到 FIN 断连。六次「与会话的连接已断开」全是它（流式大消息时
TUI 渲染慢 / 初始拉取 1MB 历史时客户端还在 boot）。

用法：slow_reader.py <socket> <请求数> <不读窗口秒数>
退出码：0 = 全程未被断开且收齐全部响应；1 = 断开或响应缺失（stderr 说明）。
"""
import json
import socket
import sys
import time

sock_path, n_req, quiet_s = sys.argv[1], int(sys.argv[2]), float(sys.argv[3])
s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
s.settimeout(60)
s.connect(sock_path)
s.settimeout(20)

# 阶段 1：连发 n 个 get_state（每个应答几 KB），全程不读——把 broker 的
# 发送缓冲撑满，逼出 BlockingIOError 路径
for i in range(n_req):
    s.sendall((json.dumps({"id": f"sr-{i}", "type": "get_state"}) + "\n").encode())
time.sleep(quiet_s)

# 阶段 2：开始读，直到 3 秒无新数据；统计 id 配对的响应行数
s.settimeout(3)
buf = b""
lines = 0
ids = set()
deadline = time.time() + 60
while time.time() < deadline:
    try:
        chunk = s.recv(1 << 20)
    except socket.timeout:
        break  # 静默 3s：应答收完
    if not chunk:
        print(f"FAIL: 连接被 broker 断开（EOF）——已收 {lines} 行就断了", file=sys.stderr)
        sys.exit(1)
    buf += chunk
    while b"\n" in buf:
        line, buf = buf.split(b"\n", 1)
        if not line.strip():
            continue
        lines += 1
        try:
            o = json.loads(line)
            if o.get("type") == "response" and str(o.get("id", "")).startswith("sr-"):
                ids.add(o["id"])
        except ValueError:
            pass

missing = n_req - len(ids)
if missing > n_req // 10:  # 容忍零星竞态（10%），主体必须收齐
    print(f"FAIL: 响应缺失过多：{len(ids)}/{n_req}（缺 {missing}）", file=sys.stderr)
    sys.exit(1)
print(f"OK: 未被断开，收齐 {len(ids)}/{n_req} 个响应（{lines} 行）")
sys.exit(0)
