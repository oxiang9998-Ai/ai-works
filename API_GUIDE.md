# 模型接口 — 给 AI 的调用说明（API / CLI / MCP）

这个工作台的第三个模块「模型接口」分三种接入，网页顶部对应三个标签：

- **API**：任意 AI（GPT、Claude、脚本、curl）直接调 HTTP 接口，把问题转给服务器上配好的模型（CLAUDE / DEEPSEEK / 豆包），**不需要操作浏览器**。
- **CLI**：部署者可选安装并登记命令行工具；需在执行环境中自行完成登录与授权，复制命令或用法即可运行。
- **MCP**：登记的 MCP（Model Context Protocol）服务，含通用 `mcpServers` JSON 配置和 Codex `config.toml` 片段，供 Claude / Codex / Cursor 等客户端接入。

- 网页入口：{{BASE}}/ （顶部可切 API / CLI / MCP）
- 本说明：{{BASE}}/guide
- 认证账号：`{{USER}}`　密码：`{{PASS}}`（HTTP Basic）

## 1. 有哪些模型服务商（API）

`GET {{BASE}}/state.json` 里的 `providers` 会列出当前可用的服务商、是否已配置、可用模型（不含密钥）：

| provider | 名称 | 状态 | 语言限制 | 可用模型 |
|---|---|---|---|---|
{{PROVIDERS}}

- `provider` 填 `claude` / `deepseek` / `doubao`（也认别名：`deep`、`豆包`、`ark`、`火山` …）。
- `claude` 这一路只收英文，回答固定用传统美式英语；`deepseek`、`doubao` 中英文都可以。
- `model` 可以不传，默认用该服务商第一个模型；传列表外的名字会原样转给上游。
- `doubao` 走火山方舟的 Responses API（`POST /api/v3/responses`），支持内置**联网搜索**工具；是否联网由请求里的 `web_search` 参数决定，**默认关**。
- `claude` / `deepseek` 走普通 `/chat/completions`，不支持联网。

## 1.1 豆包联网搜索（按需打开）

在 `/ask` 或 `/chat` 的请求体里加 `"web_search": true` 即可让**这一次**调用联网（不传或 `false` = 不联网，普通问答）：

```json
{ "provider": "doubao", "text": "今天北京天气怎么样？", "web_search": true }
```

- 打开后模型会自动搜索网页并给出答案，返回里多出 `sources: [{ "url": "...", "title": "..." }]`（网页回答下方也会列出「参考来源」）。不联网时没有 `sources`。
- 每次最多搜 3 个关键词（`max_tool_calls = 3`），按次计费（几分钱一次）；AI 可以只在需要最新信息时才带 `web_search: true`。
- 网页里的「联网搜索 · 关/开」按钮默认也是关，人手动打开只影响网页里下一次发送。


## 2. 一次性问答（最常用）：`POST {{BASE}}/ask`

请求体（JSON）：

```json
{ "provider": "deepseek", "text": "用一句话解释什么是量子纠缠", "model": "deepseek-chat" }
```

返回：

```json
{ "ok": true, "provider": "deepseek", "name": "DEEPSEEK", "model": "deepseek-chat", "reply": "……" }
```

- 输入也可以用 `prompt` / `message` / `question` / `content`；或者用 OpenAI 风格的多轮数组
  `{"provider":"doubao","messages":[{"role":"user","content":"..."}]}`。
- 可选字段：`system`（附加系统提示）、`temperature`、`max_tokens`、`convId`（续写工作台里某条对话）、`save:true`（把这次问答存成网页对话）。默认**一次性、不存记录**。
- 失败返回 `{"ok":false,"error":"原因"}`，HTTP 状态 400 / 500 / 502。

curl：

```bash
curl -sS -u {{USER}}:{{PASS}} -H "Content-Type: application/json" \
  -d '{"provider":"claude","text":"Reply with the single word: ok"}' {{BASE}}/ask

curl -sS -u {{USER}}:{{PASS}} -H "Content-Type: application/json" \
  -d '{"provider":"deepseek","text":"用一句话解释什么是量子纠缠"}' {{BASE}}/ask
```

Python：

```python
import requests
r = requests.post("{{BASE}}/ask", auth=("{{USER}}", "{{PASS}}"), json={"provider": "deepseek", "text": "..."})
print(r.json()["reply"])
```

## 3. 流式对话（和网页对话框一样）：`POST {{BASE}}/chat`

请求体 `{ "convId": "", "text": "...", "provider": "deepseek", "model": "deepseek-chat", "web_search": false }`，
服务器返回 SSE：

```
data: {"convId":"cv-xxxx","provider":"deepseek","model":"deepseek-chat"}
data: {"d":"增量文字"}
data: {"s":[{"url":"https://...","title":"来源标题"}]}
data: {"done":true,"aborted":false}
```

（`deepseek-reasoner` 和豆包会先发 `{"r":"思考增量"}` 再发 `{"d":"回答增量"}`；豆包带 `web_search:true` 时会额外发 `{"search":true}` 和 `{"s":[...]}` 来源列表。）
这条会写入网页里的对话记录；`convId` 传已有 id 可接着聊。

