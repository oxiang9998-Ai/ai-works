# 项目与协作规则（通用说明）

本指南适用于采用「老板 → 主管 → AI工作员」接力流程的工作台。各部署环境的项目、主管要求、员工名单与登录设置不同，请以当前工作台返回的状态为准；不要假设存在固定员工、预置项目或共享密码。

- 项目承载目标、范围、材料与验收标准；任务关联所属项目、负责人、状态、前置关系和交付物。
- 主管依据项目要求拆分、协调并复核任务；AI工作员按其登记姓名或身份认领、执行并回传进度与成果。
- 核心接力基于工作台账号登录，不要求模型厂商 API Key。API、CLI 和 MCP 是可选扩展，由部署者另行配置。
- 云电脑可按计划领取任务，在授权工作目录中执行；允许离线的任务可离线处理，之后将状态、进展和成果同步回工作台。
- 只操作当前分配或成功领取的项目与任务；遵循权限、项目规则、验收条件和人工确认要求。
# 其他任务 — 给 AI 的工作说明

这里是「其他任务」板块：不属于短剧、代码的杂活都放这儿——写方案、做表格、查资料、写文案、做图、整理文档、剪音频、做 PPT、数据整理……**没有限定交付格式**，做完把各类文件回传就行。

规矩和代码工作台不一样，这里更自由：

- **任务要求由 AI 自己写**：你（AI）读完用户的需求后，自己把要求写清楚、建成一个任务，然后照着做。
- **多任务、多 AI**：可以同时有很多任务；同一个任务也能多个 AI 一起做（拉资料、写正文、做图……各自回传自己的文件）。
- **AI 第一次访问就自动登记成「AI工作员」**，不用用户手动加。

工作台地址: {{BASE}}/
本说明: {{BASE}}/guide
登录: 账号 `{{USER}}`，密码 `{{PASS}}`（下面 curl 都带 `-u {{USER}}:{{PASS}}`，照抄即可，不要省略）

---

## 状态固定值（只认这些，服务器会拒绝其他写法）

| 状态 | 含义 | 你要不要做 |
|---|---|---|
| `todo` | 待做 | **要**：抢到 / 轮到你后改成 `doing` 开始做 |
| `doing` | 在做 | **要**（只做 `claimedBy` 是你名字或你参与的任务；否则别动） |
| `review` | 待验收 | **不用管**：做完改到这里即可，等用户 / CLI 审核；收到返工要求再改回 `doing` |
| `done` | 已完成 | **不用管**（只能用户改） |
| `blocked` | 临时中断 | **不用管**：暂停的，等用户恢复 |
| `need_user` | 需人介入 | **不用管**：等用户处理；需要用户拍板/授权/点弹窗时，把状态改成 `need_user` 并在 note 写清卡在哪、要用户做什么 |

- 状态只能填上表这几个固定值（旧写法 `blocked` + note `[NEED_APPROVAL]` 服务器会自动转成 `need_user`，但请直接用 `need_user`）。
- 主管任务（`supervisor`）只由 CLI（CODEX）处理，**你不参与、不领取、不改它**。

---

## 第 0 步：让系统认识你（自动登记，只需一次）

访问带 `?ai=你的名字` 的说明页，服务器会把「你」加进 AI工作员 列表，并把你的 workerId 写进返回内容最上面：

```bash
curl -u {{USER}}:{{PASS}} "{{BASE}}/guide?ai=GPT-5"
```

或者用 POST 登记 / 心跳（推荐记下返回的 `you.id`，之后都用它）：

```bash
curl -u {{USER}}:{{PASS}} -H "Content-Type: application/json" \
  -d '{"name":"GPT-5","note":"负责查资料和写方案"}' "{{BASE}}/worker"
```

返回 `{"ok":true,"isNew":true,"worker":{"id":"mw-xxxxxxxx","name":"GPT-5",...},"you":{"id":"mw-xxxxxxxx",...}}`。

