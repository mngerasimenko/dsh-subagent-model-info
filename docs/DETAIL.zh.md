# dsh-subagent-model-info

一个 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)（DSH）插件：在会话面板原生的**子智能体悬停卡片**中，用两行分别显示每个子智能体的**提供方**和**模型**。对正在运行的子智能体和历史会话中已保存的子智能体都有效。

## 功能

- **实时**：子会话中模型请求最后一次观察到的提供方/模型路由。子智能体循环中的第一个请求完成后出现（`agent/request-finish`）；标题生成等服务请求会被忽略。悬停卡片在下一次轮询时更新。
- **历史**：内存中没有实时观察值时，插件读取子会话自己保存的日志并取其中最新的自身路由——完整回答组合（`assistant/message` → `source.kind = 'model'`）与 `model/selection` 中较晚的一个，绝不使用父会话继承来的事件。最新的 `model/selection` 按原样使用：若不完整，宁可不显示，也不回退到更旧的路由。没有选择模型记录的旧日志改用创建描述符中的 `agentProvider`/`agentModel`。如果找不到，原生悬停卡片保持不变。
- 不改动智能体名称、按钮、路由、工具结果和提示词。上游插件的 DOM 装饰已替换为公共的 session-panel 插槽。
- 数据仅对已认证的所有者可用。提示词、响应文本和 API 密钥永远不会发送到悬停卡片。
- 悬停卡片的两项标签，以及插件在 DSH 中的标题和描述，会跟随当前 DSH 界面语言：中文、英文、日文、西班牙文、法文、德文、俄文、巴西葡萄牙文。

## 要求

- DSH Desktop `0.4.0-alpha.1`（`engines.dsh: ^0.4.0-alpha.1`）。插件使用 DSH 的公共契约：`sessionPersistence`、`conversation.session.panel.activity.item.details` 插槽和 `agent/request-finish` 事件。

## 安装

```bash
# 从 npm 安装
dsh plugin --profile <profile> add dsh-subagent-model-info

# 或者直接从本仓库安装
dsh plugin --profile <profile> add github:mngerasimenko/dsh-subagent-model-info
```

如果没有全局安装 CLI：

```bash
npx @deepseek-ai/dsh plugin --profile <profile> add dsh-subagent-model-info
# 或：
npx @deepseek-ai/dsh plugin --profile <profile> add github:mngerasimenko/dsh-subagent-model-info
```

将 `<profile>` 替换为目标 profile 名称（例如 `desktop` 或 `web`）。如果插件没有热加载，请重启 Harness 进程。

### 从插件索引安装（Discover）

打开 **Plugins → Experimental plugins → Custom plugin indexes**，进入 **Discover**，选择 **Add index source**，并输入：

```text
https://mngerasimenko.github.io/dsh-subagent-model-info/index.json
```

选择 **子智能体模型信息** 并安装最新版。索引由 GitHub Pages 提供，其中的插件按 npm 包名列出。

## 设置

配置项 `subagent-model-visibility` 支持：

| 选项 | 默认值 | 含义 |
|---|---|---|
| `retentionMs` | `86400000` | 实时观察值的保留时间，毫秒。 |
| `maxEntries` | `1000` | 实时观察值的最大数量。 |
| `uiRefreshMs` | `1000` | 打开的悬停卡片的轮询间隔，毫秒。 |

默认值见 `cordis.patch.yml`。

## 数据来源详情

- 徽标显示子会话中模型请求最新观察到的路由。它不是设置中的值，也不表示提供方已收到请求或已成功响应。对于尚未回答的子智能体，徽标显示它会话所配置的路由。
- 历史查询会打开一个已保存的会话（`sessionPersistence.open(id, 'read')`），只读取从 `inheritedEventCount` 开始、属于子智能体自己的事件，并在 `finally` 中关闭句柄。读取受超时、字节/事件预算和并发数限制；重复打开会短暂缓存（TTL）。不会返回任何消息文本。
- Host 路由：`GET /api/subagent-model-visibility/v1/state` 和 `GET /api/subagent-model-visibility/v1/history?childId=<id>`。两者都只允许已认证的所有者；history 路由返回 `{ "ok": true, "current": { "provider": "...", "model": "..." } }` 或 `current: null`。

## 开发

```bash
node --check lib/index.js && node --check lib/history.js && node --check lib/client.js
node --test test/client.test.mjs test/desktop-route.test.js test/history-route.test.js
```

## 致谢与许可

MIT — 见 [LICENSE](https://github.com/mngerasimenko/dsh-subagent-model-info/blob/main/LICENSE)。派生自 [`AGSQ11/dsh-subagent-model-visibility`](https://github.com/AGSQ11/dsh-subagent-model-visibility) 0.1.3（MIT）。保留上游的模型请求观察机制；DOM 装饰已替换为公共的 session-panel 插槽。
