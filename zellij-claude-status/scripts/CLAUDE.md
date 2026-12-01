# scripts/ —— 构建与安装

- `build.sh`：跑单测（本机 target）、编 wasm（release）、拷到 `dist/`。用 `~/.cargo/bin` 下的 rustup 工具链，crates 走代理。
- `install.py`：装进本机 zellij —— `~/.config/zellij/config.kdl` 的 `load_plugins` 里加一段带标记注释的条目（之后新开的会话自动加载）、
  `shared_except "locked"` 里加 `Alt q`（`claude-status-mute`）和 `Alt Shift q`（`claude-status-hide`）绑定（不写插件地址 = 广播；键已被占用就报错退出），
  改前备份成 `config.kdl.bak.<时间>`。11-06 ~ 11-09 的版本还在文件末尾加过主题块（举手变色用），重写时按标记整块删掉；`~/.cache/zellij/permissions.kdl` 里预先授权；`--load-now <会话>` 另外在正在跑的会话里立刻加载。
  `--uninstall [--session <会话>]` 在会话里停用插件并还原名字，再从两个文件里删掉条目。`--config` / `--permissions` 可以指向副本，用来试跑。
- `reload.sh <会话> [wasm] [额外配置]`：在正在跑的会话里（重新）加载，不开 pane、不重启会话。
  先 `claude-status-stop` 让旧实例还原名字并卸掉自己，再用新的 `generation`、`zellij action pipe --skip-plugin-cache` 拉起新实例
  （原因见 `docs/design.md` 第 4 节第 5、9 条：不跳过模块缓存的话，重新编译后加载的还是旧代码）。重新编译之后用它。
- 11-09 删掉了 `theme.kdl` 和 `gen_theme/`（举手不再变色，不需要主题了；生成、核对整套主题的做法见提交 ddeffc0 和 `docs/design.md` 第 3.7 节）。

停用（不卸载）：`zellij pipe --name claude-status-stop`，pane 名、tab 名全部还原，插件卸掉自己；`reload.sh` 或重开会话才恢复。