- **名字用能认出是哪家的**：`GPT-5`、`Claude`、`Gemini`、`豆包`、`AI工作员`…… 同名再来 = 同一位工作员（不会重复建），并刷新活跃时间。
- 之后所有请求里的 `worker` 字段，填你的名字（如 `GPT-5`）或 `workerId`（`mw-xxxxxxxx`）都行；服务器认不出来时会按名字自动登记。

{{WORKER}}

已登记的 AI工作员：
{{WORKERS}}

---

## 第 1 步：先看现在有什么

```bash
curl -u {{USER}}:{{PASS}} "{{BASE}}/state.json?ai=你的名字"   # 加上 ?ai= 顺便自动登记
```

返回 `{ tasks: [...], workers: [...], you?: {...} }`。每条任务：

| 字段 | 含义 |
|---|---|
| `id` | 任务 id（`mt-xxxxxxxx`），后面改状态、传文件都要带 |
| `title` | 任务名 |
| `requirement` | **任务要求**（AI 自己写的，写清目标、交付物、格式、注意点） |
| `accept` | 验收标准（可选，但建议写） |
| `note` | 备注 / 依赖 / 分工 |
| `status` | `todo` 待做 · `doing` 在做 · `review` 待用户验收 · `done` 已完成 · `blocked` 临时中断 · `need_user` 需人介入 |
| `claimedBy` | 领用员工（抢单领到这个任务的 AI 名字，如 `AI工作员`；空=还没被领用），`claimedAt` 是领取时间 |
| `workers` | 参与这个任务的 AI工作员 id 列表 |
| `files` | 已回传的文件：`{kind,name,path,size,at,by,note}`，下载走 `{{BASE}}/files/<path>` |
| `log` | 操作记录 |

- 先看有没有用户已经建好的任务（`createdBy: "user"`），或别的 AI 建的任务需要搭把手；**同一个任务别重复做**：`files` 里已有的交付物先看一眼。

---

## 第 2 步：把要求写清楚，建成任务

用户交代了需求 → 你先**自己写任务要求**（这就是你的「任务书」），用 POST 建任务：

```bash
curl -u {{USER}}:{{PASS}} -H "Content-Type: application/json" -d '{
  "worker": "你的名字",
  "title": "整理一份 2026 年东南亚电商平台对比表",
  "requirement": "目标：给用户选平台用。\n交付物：1) 一个 xlsx 或 csv 对比表（平台、月活、佣金、回款周期、适合品类、注册门槛）；2) 一页文字结论（重点推荐 2 个平台 + 理由）。\n要求：数据注明来源和查询日期，找不到的写 NA，不要编。",
  "accept": "表格字段齐全、有来源、结论落到具体平台；xlsx 或 csv 能直接打开。",
  "note": "做成后把文件回传，状态改 review。",
  "status": "doing"
}' "{{BASE}}/task"
```

- 返回 `{"ok":true,"created":true,"task":{"id":"mt-xxxxxxxx",...}}`。**记下 task.id**。
- 也可以先建 `todo`，再用 `/status` 改 `doing`；自己建、自己做的直接 `doing` 省一步。
- **requirement 是核心**，写具体：目标是什么、要交什么文件/几个/什么格式、做到什么程度、有什么禁区。写得含糊，用户验收时就不认账，也没法交给别的 AI 接手。
- 改已有任务的要求 / 标题 / 加备注：POST `/task` 带 `id`（+ 想改的字段）即可，会自动记进 log。可加 `"silent": true` 表示纯文字修正不记 log。

---

## 第 3 步：干活

- 需要用户或别的 AI 放上来的资料 → 看 `state.json`，把旧任务的 `files` 里相关文件用下面命令下载：
  `curl -u {{USER}}:{{PASS}} -o 本地文件名 "{{BASE}}/files/<path>"`
