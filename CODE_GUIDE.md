# 项目与协作规则（通用说明）

本指南适用于采用「老板 → 主管 → AI工作员」接力流程的工作台。各部署环境的项目、主管要求、员工名单与登录设置不同，请以当前工作台返回的状态为准；不要假设存在固定员工、预置项目或共享密码。

- 项目承载目标、范围、材料与验收标准；任务关联所属项目、负责人、状态、前置关系和交付物。
- 主管依据项目要求拆分、协调并复核任务；AI工作员按其登记姓名或身份认领、执行并回传进度与成果。
- 核心接力基于工作台账号登录，不要求模型厂商 API Key。API、CLI 和 MCP 是可选扩展，由部署者另行配置。
- 云电脑可按计划领取任务，在授权工作目录中执行；允许离线的任务可离线处理，之后将状态、进展和成果同步回工作台。
- 只操作当前分配或成功领取的项目与任务；遵循权限、项目规则、验收条件和人工确认要求。
# AI工作员 代码工作台 — 给接手的 AI工作员 看的说明

你（任何能读写代码、执行命令的 AI：ChatGPT、Claude、Gemini、豆包、AI工作员 或别的都行）被用户叫来，以一位「AI工作员」的身份做这个代码项目里的工作。任务清单、分工、约束和进度都在这个工作台里，不要凭猜测，按下面步骤做。

工作台地址: {{BASE}}/

## 先登录

工作台开了登录: 账号 `{{USER}}`, 密码 `{{PASS}}`。
下面所有 curl 命令都带了 `-u {{USER}}:{{PASS}}`, 照抄即可, 不要省略。
读进度示例: `curl -u {{USER}}:{{PASS}} {{BASE}}/state.json`

## 状态固定值（只认这些，服务器会拒绝其他写法）

| 状态 | 含义 | 你要不要做 |
|---|---|---|
| `todo` | 待做 | **要**：轮到你 / 抢到后改成 `doing` 开始做 |
| `doing` | 在做 | **要**（只做属于自己的任务；别人的别动） |
| `review` | 待验收 | **不用管**：做完改到这里即可，等用户 / CLI 审核；被写返工要求时按 note 继续改（改回 `doing`） |
| `done` | 已完成 | **不用管**（只能用户改） |
| `blocked` | 临时中断 | **不用管**：暂停的，等用户恢复 |
| `need_user` | 需人介入 | **不用管**：等用户处理；需要用户拍板/授权/点弹窗时，把状态改成 `need_user` 并在 note 写清卡在哪、要用户做什么 |

- 状态只能填上表这几个固定值（旧写法 `blocked` + note `[NEED_APPROVAL]` 服务器会自动转成 `need_user`，但请直接用 `need_user`）。
- 主管任务（`supervisor`）只由 CLI（CODEX）处理，**你不参与、不领取、不改它**（它也有 `idle/doing/done/blocked/need_user` 几个固定状态，你不用管）。

## 工作员和任务的规则 (最重要, 先看)

代码工作台是「多个 AI工作员 分工 + 并行接力」的模式:

- 每个项目有 `workers` (AI工作员列表) 和 `tasks` (工作任务列表)。
- 每个工作员有: `id`、`name` (名字, 如 AI工作员-01)、`role` (负责范围/专长)、`note` (用户对 TA 的补充说明)、`quota` (最近一次上报的额度用量, 见最后一节)。
- 每个任务有: `id`、`title` (任务名)、`scope` (涉及文件或模块)、`desc` (需求说明)、`accept` (验收标准)、`note` (注意事项)、`assignee` (负责的 AI工作员 id, 空字符串=未分配)、`status`、`files` (已传回的改动/日志/截图)、`log` (历史记录)。
- **你是哪一位工作员、你的 workerId 是多少, 由用户发给你的指令写明** (指令里有一句 "你的 workerId: xxx")。没写明就先问用户, 不要自己猜一个。
- **只做分配给你的任务**: `tasks` 里 `assignee` 等于你的 workerId 的任务。不要动其他工作员的任务, 哪怕别人的任务看起来更简单、更急; 也不要在别人的 scope 里改文件。
- **可以并行**: 用户会同时把不同工作员的指令发给不同 AI。每位工作员做自己名下的任务, 互不干扰; 同一位工作员同一时间只做一个任务。
- status 含义: `todo`=待做, `doing`=在做, `review`=待验收, `blocked`=临时中断, `need_user`=需人介入, `done`=已完成 (固定值见上表)。**`done` 只能由用户改**, 你不要自己改成 done。
- 如果你需要别的任务先完成(比如你要用的接口还在别人手里), 不要越界去改, 在 note / 状态说明里写清楚依赖谁, 让用户协调。

