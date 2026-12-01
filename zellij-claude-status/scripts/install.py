#!/usr/bin/env python3
"""把插件装进本机 zellij，或者卸掉。

  install.py                    config.kdl 的 load_plugins 加上本插件（之后新开的会话自动加载）、shared_except "locked" 里
                                加 Alt q（收起 / 取消收起）和 Alt Shift q（隐藏 / 取消隐藏），权限缓存里预先授权。
                                11-06 ~ 11-09 的版本还在末尾加过主题 claude-status（举手变色用），重跑会把它删掉
  install.py --load-now <会话>   另外在正在跑的会话里立刻加载（scripts/reload.sh，不开 pane、不重启会话）
  install.py --uninstall [--session <会话>]
                                在会话里停用插件（还原 pane 名、tab 名），再从 config.kdl 和权限缓存里删掉

改 config.kdl 之前备份到同目录 config.kdl.bak.<YYYYmmdd-HHMMSS>。
权限要预先写：后台插件没有自己的 pane，zellij 弹不出授权框，请求会一直挂着。
权限缓存的键是 wasm 路径本身，不带 file: 前缀。
"""
import argparse
import os
import shutil
import subprocess
import sys
import time

ROOT = os.path.dirname(os.path.dirname(os.path.realpath(__file__)))
WASM = os.path.join(ROOT, "dist", "zellij-claude-status.wasm")
PROBE = os.path.join(ROOT, "probe", "claude_panes.py")
BEGIN, END = "// >>> zellij-claude-status", "// <<< zellij-claude-status"
PERMISSIONS = ["ReadApplicationState", "ChangeApplicationState", "RunCommands", "ReadCliPipes"]


def config_block():
    return [
        f"    {BEGIN}（{ROOT}，scripts/install.py 写入，--uninstall 删除）",
        f'    "file:{WASM}" {{',
        f'        probe "{PROBE}"',
        "    }",
        f"    {END}",
    ]


KEYS = {"Alt q": "claude-status-mute", "Alt Shift q": "claude-status-hide"}
KEY_BLOCK = [
    f"        {BEGIN}（Alt q：收起 / 取消收起，Alt Shift q：隐藏 / 取消隐藏有焦点 pane 上的 claude 会话；不写插件地址 = 广播给所有插件）",
    *(f'        bind "{k}" {{ MessagePlugin {{ name "{name}"; }}; }}' for k, name in KEYS.items()),
    f"        {END}",
]
def strip_block(lines):
    out, inside = [], False
    for line in lines:
        if line.strip().startswith(BEGIN):
            inside = True
        elif inside and line.strip().startswith(END):
            inside = False
        elif not inside:
            out.append(line)
    return out


def edit_config(path, install):
    with open(path) as f:
        lines = f.read().split("\n")
    new = strip_block(lines)
    if install:
        try:
            at = next(i for i, l in enumerate(new) if l.strip().startswith("load_plugins") and l.rstrip().endswith("{"))
        except StopIteration:
            sys.exit(f"{path} 里没有 `load_plugins {{` 块，不知道往哪加，请手动加")
        new[at + 1:at + 1] = config_block()
        for key in KEYS:
            taken = [l for l in new if f'bind "{key}"' in l]
            if taken:
                sys.exit(f"{path} 里 {key} 已经绑了别的：{taken[0].strip()}")
        try:
            at = next(i for i, l in enumerate(new) if l.strip() == 'shared_except "locked" {')
        except StopIteration:
            sys.exit(f'{path} 里没有 `shared_except "locked" {{` 块，不知道往哪加快捷键，请手动加')
        new[at + 1:at + 1] = KEY_BLOCK
    if new == lines:
        print(f"{path}：不用改")
        return
    backup = f"{path}.bak.{time.strftime('%Y%m%d-%H%M%S')}"
    shutil.copy2(path, backup)
    with open(path, "w") as f:
        f.write("\n".join(new))
    print(f"{path}：已{'加入' if install else '删除'} load_plugins 条目和 {' / '.join(KEYS)} 快捷键（旧版本加的主题块一并删掉；原样备份在 {backup}）")


def edit_permissions(path, install):
    lines = open(path).read().split("\n") if os.path.exists(path) else []
    # 删掉已有的本插件条目（zellij 写回时会重排，按节点名找，不依赖注释）
    out, skipping = [], False
    for line in lines:
        if line.strip() == f'"{WASM}" {{':
            skipping = True
        elif skipping:
            skipping = line.strip() != "}"
        else:
            out.append(line)
    if install:
        while out and not out[-1].strip():
            out.pop()
        out += [f'"{WASM}" {{', *(f"    {p}" for p in PERMISSIONS), "}", ""]
    if out == lines:
        print(f"{path}：不用改")
        return
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "w") as f:
        f.write("\n".join(out))
    print(f"{path}：已{'授权' if install else '删除授权'}")


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--config", default=os.path.expanduser("~/.config/zellij/config.kdl"))
    ap.add_argument("--permissions", default=os.path.join(
        os.environ.get("XDG_CACHE_HOME", os.path.expanduser("~/.cache")), "zellij", "permissions.kdl"))
    ap.add_argument("--load-now", metavar="SESSION")
    ap.add_argument("--uninstall", action="store_true")
    ap.add_argument("--session", help="--uninstall 时在这个会话里停用插件")
    args = ap.parse_args()

    if args.uninstall:
        if args.session:
            subprocess.run(["zellij", "--session", args.session, "pipe", "--name", "claude-status-stop", "--", "stop"],
                           stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, timeout=10)
            print(f"会话 {args.session}：已停用插件、还原名字（插件留在内存里不再动作，会话重启后消失）")
        edit_config(args.config, install=False)
        edit_permissions(args.permissions, install=False)
        return

    if not os.path.exists(WASM):
        sys.exit(f"没有 {WASM}，先跑 scripts/build.sh")
    edit_permissions(args.permissions, install=True)
    edit_config(args.config, install=True)
    if args.load_now:
        subprocess.run([os.path.join(ROOT, "scripts", "reload.sh"), args.load_now], stdin=subprocess.DEVNULL,
                       stdout=subprocess.DEVNULL, timeout=60, check=True)
        print(f"会话 {args.load_now}：已加载插件（`zellij pipe --name claude-status-dump` 看状态）")


if __name__ == "__main__":
    main()