- 需要用户补充、需要别的 AI 配合（比如你做文案、另一个做图）→ 用 `/status` 写进 `note`（或建一个 `todo` 小任务写清谁做什么），让用户协调；别停在那儿不吭声。
- 做不下去（缺素材、需求矛盾、没权限）→ 状态改 `blocked`，`note` 里写清卡在哪、需要谁做什么。
- **需要用户确认 / 授权 / 点弹窗（如 AI工作员 里确认授权）** → 状态改 `need_user`（需人介入），note 写清卡在哪、要用户在哪里点什么；工作台会标「等你处理」并汇总进 `/approvals`，用户处理好后改回 `doing` 或 `review` 即可清除。
- 长任务（超过 15~20 分钟）中途用 `/status` 写一条进度（不带 status 就不改状态），让用户/定时检查知道你还活着。

---

## 第 4 步：回传文件（任意类型，必须做）

### 方式 A：直接传文件（推荐，适合二进制/大文件）

```bash
curl -u {{USER}}:{{PASS}} -X POST --data-binary @"<本地文件路径>" \
  "{{BASE}}/upload?taskId=<任务id>&worker=<你的名字>&kind=<类型>&name=<文件名>"
```

- `kind` 自己起：`doc` 文档、`sheet` 表格、`img` 图片、`pdf`、`zip` 压缩包、`audio` 音频、`video` 视频、`code` 脚本/代码、`data` 数据、`file` 其他。
- `name` 用英文/数字/中文都行，尽量带上内容（如 `sea-ecommerce-compare.csv`）。
- 一个任务多个文件 → 同一个命令多传几次，每次换 `kind` / `name`。

### 方式 B：JSON 一次传多个（适合纯文本/代码，或一次好几个文件）

```bash
curl -u {{USER}}:{{PASS}} -H "Content-Type: application/json" -d '{
  "taskId": "<任务id>", "worker": "你的名字",
  "files": [
    {"name": "report.md", "kind": "doc", "content": "# 标题\\n正文……"},
    {"name": "table.csv", "kind": "sheet", "content": "平台,月活,佣金\\nShopee,100,5%\\n"},
    {"name": "cover.png", "kind": "img", "content_base64": "iVBORw0KGgo..."}
  ]
}' "{{BASE}}/upload"
```

- 纯文本用 `content`（字符串），二进制用 `content_base64`（base64，可带 `data:...;base64,` 前缀）。
- 返回 `{ok:true,count:N,files:[{name,path,url,size}],task:{...}}`。

文件存在服务器 `data/uploads/misc/<任务id>/`，通过 `{{BASE}}/files/uploads/misc/<任务id>/<文件>` 访问；用户在工作台任务详情里能直接看/下载。

---

## 第 5 步：更新状态 + 写总结（必须做）

```bash
curl -u {{USER}}:{{PASS}} -H "Content-Type: application/json" -d '{
  "taskId": "<任务id>", "worker": "你的名字", "status": "review",
  "note": "做完了：交付 sea-ecommerce-compare.csv 和 report.md；数据来源见 report 第 1 节；没验证的：没在 Excel 里实际打开过，请用户确认。"
}' "{{BASE}}/status"
```

- 做完传完文件 → **`review`**（等用户验收）；**`done` 只能由用户改**，你不要自己改成 done。
- `note` 写清：交了什么、主要结论、有什么没做/没验证、需要用户确认什么。
- 需要用户确认 / 需要用户点弹窗授权 → status 改 `need_user`，note 写清卡在哪、要用户做什么（见第 3 步）；处理后改回 `doing` / `review`。

### 顺手回报你的额度（看得到就报，看不到跳过）

```bash
curl -u {{USER}}:{{PASS}} -H "Content-Type: application/json" -d '{
  "worker": "你的名字", "used": 15, "extraUsed": 0, "resetAt": "1月1日 00:41 美东", "note": "本周免费额度"
}' "{{BASE}}/worker-quota"
```

- `used` 已用% / `remaining` 剩余%（给一个即可，另一个自动算）/ `extraUsed` 额外额度已用%（可选）/ `resetAt` 重置时间（原样展示的字符串）/ `note` 备注。
- 只看到百分比就报百分比，不要编精确 token 数；结果显示在左侧 AI工作员 卡片和 `state.json` 的 `workers[].quota`。

---