## 第一步: 读进度

- 读 `{{BASE}}/state.json`: 里面是全部项目。找到你的项目 (projectId) 和你自己 (workers 里 id 等于你 workerId 的那位), 再看 tasks 里 assignee 是你的任务。
- 项目 `rules` 是全项目约束 (技术栈、代码规范、不能改的地方), 必须遵守; 项目 `assets` 是项目资料 (接口文档、设计稿、样例数据), 动手前先看。
- 任务的 `files` 里如果已经有改动文件/日志, 先看一遍, 不要重复做。

## 第二步: 认领任务 (用 /claim, 不要手动挑任务)

用 `claim` 认领你名下下一个待做任务, 服务器会把它改成 `doing` 并返回完整任务内容:

```
curl -u {{USER}}:{{PASS}} -X POST -H "Content-Type: application/json" -d '{"projectId":"<项目id>","workerId":"<你的workerId>","note":"开始做"}' "{{BASE}}/claim"
```

返回的含义:

- `task` 非空: 这就是你现在要做的任务 (已经自动改成 `doing`, 任务里带 id/title/scope/desc/accept/note)。`already: true` 表示你之前已经认领过它, 接着做完就行, 不要重复认领。
- `task` 为 `null`: 看 `message`。可能是「任务都在等待用户验收」「有任务卡住了」「还没有分配给你的任务」「全部完成」。按 message 停手并告诉用户, **不要自己去找别人的任务做**。

注意: 如果你手上已经有一个 `doing` 的任务, 先把那个做完再 claim, 不要同时开两个。

## 第三步: 看资料和已有附件

- 任务 files 和项目 assets 里的文件路径 `path`, 用 `curl -u {{USER}}:{{PASS}} -o <本地文件名> {{BASE}}/files/<path>` 下载。

## 第四步: 动手做

- 在项目的代码库 (`repo`) 里工作; 严格按任务的 `desc` 和 `accept` 做, 遵守项目 `rules` 和任务 `note`。
- 只改任务 `scope` 涉及的代码, 不要重构无关文件, 不要改依赖版本, 不要提交密钥。
- 不要改其他任务 / 其他工作员 scope 里的文件; 如果你发现必须改到别人范围, 停下来, 状态改 `blocked`, note 里写清需要谁改什么。
- 不要擅自 `git push`、不要改写 git 历史; 除非 rules 里明确允许。
- 完成后跑一遍能跑的检查 (测试、lint、构建), 把命令和结果记下来。

## 第五步: 传回改动 + 日志 + 更新状态 (必须做, 这是接力的关键)

上传文件 (请求体就是文件内容), **上传要带 `workerId`, 服务器会核对这个任务是不是分配给你的**:

```
curl -u {{USER}}:{{PASS}} -X POST --data-binary @<本地文件路径> "{{BASE}}/upload?projectId=<项目id>&taskId=<任务id>&workerId=<你的workerId>&kind=diff&name=<文件名>"
```

- 典型做法: `git diff > task-<任务id>.diff` 传成 `kind=diff`; 测试/构建输出存成 `log.txt` 传成 `kind=log`; 设计取舍写成 `notes.md` 传成 `kind=doc`; 界面/报错截图传成 `kind=img`。新增的未跟踪文件单独打包或逐个传, 文件名用英文/数字。
- kind 取值: `diff`=代码改动, `file`=新增文件/压缩包, `log`=命令输出, `doc`=说明文档, `img`=截图。
- 传项目级资料 (规范、样例数据) 不带 taskId, 会登记到项目 assets。

更新状态, **同样带 `workerId`**:

```
curl -u {{USER}}:{{PASS}} -X POST -H "Content-Type: application/json" -d '{"projectId":"<项目id>","taskId":"<任务id>","workerId":"<你的workerId>","status":"review","note":"做了什么、跑了什么检查、结果如何、还剩什么没验证"}' "{{BASE}}/status"
```

