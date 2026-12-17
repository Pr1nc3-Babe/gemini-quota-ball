<p align="center">
  <img src="icons/icon128.png" width="72" height="72" alt="Gemini Quota Ball">
</p>

# Gemini Quota Ball

[简体中文](#简体中文) · [English](#english)

## 简体中文

在 [Gemini 网页版](https://gemini.google.com/) 聊天时，悬浮球用两段圆弧显示你的**剩余额度**。设计灵感来自 Windows 版 Codex 的额度预览球。

### 如何看懂悬浮球

| 位置 | 含义 |
| --- | --- |
| 上方短弧（132°） | 5 小时滚动额度的剩余比例 |
| 下方长弧（184°） | 每周额度的剩余比例 |
| 中心图标 | Gemini 生成回答时呈现呼吸动效 |

随着额度消耗，彩色圆弧会逐渐缩短。圆弧起初为绿色，剩余 50% 时变为琥珀色，剩余 20% 时变为红色。

如果 Gemini 用量页显示本周「已使用 4%」，悬浮球就会显示「96% 可用」。`--%` 表示暂时无法确认额度，`0%` 表示额度已用完。

### 安装与更新

1. 下载并解压项目 ZIP，或使用 Git 克隆仓库。
2. 在 Chrome 打开 `chrome://extensions/`，或在 Edge 打开 `edge://extensions/`，开启「开发者模式」。
3. 点击「加载已解压的扩展程序」，选择直接包含 `manifest.json` 的文件夹。
4. 打开或刷新 Gemini 聊天页。

**更新时**，先在原文件夹里更新项目文件，再到扩展管理页点击 Gemini Quota Ball 的「重新加载」，最后刷新 Gemini 标签页。

### 使用与同步

- **将鼠标悬停在球上**，查看两项额度和上次更新时间。若 Gemini 提供了重置时间，卡片还会显示倒计时。点击卡片上的刷新图标可立即请求更新。
- **点击悬浮球**会在新标签页打开 [Gemini 用量页](https://gemini.google.com/usage)，原对话保持打开。
- **拖动悬浮球**可调整位置。扩展会记住你上次放置的位置，并适配浅色和深色主题。

通常只需打开聊天页。扩展在页面加载时请求额度，页面可见时每分钟检查一次，检测到回答结束后还会尝试刷新。Gemini 返回的数据可能有延迟。

如果持续显示 `--%`、同步失败或数字明显不符，请点击悬浮球打开用量页，等两项数据加载完再切回聊天页。扩展会用页面上的读数校准同一账号的显示。若仍有差异，请以 Gemini 用量页为准。

### 权限与数据

扩展仅在 `gemini.google.com` 上运行。它使用当前登录会话向 Gemini 查询额度，通过 `storage` 在浏览器本地保存按账号区分的额度缓存和悬浮球位置，通过 `alarms` 定期触发刷新。

[返回语言选择](#gemini-quota-ball)

---

## English

Gemini Quota Ball shows **how much quota you have left** while you chat on [Gemini](https://gemini.google.com/). The design takes inspiration from the quota indicator in Codex for Windows.

### Reading the indicator

| Position | Meaning |
| --- | --- |
| Short upper arc (132°) | Remaining quota in the rolling 5-hour window |
| Long lower arc (184°) | Remaining weekly quota |
| Center icon | Pulses while Gemini generates a response |

Each arc gets shorter as you use your quota. It starts green, turns amber at 50% remaining, and turns red at 20%.

The extension currently uses Chinese labels. If Gemini reports **4% used** for the week, the indicator shows **96% 可用** (96% available). A reading of `--%` means the extension cannot confirm the current quota. A reading of `0%` means the quota is exhausted.

### Installation and updates

1. Download and extract the project ZIP, or clone the repository.
2. Open `chrome://extensions/` in Chrome or `edge://extensions/` in Edge and turn on **Developer mode**.
3. Click **Load unpacked** and select the folder that directly contains `manifest.json`.
4. Open or refresh a Gemini chat tab.

**To update**, replace the files in the same folder or pull the latest changes. Click **Reload** on the Gemini Quota Ball extension card, then refresh your Gemini tabs.

### Using the extension

- **Hover** to see both percentages, reset countdowns when available, and the last update time. Click the refresh icon on the card to request an update.
- **Click the ball** to open [Gemini usage](https://gemini.google.com/usage) in a new tab. Your chat stays open.
- **Drag the ball** to reposition it. The extension remembers its position and adapts to light and dark themes.

Opening a chat is usually enough. The extension requests quota data on page load, checks every minute while the tab is visible, and tries to refresh when it detects that Gemini has finished responding. Gemini’s usage data can lag behind your activity.

If `--%` persists, syncing fails, or the numbers look wrong, click the ball and wait for both readings to load on the usage page. Then return to your chat. The extension uses those readings to update chat tabs for the same account. If the numbers still differ, rely on Gemini’s usage page.

### Permissions and data

The extension runs only on `gemini.google.com` and uses your signed-in session to request quota data from Gemini. It uses `storage` to cache quota readings by account and save the ball’s position locally in your browser. It uses `alarms` to schedule refreshes.

[Back to language selection](#gemini-quota-ball)