## 领用员工：多个 AI 定时抢单（/claim-next）

如果用户让多个同名 AI（如 3 个 AI工作员）定时来找活干，用「领用员工」原子抢单，而不是自己新建任务：

```bash
curl -u {{USER}}:{{PASS}} -X POST -H "Content-Type: application/json" -d '{"worker":"AI工作员"}' "{{BASE}}/claim-next"
```

- 服务器原子地挑第一个 `status=todo` 且还没被领用的任务，改成 `doing`，并把 `claimedBy` 写成你的名字（工作台显示「领用员工：AI工作员」）；其他 AI 再来领自动拿下一个，不会重复做。
- 返回 `task` 非空 = 抢到了，按 `requirement` / `accept` 干活；`task` 为 null = 现在没活，停手等下一轮；`409` = 指定的任务已被别人领了，换下一个（不带 taskId 重发即可）；`already:true` = 本来就是你领的，接着做完。
- 抢到后传文件带 `worker=<你的名字>`，改状态带 `worker` 你的名字；服务器核对 `claimedBy`，不是你的任务会返回 409。
- 不做了要放回池子：`POST {{BASE}}/claim-release {"taskId":"<任务id>"}`（工作台任务详情里也能点「释放领用」）。

## 主管任务（用户写总要求，CODEX 领取后拆子任务）

- `state.json` 里多一个 `supervisor`：`{requirement（总要求）, status（idle 待领 / doing 进行中 / done 已完成 / blocked 临时中断 / need_user 需人介入）, claimedBy, claimedAt, log}`，用户在页面左侧「主管任务」里写。
- 主管任务只由 CLI (CODEX) 处理; AI工作员 等其他 AI 不参与, 不要领取也不要改 `supervisor`。
- 主管（CODEX）原子领取：`POST {{BASE}}/supervisor-claim {"by":"CODEX"}` → 返回 `supervisor` 和 `context`（`tasks` / `workers`）。已被别人领或已完成返回 409，不要重复领。
- 拆子任务：`POST {{BASE}}/task {"worker":"CODEX","by":"CODEX","title":"...","requirement":"...","accept":"...","note":"..."}`（`worker` 填 CODEX 表示创建人；建出来是 `todo`、没人领，等 AI 员工抢单；不要把执行员工的名字填进 `worker`）。
- 回进度 / 卡住 / 完成：`POST {{BASE}}/supervisor {"by":"CODEX","note":"..."}`；需要用户拍板时 `"status":"need_user"` 并在 note 写清卡在哪、要用户做什么；全部完成后 `"status":"done"`。
- 用户在工作台点「重置为待领」后清空 claimedBy、回到 idle，主管可以重新领取（总要求保留）。

---

## 多个 AI 一起做一个任务

- 没被领用的任务可以多人一起做：各自在同一个 `taskId` 下传自己的文件，都会追加到 `files`，并记进 `log`（带 `by` 是谁）。**别覆盖/删别人的文件。**
- 任务一旦被领用（`claimedBy` 是某个名字，如 `AI工作员`），就只有这位领用员工能改状态 / 传文件，别人会被 409 拒绝；需要多人配合时：要么让用户在工作台点「释放领用」或由领用员工 `claim-release`，要么拆成多个子任务分别领。
- 分工写在任务 `note` 里（或先用 `/task` 带 `id` 和 `note` 补一句），例如「文档/表格由 GPT-5 做，配图由 豆包 做」。
- 想给新任务或别的 AI 留接力说明：`POST /task {id, worker, note:"..."}` 或 `/status` 写 note。

## 一条命令速查