## 4. 对话记录：`GET / POST {{BASE}}/state.json`

- `GET`：返回 `{ providers:[…], conversations:[{id,title,provider,model,messages:[…]}] }`。
- `POST`：提交 `{ "conversations": [ {id,title,provider,model} ] }`，用于改名 / 删除对话（消息正文由服务器维护）。

## 5. 规则提醒

- 密钥只配在服务器 `config.json` 的 `api.providers`，接口永远不会返回密钥；调用方只需要账号密码。
- `claude` 只接受英文：其他语言先翻译成英文再发；其它服务商没有语言限制。
- 单次输入上限 20000 字；`/ask` 最长等待 180 秒，超时返回 502。

## 6. CLI 命令行工具（已登记）

`GET {{BASE}}/state.json` 里的 `clis` 会列出全部登记的 CLI（网页「模型接口 → CLI」也能看）：

| id | 名称 | 状态 | 运行用户 | 工作目录 |
|---|---|---|---|---|
{{CLIS}}

{{CLI_DETAIL}}

### 直接和 Codex CLI 对话（网页 / 接口）

网页「模型接口 → CLI」里 Codex 卡片自带对话框：选模型、选推理强度、输入任务直接发。多轮自动续同一个 Codex 线程（`threadId`），记录存在 `state.json` 的 `codex` 字段里。

- `GET {{BASE}}/codex/models` → `{ok, defaultModel, defaultEffort, models:[{id,label,defaultEffort,efforts:[...]}]}`（来自执行用户的模型缓存；可通过 `CODEX_HOME` 调整）
- `POST {{BASE}}/codex/run` `{text, model?, effort?}` → SSE：
  `data: {"model":"…","effort":"…","threadId":"…"}` / `{"threadId":"…"}` / `{"status":"运行命令: …"}` / `{"r":"思考"}` / `{"d":"回答"}` / `{"cmd":{"command":"…","exitCode":0}}` / `{"usage":{…}}` / `{"error":"…"}` / `{"done":true,"aborted":false}`
- `POST {{BASE}}/codex/new` → 清空当前 Codex 线程和对话（模型/强度保留）
- 同一时间只跑一个 Codex 任务（并发再发返回 409）；单次最长 5 分钟，可中断。执行用户由 `CODEX_USER` 指定，工作目录由 `CODEX_WORKDIR` 指定；未设置时使用该用户的 home 目录。

### 登记 / 修改 CLI：`POST {{BASE}}/cli`

```json
{
  "name": "Claude Code",
  "vendor": "Anthropic",
  "version": "1.x",
  "status": "ready",
  "command": "sudo -u $CODEX_USER -H bash -lc 'cd $CODEX_WORKDIR && claude'",
  "exec": "…可选：非交互单次执行的命令…",
  "user": "$CODEX_USER",
  "workdir": "$CODEX_WORKDIR",
  "login": "登录方式 / 状态",
  "models": "模型与参数说明",
  "desc": "一句话简介",
  "usage": "完整用法（原样展示和复制）",
  "notes": "备注"
}
```

- 有 `id` = 修改已有条目，没 `id` = 新建（返回 `{ok, created, cli}`）。
- `status` 可选 `ready`（可用）/ `testing`（测试中）/ `stopped`（停用）；`name` 必填，新建时 `command` / `exec` / `usage` 至少给一项。
- 删除：`POST {{BASE}}/cli-delete`，请求体 `{"id":"codex"}`。
- 这里是工作台登记（命令、用法、给 AI 的指令），不会自动在服务器上安装软件；装好后把命令和用法填进来即可。

## 7. MCP 服务（已登记）

`GET {{BASE}}/state.json` 里的 `mcps` 会列出全部登记的 MCP 服务：

| id | 名称 | 传输 | 命令 / 地址 | 状态 |
|---|---|---|---|---|
{{MCPS}}

{{MCP_DETAIL}}

### 登记 / 修改 MCP：`POST {{BASE}}/mcp`

```json
{
  "name": "filesystem",
  "transport": "stdio",
  "command": "npx",
  "args": ["-y", "@modelcontextprotocol/server-filesystem", "$HOME/work"],
  "env": { "KEY": "VALUE" },
  "desc": "一句话简介",
  "usage": "用法说明",
  "enabled": true
}
```

- `transport`：`stdio` 需填 `command`（`args` 可为数组或按行字符串，`env` 可为对象或 `KEY=VALUE` 按行字符串）；`http` / `sse` 需填 `url`（`http://` 或 `https://` 开头）。
- 有 `id` = 修改，没 `id` = 新建（返回 `{ok, created, mcp}`）。
- 删除：`POST {{BASE}}/mcp-delete`，请求体 `{"id":"mcp-xxxx"}`。
- 网页「模型接口 → MCP」会自动生成通用 `mcpServers` JSON 和 Codex `config.toml` 片段，可一键复制。
