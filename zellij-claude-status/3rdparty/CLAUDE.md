# 3rdparty/ —— 第三方 clone

clone 本身不进本项目 git（`.git/info/exclude`），只跟踪本文件。

## clone
| 目录 | 来源 | 用途 |
|---|---|---|
| `zellij/` | `github.com/zellij-org/zellij` tag `v0.43.1`（`--depth 1`）；10-28 另 `git fetch --depth 1 origin tag v0.45.1`，读 0.45 的代码用 `git show v0.45.1:<路径>`，工作区仍是 v0.43.1 | 读插件 API（`zellij-tile/src/shim.rs`、`zellij-utils/src/data.rs`）和服务端行为（`zellij-server/src/screen.rs` 等），和本机 zellij 0.43.1 一致 |

## worktree 登记表（以 `git -C 3rdparty/<repo> worktree list` 为准）
| 路径 | 基于 | 分支 | 占用会话 | 做什么 | 状态 |
|---|---|---|---|---|---|
