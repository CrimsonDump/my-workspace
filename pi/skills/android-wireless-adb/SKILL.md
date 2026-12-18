---
name: android-wireless-adb
description: 在这台手机本机（proot Ubuntu / Termux）通过无线调试连上 Android 手机自身，拿到 adb shell 权限去查包名、卸预装、读 /data 占用、装 APK、自动化输入。当用户提到「无线调试」「adb 连不上」「配对码」「dumpsys/diskstats」「pm uninstall」「帮我看看应用占用」「装个 apk」或者任何需要 adb 才能做的事，都用这个 skill——包括用户说「连上手机」「用 adb 查一下」。别自己临时拼命令，配对码只有效一次，浪费一次就得让用户重开弹窗。
---

# 本机无线 adb 连接（小米 / HyperOS）

## 为什么这件事有坑

手机和 agent 跑在同一台设备上，所以 `adb connect 127.0.0.1:<port>` 走回环，不需要 Wi-Fi 局域网可达性。真正难的是**配对**：

- 配对码 = 6 位数字，弹出的「使用配对码配对设备」对话框**一离开前台就失效**（切屏、锁屏、返回都算）
- 用户没法「截完图再告诉 agent」，因为切屏回终端的那一刻码已经作废 → 所以必须**先挂监控，再让用户截图**，这是整个流程唯一正确的顺序
- 配对端口和连接端口是**两个不同的随机端口**，每次开无线调试都会变；配对端口只在配对弹窗打开期间存在

工具都封装在 `/root/adb-wifi.sh`，别重新发明。

## 标准流程

**第 0 步：检查是不是已经连着**（省掉整个配对流程）

```bash
/root/adb-wifi.sh status          # 有 127.0.0.1:xxxxx device 就直接用
/root/adb-wifi.sh connect         # 没连上时先扫一遍端口试连（无线调试页开着才有戏）
```

**第 1 步：先启动监控，再开口让用户操作**

```bash
/root/adb-wifi.sh watch 900       # 阻塞直到出现新截图；工具调用 timeout 设 1200s
```

一定在**同一条回复里**先挂上 watch（作为当前工具调用），再告诉用户下一步动作。顺序反了就会丢码。

对所有用户说的话：

> 1. 设置 → 开发者选项 → 无线调试（打开）
> 2. 点「使用配对码配对设备」，屏幕上有 6 位码
> 3. 让这个弹窗停在前台（每切一次屏码就作废）
> 4. 按 **音量下 + 电源** 截屏，别动手机关弹窗，我来做事

用户不需要回话——watch 会在截图那一刻返回 `NEW: /storage/emulated/0/DCIM/Screenshots/...`。

**第 2 步：读图取码**

用 `read` 工具读 watch 打印出的那个路径（图基本是 1200x2608）。要拿两样东西：

- **6 位配对码**（"配对码" 或 "wifi 配对码" 下面的大数字）
- **配对端口**（"IP 地址和端口" 形如 `198.18.0.1:38111` / `127.0.0.1:38111`，冒号后那个）

读不到（截图是黑的/被系统拦了）就退回分屏方案：让用户把设置和这个终端上下分屏，码在上面一半，用户自己念/打给你。

**第 3 步：配对 + 扫连接端口**

```bash
/root/adb-wifi.sh auto <6位码>            # 自动扫端口配对，然后扫连接端口
/root/adb-wifi.sh auto <6位码> <配对端口>  # 图里读到了端口就用这个，更快
```

成功的样子：

```
Successfully paired to 127.0.0.1:38111
--- connect ---
127.0.0.1:37225        device product:byron model:2605EPN8EC device:byron
```

拿到 device 后立刻验证一次：`adb shell getprop ro.product.model`。

**第 4 步：确认连接端口还活着**

配对成功 ≠ 能连上。连接端口来自「无线调试」主页面（不是弹窗），页面关掉端口可能就没了。如果 `auto` 的 connect 阶段失败：让用户**停在无线调试主页**（不用再截图），再跑 `/root/adb-wifi.sh connect`。

## 失败对照表

| 现象 | 原因 | 处理 |
|---|---|---|
| `Wrong password or connection was dropped` | 码过期，或弹窗已关 | 重新走第 1 步（新码新端口） |
| `Unable to start pairing client` | 那个端口不是配对端口 | 正常，继续扫下一个 |
| `failed to connect` 全部端口 | 无线调试没开 / 连接端口随页面关闭消失 | 让用户停在无线调试主页再 connect |
| `adb devices` 显示 `offline` | 端口是别的服务（Termux 常驻端口常见 34111/54832 等）或尚未授权 | 换端口；还有 `unauthorized` 就让用户看手机上的「允许调试」弹窗点允许 |
| 扫描端口只返回 2 个且都连不上 | 就是无线调试没开 | 回到第 1 步 |

注意：proot 里 `/proc/net/tcp` 无权限，所以**只能靠 `adb-wifi.sh ports` 主动探测**端口，不要试图读 /proc。

## 连上之后能干什么

```bash
adb shell dumpsys diskstats              # 每个应用的 data+cache 占用（查「空间去哪了」首选）
adb shell pm list packages -3            # 第三方应用
adb shell dumpsys package <pkg> | head   # 版本/安装时间
adb shell du -sh /sdcard/Android/data/*  # 沙盒目录（proot 里读不到，adb shell 可以）
adb shell screencap -p /sdcard/s.png && adb pull /sdcard/s.png   # 之后不用再手动按键截屏
adb shell am broadcast -a ADB_INPUT_TEXT --es msg '中文'          # 见 ADBKeyboard（需先 ime set）
```

HyperOS 4 的限制（别白费力气）：`pm uninstall --user 0` / `pm disable-user` / `pm hide` 对系统应用一律 `SecurityException`，只有用户装的应用能卸；可用的替代杠杆是 `cmd package suspend --user 0 <pkg>`、`pm uninstall-system-updates <pkg>`、`cmd appops set <pkg> RUN_ANY_IN_BACKGROUND ignore`。

## 收尾

- 用完把 adb server 留着没关系（占用极小），但别把 `adb connect` 的端口写死进脚本——每次都会变
- 需要下次快速恢复时：`adb devices` 里那个 `127.0.0.1:xxxxx` 关掉无线调试就废了，别记它
- 干完重活顺手 `adb shell settings put global adb_install_need_confirm 0` 之后才 `adb install`，否则 HyperOS 报 `INSTALL_FAILED_USER_RESTRICTED`
