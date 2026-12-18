#!/usr/bin/env bash
# my-workspace 一键安装：pi（extensions / skill-creator / vendor 的 pi-web-search-lite / xbj-session 运行时配置与 CLI）+ zellij 配置 + CC 的 zcc。
# 幂等，可重复运行；已存在的配置会先备份。仓库放在哪个路径都行（pi package 按本仓绝对路径注册）。
set -euo pipefail

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
say()  { printf '\033[1;32m[install]\033[0m %s\n' "$*"; }
warn() { printf '\033[1;33m[install]\033[0m %s\n' "$*" >&2; }

# ---------- pi：本仓注册为本地 package（extensions + skill-creator） ----------
if command -v pi >/dev/null 2>&1; then
    say "pi：注册本仓为 package（$REPO）"
    pi install "$REPO"
else
    warn "没找到 pi 命令，先装 pi；装好后手动执行：pi install $REPO"
fi

# 本仓旧布局是把整个仓 clone 到 ~/.pi/agent/extensions；那里若还有实体内容会和 package 双重加载
if [ -d "$HOME/.pi/agent/extensions" ] && [ ! -L "$HOME/.pi/agent/extensions" ]; then
    warn "~/.pi/agent/extensions 还是实体目录。若里面是本仓旧 clone，移走或删掉以免双重加载：mv ~/.pi/agent/extensions ~/old-pi-extensions"
fi

# ---------- pi：pi-web-search-lite（本仓 vendor，取代原 npm 安装） ----------
# 迁移：老安装走 npm:pi-web-search-lite，与本仓 pi/vendor/ 副本会重复注册 web_search / web_fetch
if command -v pi >/dev/null 2>&1 && pi list 2>/dev/null | grep -q 'npm:pi-web-search-lite'; then
    say "pi：移除 npm:pi-web-search-lite（已由本仓 pi/vendor/ 取代）"
    pi remove npm:pi-web-search-lite || warn "移除失败；手动执行：pi remove npm:pi-web-search-lite"
fi

# 本地 package 的运行时依赖（undici）自己装；受限网络先配 HTTPS_PROXY
if command -v npm >/dev/null 2>&1; then
    say "npm：安装本仓依赖（undici）"
    (cd "$REPO" && npm install --no-audit --no-fund) \
        || warn "npm install 失败（受限网络带 HTTPS_PROXY 重试）；恢复后重跑：cd $REPO && npm install"
fi

CFG="$HOME/.pi/agent/pi-web-search-lite/config.json"
if [ -f "$CFG" ]; then
    # 已有配置：只对齐 fetch 两项 + userAgent（本仓的推荐值），provider / proxy / apiKeys 一概不动
    if command -v node >/dev/null 2>&1; then
        node -e '
            const fs = require("fs"); const p = process.argv[1];
            const c = JSON.parse(fs.readFileSync(p, "utf8"));
            c.fetch = Object.assign({}, c.fetch, { extractors: ["html", "deepseek", "jina"], minChars: 50 });
            c.userAgent = "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36";
            fs.writeFileSync(p, JSON.stringify(c, null, "\t") + "\n");
        ' "$CFG"
        say "pi-web-search-lite：fetch + userAgent 已对齐（移动端 UA；微信文章链接按 mobile/desktop 放行），其余配置未动"
    else
        warn "无 node，请手动对齐 $CFG 的 fetch 与 userAgent（见 pi/web-search-lite/config.template.json）"
    fi
else
    mkdir -p "$(dirname "$CFG")"
    cp "$REPO/pi/web-search-lite/config.template.json" "$CFG"
    say "pi-web-search-lite：已写入 $CFG"
    warn "还差一步：编辑 $CFG，填 deepseek 的 key（或 export DEEPSEEK_API_KEY，环境变量优先）、按机器填 proxy（直连机器留 \"\"）"
fi

# ---------- pi：xbj-session 运行时配置 + pibg CLI + pi wrapper ----------
# 后台 pi 会话 = detached bg-broker + unix socket（pi/extensions/xbj-session/），
# zpi（zellij 托管版）已删除（2026-12-18，git 历史可考）。pibg 与 pi wrapper 必须同为 socket 版：
# wrapper 的 zellij 托管路径已删，两者一起装才一致（混装会在交互启动路径上挂掉）。
XCFG="$HOME/.pi/agent/xbj-session/config.json"
if [ ! -f "$XCFG" ]; then
    mkdir -p "$(dirname "$XCFG")"
    cp "$REPO/pi/xbj-session/config.template.json" "$XCFG"
    say "xbj-session：已写入 $XCFG（idle 超时 / maxDepth / stopped 保留期；registry、socket、日志同目录）"
else
    say "xbj-session：$XCFG 已存在，未动"
fi
mkdir -p "$HOME/.local/bin"
# 软链而非拷贝：改仓内 pibg 即时生效（pibg 自带 realpath 解析，软链安装可用）
ln -sfn "$REPO/pi/xbj-session/pibg" "$HOME/.local/bin/pibg" \
    && say "pibg：软链到 ~/.local/bin/pibg（CC 会话 / shell 向后台会话收发消息；扩展四工具也走它）" \
    || warn "pibg：软链到 ~/.local/bin 失败"
