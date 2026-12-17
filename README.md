<p align="center">
  <img src="icons/icon128.png" width="72" height="72" alt="Gemini Quota Ball">
</p>

# Gemini Quota Ball

[简体中文](#简体中文) · [English](#english)

<p align="center">
  <a href="https://github.com/Pr1nc3-Babe/gemini-quota-ball/releases/latest">下载最新版 · Download latest</a> &nbsp;·&nbsp; <a href="LICENSE">MIT</a>
</p>

<p align="center">
  <img src="docs/images/usage.gif" width="46%" alt="深色模式下悬停并刷新额度 · Hover and refresh in dark mode">
  <img src="docs/images/light.png" width="46%" alt="英文浅色界面 · English quota card in light mode">
</p>
<p align="center">
  <sub>演示使用模拟额度 · Sample data &nbsp;·&nbsp; <a href="docs/images/dark.png">深色截图 · Dark screenshot</a></sub>
</p>

## 简体中文

在 [Gemini 网页版](https://gemini.google.com/) 聊天时，悬浮球用两段圆弧显示你的**剩余额度**。设计灵感来自 Codex 的额度预览球。

**界面语言**跟随 Gemini 网页。中文页面显示简体中文，其他语言的页面显示英文。网页未指定有效语言时，扩展会参考浏览器语言。切换页面语言时，已展开的卡片会同步切换，无需单独设置。

### 如何看懂悬浮球

| 位置 | 含义 |
| --- | --- |
| 上方短弧（132°） | 5 小时滚动额度的剩余比例 |
| 下方长弧（184°） | 每周额度的剩余比例 |
| 中心图标 | Gemini 生成回答时呈现呼吸动效 |

随着额度消耗，彩色圆弧会逐渐缩短。圆弧起初为绿色，剩余 50% 时变为琥珀色，剩余 20% 时变为红色。

如果 Gemini 用量页显示本周「已使用 4%」，悬浮球就会显示「96% 可用」。`--%` 表示暂时无法确认额度，`0%` 表示额度已用完。

### 安装与更新

1. 在 [Releases](https://github.com/Pr1nc3-Babe/gemini-quota-ball/releases/latest) 的 **Assets** 下下载文件名以 `gemini-quota-ball-v` 开头的 ZIP 并解压，或使用 Git 克隆仓库。
2. 在 Chrome 打开 `chrome://extensions/`，或在 Edge 打开 `edge://extensions/`，开启「开发者模式」。
3. 点击「加载已解压的扩展程序」，选择直接包含 `manifest.json` 的文件夹。
4. 打开或刷新 Gemini 聊天页。

**更新时**，先在原文件夹里更新项目文件，再到扩展管理页点击 Gemini Quota Ball 的「重新加载」，最后刷新 Gemini 标签页。

### 使用与同步

- **将鼠标悬停在球上**，查看两项剩余额度。卡片展开时会尝试同步，距上次请求不足 10 秒时会跳过。若 Gemini 提供了重置时间，卡片还会显示倒计时。点击卡片上的刷新图标可立即请求更新。
- **点击悬浮球**会在新标签页打开 [Gemini 用量页](https://gemini.google.com/usage)，原对话保持打开。
- **拖动悬浮球**可调整位置。扩展会记住你上次放置的位置，并适配浅色和深色主题。窗口较小时，卡片会自动调整位置。若空间不足，可在卡片内滚动查看两项额度。

「刚刚同步」表示刚刚成功确认了两项额度，即使数值没有变化。看到「扩展已断开，请刷新本页」时，请先保存未发送的内容，再刷新当前标签页。

通常只需打开聊天页。扩展在页面加载时请求额度，页面可见时每分钟检查一次，检测到回答结束后还会尝试刷新。Gemini 返回的数据可能有延迟。

如果持续显示 `--%`、同步失败或数字明显不符，请点击悬浮球打开用量页，等两项数据加载完再切回聊天页。扩展会用页面上的读数校准同一账号的显示。若仍有差异，请以 Gemini 用量页为准。

### 权限与数据

扩展仅在 `gemini.google.com` 上运行。它使用当前登录会话向 Gemini 查询额度，通过 `storage` 在浏览器本地保存按账号区分的额度缓存和悬浮球位置，通过 `alarms` 定期触发刷新。

### 许可证

本项目采用 [MIT 许可证](LICENSE)。这是独立开发的浏览器扩展，与 Google 无隶属关系。

[返回语言选择](#gemini-quota-ball)

---

## English

Gemini Quota Ball shows **how much quota you have left** while you chat on [Gemini](https://gemini.google.com/). The design takes inspiration from the quota indicator in Codex.

**Interface language** follows the Gemini page. Chinese pages show Simplified Chinese, and other languages use English. If the page has no valid language tag, the extension checks your browser language. The open card updates automatically when the page language changes.

### Reading the indicator

| Position | Meaning |
| --- | --- |
| Short upper arc (132°) | Remaining quota in the rolling 5-hour window |
| Long lower arc (184°) | Remaining weekly quota |
| Center icon | Pulses while Gemini generates a response |

Each arc gets shorter as you use your quota. It starts green, turns amber at 50% remaining, and turns red at 20%.

If Gemini reports **4% used** for the week, the indicator shows **96% left**. A reading of `--%` means the extension cannot confirm the current quota. A reading of `0%` means the quota is exhausted.

### Installation and updates

1. Under **Assets** on the [latest release](https://github.com/Pr1nc3-Babe/gemini-quota-ball/releases/latest), download the ZIP whose name starts with `gemini-quota-ball-v` and extract it, or clone the repository.
2. Open `chrome://extensions/` in Chrome or `edge://extensions/` in Edge and turn on **Developer mode**.
3. Click **Load unpacked** and select the folder that directly contains `manifest.json`.
4. Open or refresh a Gemini chat tab.

**To update**, replace the files in the same folder or pull the latest changes. Click **Reload** on the Gemini Quota Ball extension card, then refresh your Gemini tabs.

### Using the extension

- **Hover** to see both remaining percentages and reset countdowns when available. Opening the card triggers a sync attempt with a 10-second cooldown. Click the refresh icon on the card to request an update.
- **Click the ball** to open [Gemini usage](https://gemini.google.com/usage) in a new tab. Your chat stays open.
- **Drag the ball** to reposition it. The extension remembers its position and adapts to light and dark themes. In small windows, the card adjusts its position. If space is tight, scroll inside the card to see both limits.

“Synced just now” means the extension confirmed both quotas, even if the values stayed the same. If you see “Disconnected · Reload tab”, save any unsent text and reload the tab.

Opening a chat is usually enough. The extension requests quota data on page load, checks every minute while the tab is visible, and tries to refresh when it detects that Gemini has finished responding. Gemini’s usage data can lag behind your activity.

If `--%` persists, syncing fails, or the numbers look wrong, click the ball and wait for both readings to load on the usage page. Then return to your chat. The extension uses those readings to update chat tabs for the same account. If the numbers still differ, rely on Gemini’s usage page.

### Permissions and data

The extension runs only on `gemini.google.com` and uses your signed-in session to request quota data from Gemini. It uses `storage` to cache quota readings by account and save the ball’s position locally in your browser. It uses `alarms` to schedule refreshes.

### License

Released under the [MIT License](LICENSE). This extension is independently developed and is unaffiliated with Google.

[Back to language selection](#gemini-quota-ball)