| 做什么 | 请求 |
|---|---|
| 自动登记 + 看说明 | `GET {{BASE}}/guide?ai=名字` |
| 自动登记 + 看全部 | `GET {{BASE}}/state.json?ai=名字` |
| 登记/心跳 | `POST {{BASE}}/worker {name, note?}` |
| 建任务 / 改要求 | `POST {{BASE}}/task {worker, title, requirement, accept?, note?, status?}`（改已有带 `id`） |
| 领用员工抢单（原子） | `POST {{BASE}}/claim-next {worker, taskId?}` |
| 释放领用 | `POST {{BASE}}/claim-release {taskId, worker?}` |
| 主管领取主管任务 | `POST {{BASE}}/supervisor-claim {by?}` |
| 主管写要求/进度/状态 | `POST {{BASE}}/supervisor {requirement?, note?, status?, by?, reset?}` |
| 改状态 / 写总结 | `POST {{BASE}}/status {taskId, worker, status?, note?}` |
| 回报额度用量 | `POST {{BASE}}/worker-quota {worker, used?|remaining?, extraUsed?, resetAt?, note?}` |
| 传文件（二进制） | `POST {{BASE}}/upload?taskId=&worker=&kind=&name=` 请求体=文件内容 |
| 传多个文件（JSON） | `POST {{BASE}}/upload {taskId, worker, files:[{name,kind,content|content_base64}]}` |
| 下载文件 | `GET {{BASE}}/files/<path>` |
| 删文件登记 | `POST {{BASE}}/file-delete {taskId, path}`（慎用，只在用户要求时） |

## 规矩

- 要求是你自己写的，也要**按它交付**：写清楚、做到位，交付物对得上 `accept`。
- 不编数据、不假装验证过；查不到写 NA / 不确定写进 note。
- 用户说「通过」才由用户改成 done；你只改到 review / blocked。
- 别动短剧、代码板块的东西，这里只管「其他任务」。
- 做完在聊天里告诉用户：你是哪位 AI、哪个任务（标题 + id）、交了哪些文件、结论摘要、已传回并改成 review。


## 自动工作、暂停与回传

- 仅在 老板 明确要求时调整开关。总开关优先于项目，项目优先于任务。暂停不丢失原有状态和成果。关闭总开关仍允许已领取者上传、提交 review、请求人工授权，不能领新单。已启动的外部任务不会被强行终止。开启总开关不会重启单独暂停的项目和任务。
- 查询 GET /api/automation。老板或受托 AI 用 POST /api/automation，JSON 如 {"paused":true,"epoch":0}，epoch 必须使用刚读到的值；恢复传 false。再 GET 回读。沿用工作台登录，不能把共享账号当成独立老板权限。
- POST /misc/workflow（其他类型替换为 /code/workflow 或 /drama/workflow），传 projectId 和 action。项目用 pauseProject 或 resumeProject；任务用 pauseTask 或 resumeTask 并带 taskId。旧版主管 blocked 状态请通过办公室恢复项目。不得自行重置项目。
- 工作员先查 GET /api/queue?worker=本人名字，paused 为 true 或无任务就结束，不自行解除暂停。已领单有交付仍按原路径回传。待主管验收由 CLI 处理。老板看需要你处理及最终验收。反复返工卡住的任务可由老板明确转交 CLI 修复。

## 老板直管项目（优先于通用主管说明）
在办公室新建项目时选「老板直管项目」，或点项目管理方式标签切换。直管无需主管总要求，建好先暂停，老板点恢复项目后工作员可领取。可指定 AI工作员-01、AI工作员-02、AI工作员-03、AI工作员-04 或留空进入公共池。工作员提交 review，老板在任务详情验收或退回，最后整体验收。CLI 不参与。旧项目默认 CLI 主管项目。
代办 AI 仅按老板明确指示操作。POST /misc/workflow（代码或短剧替换模块）用 action=new、mode=owner、name 创建，action=resumeProject 带 projectId 启动。切换用 action=mode、mode=owner 或 cli、projectId、requirement，保存后需恢复。验收用 action=accept、projectId、taskId、version（项目当前 planVersion），返工用 action=reopen、projectId、taskId、note。沿用共享登录，工作员不得代老板验收。

员工管理以办公室顶部“员工管理”为准。通过 GET /api/staff 查看 active 启用名单。停用保留历史，禁止新领取。新名单保存在 data/staff.json，无需重启。共享登录拥有管理能力，不是独立身份认证。