# pi wrapper（socket 版启动器，第 4 步起裸交互默认 spawn broker + attach）：
# 兼容两种 pi 安装布局：
#   a) 旧布局 ~/.local/pi-node/bin/node + ~/.local/lib/node_modules/...
#   b) 系统级 npm 安装（node 在 PATH，pi 包在 /usr/lib/node_modules 等）
# 装入 PATH 上当前生效的 pi 启动器位置（如 ~/.local/bin/pi 或 /usr/local/bin/pi），
# 原启动器首次备份到同目录 pi.fg-legacy（已存在则不覆盖）；~/.local/bin/pi 保持
# 兼容软链。pibg 同时软链到 wrapper 所在目录，~/.local/bin 不在 PATH 时 shell
# 里也能直接敲 pibg。
_pi_root_ok() { [ -f "$1/dist/index.js" ] && { [ -f "$1/dist/bundle/cli.js" ] || [ -f "$1/dist/cli.js" ]; }; }
NODE_BIN=""
if [ -x "$HOME/.local/pi-node/bin/node" ]; then NODE_BIN="$HOME/.local/pi-node/bin/node"
elif command -v node >/dev/null 2>&1; then NODE_BIN="$(command -v node)"; fi
PI_ROOT=""
for r in \
    "$HOME/.local/lib/node_modules/@earendil-works/pi-coding-agent" \
    "/usr/local/lib/node_modules/@earendil-works/pi-coding-agent" \
    "/usr/lib/node_modules/@earendil-works/pi-coding-agent"; do
    if _pi_root_ok "$r"; then PI_ROOT="$r"; break; fi
done
if [ -z "$PI_ROOT" ] && command -v npm >/dev/null 2>&1; then
    nr="$(npm root -g 2>/dev/null || true)"
    if [ -n "$nr" ] && _pi_root_ok "$nr/@earendil-works/pi-coding-agent"; then
        PI_ROOT="$nr/@earendil-works/pi-coding-agent"
    fi