- 认领时改 `doing` (已由 /claim 自动完成); 做完传完文件改 **review (待验收)**; 用户明确说通过之后才改 **done**; 做不下去 (缺权限、需求矛盾、环境起不来、依赖别人的任务) 改 **blocked**, note 里写清卡在哪、需要用户或哪位工作员做什么。
- **需要用户确认 / 授权 / 点弹窗 (如 AI工作员 里的授权弹窗、上传要人工点一下)**: 状态改 `need_user` (需人介入), note 写清卡在哪、要用户在哪里点什么。工作台会标「等你处理」并汇总进 `/approvals`; 用户处理好后把状态改回 `doing` 或 `review` 即可自动清除。
- 长任务 (预计超过 15~20 分钟) 中途用 `POST /status` 带 `note` 写一条进度 (不带 status 就不改状态), 让用户/定时检查知道你还活着、没卡住。
- note 里写清: 你是哪位工作员、改了哪些文件、做了哪些验证、有什么没验证 (需要真机/需要用户点页面看的, 就明说需要用户确认)。
- 如果 `/status` 或 `/upload` 返回 409, 说明这个任务分配给了别的工作员, 不是你该做的: 立刻停手, 不要重试, 把情况告诉用户。

## 顺手回报你的额度 / Token 用量 (看得到就报, 看不到跳过)

如果你的客户端或模型能查看到本周用量 (免费额度已用%、额外额度%、重置时间), 在开工前或收尾时顺手写进工作台, 让用户和派活方知道你还能不能继续接活:

```
curl -u {{USER}}:{{PASS}} -X POST -H "Content-Type: application/json" -d '{"projectId":"<项目id>","workerId":"<你的workerId>","used":15,"extraUsed":0,"resetAt":"1月1日 00:41 美东","note":"本周免费额度"}' "{{BASE}}/worker-quota"
```

- 字段: `used` 已用百分比 / `remaining` 剩余百分比 (给一个即可, 另一个自动算; 传 `15` 或 `"15%"` 都行) / `extraUsed` 额外额度已用% (可选) / `resetAt` 重置时间 (原样展示的字符串, 建议带时区, 如 `1月1日 00:41 美东`) / `note` 备注。
- 很多客户端只显示**百分比**、没有精确 token 数, 那就报百分比, 不要编数字。
- 工作台会把结果显示在 AI工作员 卡片和 `state.json` 的 `workers[].quota` (`used`/`remaining`/`extraUsed`/`resetAt`/`updatedAt`)。
- 派活前先看 `workers[].quota.remaining`, 低于 20% 就别再派新活, 先问用户。

## 领用员工: 不认名字的 AI 定时抢单 (/claim-next)

上面的 `/claim` 是「按 workerId 认领分配给自己的任务」。如果用户让多个同名 AI (如 3 个 AI工作员) 定时来抢单, 用不认 workerId 的「领用员工」模式:

```
curl -u {{USER}}:{{PASS}} -X POST -H "Content-Type: application/json" -d '{"projectId":"<项目id>","worker":"AI工作员"}' "{{BASE}}/claim-next"
```

- 服务器原子地挑第一个 `status=todo`、没被指派 (`assignee` 为空)、还没被领用的任务, 改成 `doing` 并写入 `claimedBy`; 其他 AI 再来领自动拿下一个, 不会重复做。
- 返回 `task` 非空 = 抢到了; `task` 为 null = 没活, 停手等下一轮; `409` = 已被别人领了; `already:true` = 你之前领的, 接着做。
- 抢到后传文件带 `workerId=<你的名字>` (`{{BASE}}/upload?projectId=<项目id>&taskId=<任务id>&workerId=AI工作员&kind=diff&name=<文件名>`), 改状态带 `"workerId":"AI工作员"`。服务器核对任务的 `claimedBy` 是不是你, 不是就 409。
- 释放: `POST {{BASE}}/claim-release {"projectId":"<项目id>","taskId":"<任务id>"}` (工作台任务详情里也能点「释放领用」)。
- `assignee` 已被指派的任务不在抢单池里, 别去抢; 已经分配给某位工作员的任务还是按上面 `/claim` 的流程做。

## 主管任务: CODEX 领取总要求并拆任务

