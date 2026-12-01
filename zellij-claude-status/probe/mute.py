#!/usr/bin/env python3
"""切换一个会话的「收起」或「隐藏」状态。

  toggle <key>          收起 / 取消收起（插件里绑在 Alt q）：pane 上显示 👌、单独计数。对已经看过、认为做完了的举手按一下；
                        会话下次跑起来时，claude_panes.py 自动把它从列表里删掉。输出 muted / unmuted。
  toggle-hidden <key>   隐藏 / 取消隐藏（Alt Shift q）：pane 上只显示名字，不计数、不变色。不会自动取消，再按一次才恢复
                        （给老是举手的常驻 bot 这类会话用）。输出 hidden / shown。

用法：mute.py [--muted-file <文件>] [--hidden-file <文件>] (toggle | toggle-hidden) <key>
key 是 claude_panes.py 输出里的 key（"session:<sessionId>"）。列表分别存在 state/muted.json、state/hidden.json（JSON 数组），
在锁里读改写，写临时文件再原子替换（claude_panes.py 也会写收起列表）。
"""
import sys

from claude_panes import HIDDEN_FILE, MUTED_FILE, update_keys

USAGE = "用法：mute.py [--muted-file <文件>] [--hidden-file <文件>] (toggle | toggle-hidden) <key>"
WORDS = {"toggle": ("muted", "unmuted"), "toggle-hidden": ("hidden", "shown")}


def main():
    argv = sys.argv[1:]
    files = {"--muted-file": MUTED_FILE, "--hidden-file": HIDDEN_FILE}
    while argv[:1] and argv[0] in files:
        if len(argv) < 2:
            sys.exit(USAGE)
        files[argv[0]], argv = argv[1], argv[2:]
    if len(argv) != 2 or argv[0] not in WORDS or not argv[1]:
        sys.exit(USAGE)
    cmd, key = argv
    path = files["--muted-file"] if cmd == "toggle" else files["--hidden-file"]
    on, off = WORDS[cmd]
    result = []

    def toggle(keys):
        if key in keys:
            result.append(off)
            return [k for k in keys if k != key]
        result.append(on)
        return keys + [key]

    update_keys(path, toggle)
    print(result[0])


if __name__ == "__main__":
    main()