fi
if [ -z "$PI_ROOT" ]; then
    while IFS= read -r cand; do
        real="$(readlink -f "$cand" 2>/dev/null || true)"
        case "$real" in
            */@earendil-works/pi-coding-agent/dist/*)
                r="${real%%/dist/*}"
                if _pi_root_ok "$r"; then PI_ROOT="$r"; break; fi ;;
        esac
    done < <(type -ap pi 2>/dev/null || true)
fi
is_repo_wrapper() { [ -f "$1" ] && grep -q 'xbj-session pi wrapper' "$1" 2>/dev/null; }
ACTIVE_PI="$(command -v pi 2>/dev/null || true)"
TARGET=""
if [ -n "$ACTIVE_PI" ] && is_repo_wrapper "$ACTIVE_PI"; then
    TARGET="$ACTIVE_PI"
elif [ "$ACTIVE_PI" = "$HOME/.local/bin/pi" ]; then
    TARGET="$ACTIVE_PI"
elif [ -n "$ACTIVE_PI" ] && [ -f "$ACTIVE_PI" ] && [ ! -L "$ACTIVE_PI" ] && [ -w "$(dirname "$ACTIVE_PI")" ]; then
    case "$ACTIVE_PI" in
        /usr/bin/*|/bin/*) TARGET="$HOME/.local/bin/pi" ;;
        *) TARGET="$ACTIVE_PI" ;;
    esac
else
    TARGET="$HOME/.local/bin/pi"
fi
if [ -n "$NODE_BIN" ] && [ -n "$PI_ROOT" ]; then
    TDIR="$(dirname "$TARGET")"
    mkdir -p "$TDIR"
    if [ -e "$TARGET" ] && ! is_repo_wrapper "$TARGET" && [ ! -e "$TDIR/pi.fg-legacy" ]; then
        cp -a "$TARGET" "$TDIR/pi.fg-legacy" \
            && say "pi wrapper：原启动器已备份到 $TDIR/pi.fg-legacy（已存在则不覆盖）"
    fi
    rm -f "$TARGET"
    install -m 755 "$REPO/pi/xbj-session/pi-wrapper" "$TARGET" \
        && say "pi wrapper：已安装到 $TARGET（node=$NODE_BIN，pi=$PI_ROOT；裸交互默认后台托管：spawn broker + attach，退出即走、会话照跑；XBJ_SESSION=0 前台直跑）" \
        || warn "pi wrapper：安装失败"
    if [ "$TARGET" != "$HOME/.local/bin/pi" ] && [ ! -e "$HOME/.local/bin/pi" ]; then
        ln -sfn "$TARGET" "$HOME/.local/bin/pi" \
            && say "pi wrapper：兼容软链 ~/.local/bin/pi → $TARGET"
    fi
    if [ "$TDIR" != "$HOME/.local/bin" ] && [ -w "$TDIR" ]; then
        ln -sfn "$REPO/pi/xbj-session/pibg" "$TDIR/pibg" \
            && say "pibg：软链到 $TDIR/pibg（~/.local/bin 不在 PATH 时的 shell 入口）"
    fi
else
    warn "pi wrapper：跳过安装（node=$NODE_BIN，pi 包=$PI_ROOT 未找到；注意 pibg 与 wrapper 须同为 socket 版）"
fi

# ---------- xbj-session：pi-bgd 中央协调器（cron 保活，flock 单例） ----------
# 对账 registry↔socket、idle 停止（无 attach 客户端 + 事件流静默）、
# stopped 过期除名；pi-bgd 挂了会话照跑，下一分钟 cron 拉起自愈。
if command -v crontab >/dev/null 2>&1 && [ -x /usr/bin/python3 ]; then
    PBLINE="* * * * * /usr/bin/python3 -I $REPO/pi/xbj-session/pi-bgd watch >> $HOME/.pi/agent/xbj-session/pi-bgd.log 2>&1"
    if crontab -l 2>/dev/null | grep -qF "$REPO/pi/xbj-session/pi-bgd watch"; then
        say "pi-bgd：crontab 已有 watcher 行，未动"
    else
        { crontab -l 2>/dev/null || true; echo "$PBLINE"; } | crontab -
        say "pi-bgd：crontab 已加 watcher 行（每分钟保活，单例；一轮内开始工作）"
    fi
else
    warn "pi-bgd：无 crontab 或 /usr/bin/python3；手动常驻：python3 $REPO/pi/xbj-session/pi-bgd watch"
fi

# ---------- pi：keybindings + AGENTS.md + SYSTEM.md（canonical 在本仓，软链进 agent 目录；keybindings 改完 /reload 生效） ----------
link_agent_file() {
    local name="$1"
    local dst="$HOME/.pi/agent/$1" src="$REPO/pi/$1"
    if [ "$(readlink -f "$dst" 2>/dev/null)" = "$(readlink -f "$src")" ]; then
        say "$name：软链已就位"
    elif [ -e "$dst" ] || [ -L "$dst" ]; then
        warn "$name：$dst 已存在（$(readlink "$dst" 2>/dev/null || echo 实体文件)），未动；要改用本仓版本：mv $dst $dst.bak && ln -s $src $dst"
    else
        ln -s "$src" "$dst"
        say "$name：已软链 → $src"
    fi
}
link_agent_file keybindings.json
link_agent_file AGENTS.md
# SYSTEM.md = 自定义系统提示词开头（{{readme}}/{{sessionFile}} 占位符由 xbj-system.ts 扩展填值；删软链即回 pi 默认提示词）
link_agent_file SYSTEM.md

# ---------- zellij ----------
ZD="$HOME/.config/zellij"
mkdir -p "$ZD"
cp "$REPO/zellij/zellij_se.sh" "$ZD/zellij_se.sh"

CS_INJECT=""
if [ -f "$ZD/config.kdl" ]; then
    BAK="$ZD/config.kdl.bak.$(date +%Y%m%d-%H%M%S)"
    cp "$ZD/config.kdl" "$BAK"
    say "zellij：已有 config.kdl，备份到 $BAK"
    if grep -q '>>> zellij-claude-status' "$ZD/config.kdl" \
        && [ -f "$REPO/zellij-claude-status/dist/zellij-claude-status.wasm" ]; then
        CS_INJECT=1
    fi
fi
sed "s|<HOME>|$HOME|g" "$REPO/zellij/config.kdl" > "$ZD/config.kdl"
say "zellij：config.kdl 已安装，scrollback_editor → $ZD/zellij_se.sh"

if [ -n "$CS_INJECT" ]; then
    say "zellij：检测到 claude-status，跑它的 install.py 把 Alt q 等注入回来（它会再备份一次）"
    python3 "$REPO/zellij-claude-status/scripts/install.py"
fi

# ---------- Claude Code：zcc（新后台会话自动开 zellij pane） ----------
CCFG="$HOME/.claude/zcc/config.json"
if [ ! -f "$CCFG" ]; then
    mkdir -p "$(dirname "$CCFG")"
    cp "$REPO/cc/zcc/config.template.json" "$CCFG"
    say "zcc：已写入 $CCFG（zellijSession=main，每 tab 8 个，闲置 60 分钟回收）"
else
    say "zcc：$CCFG 已存在，未动"
fi
if command -v crontab >/dev/null 2>&1; then
    ZLINE="* * * * * /usr/bin/python3 -I $REPO/cc/zcc/zcc.py watch >> $HOME/.claude/zcc/cron.log 2>&1"
    if crontab -l 2>/dev/null | grep -qF "$REPO/cc/zcc/zcc.py watch"; then
        say "zcc：crontab 已有 watcher 行，未动"
    else
        { crontab -l 2>/dev/null || true; echo "$ZLINE"; } | crontab -
        say "zcc：crontab 已加 watcher 行（每分钟保活，单例；一分钟内开始工作）"
    fi
else
    warn "zcc：没有 crontab；手动常驻：python3 $REPO/cc/zcc/zcc.py watch"
fi

say "完成。pi 侧改动 /reload 即生效；zellij 侧配置热载，但 load_plugins 的改动要重启 zellij 会话才生效"