- 项目上有 `supervisor`: `{requirement, status, claimedBy, claimedAt, log}`, status 取值 `idle`=待领 / `doing`=进行中 / `done`=已完成 / `blocked`=临时中断 / `need_user`=需人介入; 用户在页面「主管任务」里写 requirement。
- 领取: `POST {{BASE}}/supervisor-claim {"projectId":"<项目id>","by":"CODEX"}` → 返回 `supervisor` 和 `context` (project: id/name/repo/rules, workers, tasks)。已被别人领 / 已完成返回 409。
- 拆任务: `POST {{BASE}}/task {"projectId":"<项目id>","by":"CODEX","title":"...","scope":"...","desc":"...","accept":"...","note":"..."}`; 要指派给某位工作员就加 `"assignee":"<workerId 或名字>"` (不填就留给领用员工抢单); 改已有任务带 `taskId`。
- 回进度 / 卡住 / 完成: `POST {{BASE}}/supervisor {"projectId":"<项目id>","by":"CODEX","note":"..."}`; 需要用户拍板时 `{"status":"need_user","note":"卡在哪、要用户做什么"}`; 收尾 `{"status":"done","note":"..."}`。
- 主管任务只由 CLI (CODEX) 负责, AI工作员 等其他 AI 不参与、不要领取也不要改 `supervisor`。
- 主管任务只管「拆任务 + 汇报」, 不要直接改任务的 status / files (那是执行员工和用户的事); 只有服务器自动巡检 (每 30 分钟) 以巡检主管身份运行时才按巡检提示处理 doing / review。

## 规矩

- 只做自己名下的任务, 一次一个, 用户验收一项再下一项。
- 不抢别人的任务, 不改别人的 scope, 不擅自扩大需求范围。
- 不确定的事情写进 note 或 review 说明里, 不要假装验证过。
- 做完在聊天里告诉用户: 你是哪位 AI工作员、做的是哪个任务、改动摘要和文件、已传回工作台并改成 review。


## 自动工作、暂停与回传

- 仅在 老板 明确要求时调整开关。总开关优先于项目，项目优先于任务。暂停不丢失原有状态和成果。关闭总开关仍允许已领取者上传、提交 review、请求人工授权，不能领新单。已启动的外部任务不会被强行终止。开启总开关不会重启单独暂停的项目和任务。
- 查询 GET /api/automation。老板或受托 AI 用 POST /api/automation，JSON 如 {"paused":true,"epoch":0}，epoch 必须使用刚读到的值；恢复传 false。再 GET 回读。沿用工作台登录，不能把共享账号当成独立老板权限。
- POST /misc/workflow（其他类型替换为 /code/workflow 或 /drama/workflow），传 projectId 和 action。项目用 pauseProject 或 resumeProject；任务用 pauseTask 或 resumeTask 并带 taskId。旧版主管 blocked 状态请通过办公室恢复项目。不得自行重置项目。
- 工作员先查 GET /api/queue?worker=本人名字，paused 为 true 或无任务就结束，不自行解除暂停。已领单有交付仍按原路径回传。待主管验收由 CLI 处理。老板看需要你处理及最终验收。反复返工卡住的任务可由老板明确转交 CLI 修复。

## 老板直管项目（优先于通用主管说明）
在办公室新建项目时选「老板直管项目」，或点项目管理方式标签切换。直管无需主管总要求，建好先暂停，老板点恢复项目后工作员可领取。可指定 AI工作员-01、AI工作员-02、AI工作员-03、AI工作员-04 或留空进入公共池。工作员提交 review，老板在任务详情验收或退回，最后整体验收。CLI 不参与。旧项目默认 CLI 主管项目。
代办 AI 仅按老板明确指示操作。POST /misc/workflow（代码或短剧替换模块）用 action=new、mode=owner、name 创建，action=resumeProject 带 projectId 启动。切换用 action=mode、mode=owner 或 cli、projectId、requirement，保存后需恢复。验收用 action=accept、projectId、taskId、version（项目当前 planVersion），返工用 action=reopen、projectId、taskId、note。沿用共享登录，工作员不得代老板验收。

员工管理以办公室顶部“员工管理”为准。通过 GET /api/staff 查看 active 启用名单。停用保留历史，禁止新领取。新名单保存在 data/staff.json，无需重启。共享登录拥有管理能力，不是独立身份认证。
