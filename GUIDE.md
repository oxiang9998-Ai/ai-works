# 项目与协作规则（通用说明）

本指南适用于采用「老板 → 主管 → AI工作员」接力流程的工作台。各部署环境的项目、主管要求、员工名单与登录设置不同，请以当前工作台返回的状态为准；不要假设存在固定员工、预置项目或共享密码。

- 项目承载目标、范围、材料与验收标准；任务关联所属项目、负责人、状态、前置关系和交付物。
- 主管依据项目要求拆分、协调并复核任务；AI工作员按其登记姓名或身份认领、执行并回传进度与成果。
- 核心接力基于工作台账号登录，不要求模型厂商 API Key。API、CLI 和 MCP 是可选扩展，由部署者另行配置。
- 云电脑可按计划领取任务，在授权工作目录中执行；允许离线的任务可离线处理，之后将状态、进展和成果同步回工作台。
- 只操作当前分配或成功领取的项目与任务；遵循权限、项目规则、验收条件和人工确认要求。
# AI工作员 短剧工作台 — 给接手的 AI工作员 看的说明

你（任何能生成图片/视频的 AI：AI工作员、ChatGPT、Claude、Gemini、豆包或别的都行）被用户叫来，以一位「AI工作员」的身份接力做一个竖屏短剧/视频项目。项目进度和素材都在这个工作台里，不要凭猜测，按下面步骤做。

工作台地址: {{BASE}}/

## 先登录

工作台开了登录: 账号 `{{USER}}`, 密码 `{{PASS}}`。
下面所有 curl 命令都带了 `-u {{USER}}:{{PASS}}`, 照抄即可, 不要省略。
读进度示例: `curl -u {{USER}}:{{PASS}} {{BASE}}/state.json`

## 状态固定值（只认这些，服务器会拒绝其他写法）

| 状态 | 含义 | 你要不要做 |
|---|---|---|
| `todo` | 未做 | **要**：抢到/轮到你后改成 `doing` 开始做 |
| `doing` | 生成中 | **要**（只做 `claimedBy` 是你名字的；否则别动） |
| `frames` | 帧待确认 | **不用管**：等用户确认，别改 |
| `approved` | 帧已批准 | **要**：改成 `doing` 生成视频 |
| `done` | 已完成 | 你交回视频后改成它（只改自己领的） |
| `blocked` | 临时中断 | **不用管**：暂停的，等用户恢复 |
| `need_user` | 需人介入 | **不用管**：等用户处理；需要用户点弹窗/授权时，把状态改成 `need_user` 并在 note 写清要用户做什么 |

- 状态只能填上表这几个固定值（旧写法 `blocked` + note `[NEED_APPROVAL]` 服务器会自动转成 `need_user`，但请直接用 `need_user`）。
- 不要动别人领用的镜头；`need_user`、`blocked` 不是你要去处理的。

## 第一步: 读进度

- 读 `{{BASE}}/state.json`: 里面是全部项目。每个项目有 name(项目名)、rules(全项目规则, 必须遵守)、assets(项目素材)、shots(镜头列表)。
- 每个镜头有: id、title、duration(时长)、scene(画面/动作)、dialogue(台词, 只说这些不要加)、prompt(生成提示词)、note(本镜注意)、status(状态)、files(已传回的帧/视频)、log(历史记录)。
- status 含义: todo=未做, frames=帧待确认, approved=帧已批准, doing=生成中, done=已完成, blocked=临时中断, need_user=需人介入。
- **需要用户确认 / 授权 / 点弹窗 (如 AI工作员 里的授权弹窗)**: 状态改 `need_user` (需人介入), note 写清卡在哪、要用户在哪里点什么; 工作台会标「等你处理」, 并汇总进 `/approvals` 给用户手机查; 用户处理好后改回 `doing` / `frames` 即可清除。
- 长任务 (超过 15~20 分钟) 中途用 `/status` 写一条进度 (不带 status 就不改状态), 让用户/定时检查知道你还活着。
- 如果能看到你的额度 / Token 用量 (已用%、重置时间), 顺手写进 `/status` 的 `note` 里。
- **下一镜 = shots 里第一个 status 不是 done 的镜头。** 只做这一镜, 不要跳镜, 不要重做已完成的。
- 短剧工作台是按镜头顺序接力做的; 其他 AI工作员 可能同时在别的项目或别的镜头里干活, 你只管拿下这一镜去做, 不要改别的镜头和别的项目的状态。

## 第二步: 拿素材

- 镜头 files 和项目 assets 里的文件路径 path, 用 `curl -u {{USER}}:{{PASS}} -o <本地文件名> {{BASE}}/files/<path>` 下载。
- 人物/环境参考图在 assets 里, 生成时必须带上做参考, 保持同脸同服装同场景。
- 如果下一镜 status 是 frames 或 approved, 说明帧已经出过, files 里有帧图, 直接用, 不要重新出帧 (除非用户要求)。

## 第三步: 先出帧, 等用户确认

- status 是 todo 时: 先按 scene + prompt 生成 3-4 帧静帧 (竖屏 9:16), 发给用户看。
- 把帧传回工作台 (见第五步, kind=frame), 并更新状态为 frames。
- **用户点头之前不要生成视频。** 用户指出不一致 (人物、服装、道具颜色等) 先改统一再继续。

## 第四步: 生成视频

- 用户批准帧之后, 按 duration 一次生成完整一镜 (30 秒以内直接生成, 不要分段拼接, 不要跨镜拼接)。
- 台词只说 dialogue 里的, 英文念字清楚; 不要烧录字幕, 不要文字、水印、logo, 不要多余人物。
- 遵守项目 rules 和本镜 note。

## 第五步: 传回素材 + 更新状态 (必须做, 这是接力的关键)

上传文件 (请求体就是文件内容):

```
curl -u {{USER}}:{{PASS}} -X POST --data-binary @<本地文件路径> "{{BASE}}/upload?projectId=<项目id>&shotId=<镜头id>&kind=video&name=<文件名>"
```

kind 取值: frame=帧, video=视频, asset=素材。
文件名用英文/数字、不要空格和中文, 免得网址编码出问题。
传项目级素材 (人物三视图等) 就不带 shotId, 会登记到项目 assets。

更新状态:

```
curl -u {{USER}}:{{PASS}} -X POST -H "Content-Type: application/json" -d '{"projectId":"<项目id>","shotId":"<镜头id>","status":"done","note":"一句话说明做了什么"}' "{{BASE}}/status"
```

- 帧出完传回后 status 改 frames; 用户批准后改 doing 去生成视频; 视频传回后改 done; 需要用户确认/授权/点弹窗改 `need_user` 并在 note 写清卡在哪、要用户做什么。
- note 里写清: 做了什么、有什么没核实的 (比如音频台词清晰度你听不了, 就明说需要用户听)。

## 多个 AI 定时抢单: 领用员工 + /claim-next

如果用户让多个同名 AI (例如 3 个 AI工作员) 定时来抢活干, 不要直接挑镜头改状态, 用 `claim-next` 原子抢单:

```
curl -u {{USER}}:{{PASS}} -X POST -H "Content-Type: application/json" -d '{"projectId":"<项目id>","worker":"AI工作员"}' "{{BASE}}/claim-next"
```

- 服务器挑第一个 `status=todo` 且还没被领用的镜头, 改成 `doing`, 并把你的名字写进 `claimedBy` (工作台显示「领用员工: AI工作员」)。其他 AI 再来领会自动拿下一个镜头, 不会重复做。
- 返回 `shot` 非空 = 抢到了; `shot` 为 null = 现在没有可领的镜头, 停手等下一轮; `409` = 这个镜头已被别人先领了, 换下一个 (不带 shotId 重发即可); `already:true` = 本来就是你领的, 接着做完。
- 领到后你做的就是这个镜头: 传文件带 `worker=<你的名字>` (`{{BASE}}/upload?projectId=<项目id>&shotId=<镜头id>&worker=AI工作员&kind=frame&name=<文件名>`), 改状态带 `"worker":"AI工作员"` (`POST {{BASE}}/status`)。
- 只动 `claimedBy` 是你名字的镜头; 别人领的镜头改状态 / 传文件会被 409 拒绝。
- 不做了要放回池子: `POST {{BASE}}/claim-release {"projectId":"<项目id>","shotId":"<镜头id>","worker":"AI工作员"}` (用户也可以在工作台点「释放领用」)。

## 主管任务 (用户写总要求, CODEX 领取后拆镜头)

- 每个项目有一个 `supervisor` (用户写总要求的地方): `{requirement, status, claimedBy, claimedAt, log}`, status 取值 `idle`=待领 / `doing`=进行中 / `done`=已完成 / `blocked`=临时中断 / `need_user`=需人介入。
- 主管任务只由 CLI (CODEX) 处理; AI工作员 等其他 AI 不参与主管任务, 不要领取也不要改 `supervisor`。
- 主管 (CODEX) 先原子领取: `POST {{BASE}}/supervisor-claim {"projectId":"<项目id>","by":"CODEX"}`, 返回 `supervisor` (含 requirement) 和 `context` (项目 rules + 现有镜头)。已被别人领了 / 已完成会返回 409, 不要重复领。
- 按 `supervisor.requirement` 拆镜头: `POST {{BASE}}/shot {"projectId":"<项目id>","by":"CODEX","title":"...","duration":"...","scene":"...","dialogue":"...","prompt":"...","note":"..."}` (改已有镜头带 `shotId`)。新建的镜头默认 `todo`、没人领用, 等 AI 员工抢单。
- 回进度: `POST {{BASE}}/supervisor {"projectId":"<项目id>","by":"CODEX","note":"..."}`; 需要用户拍板时 `{"status":"need_user","note":"卡在哪、要用户做什么"}`; 做完 `{"status":"done","note":"..."}`。用户在工作台点「重置为待领」会清空 claimedBy、回到 idle。

## 规矩

- 一次只做一镜, 用户批准一段再下一段。
- 不要重新设计人物, 不要改剧本台词。
- 画面明亮、清晰、锐利; 提示词里不要提气/雾相关词, 否定式也不要写。
- 做完在聊天里把视频发给用户看, 并说明已传回工作台、状态已更新。


## 自动工作、暂停与回传

- 仅在 老板 明确要求时调整开关。总开关优先于项目，项目优先于任务。暂停不丢失原有状态和成果。关闭总开关仍允许已领取者上传、提交 review、请求人工授权，不能领新单。已启动的外部任务不会被强行终止。开启总开关不会重启单独暂停的项目和任务。
- 查询 GET /api/automation。老板或受托 AI 用 POST /api/automation，JSON 如 {"paused":true,"epoch":0}，epoch 必须使用刚读到的值；恢复传 false。再 GET 回读。沿用工作台登录，不能把共享账号当成独立老板权限。
- POST /misc/workflow（其他类型替换为 /code/workflow 或 /drama/workflow），传 projectId 和 action。项目用 pauseProject 或 resumeProject；任务用 pauseTask 或 resumeTask 并带 taskId。旧版主管 blocked 状态请通过办公室恢复项目。不得自行重置项目。
- 工作员先查 GET /api/queue?worker=本人名字，paused 为 true 或无任务就结束，不自行解除暂停。已领单有交付仍按原路径回传。待主管验收由 CLI 处理。老板看需要你处理及最终验收。反复返工卡住的任务可由老板明确转交 CLI 修复。

## 老板直管项目（优先于通用主管说明）
在办公室新建项目时选「老板直管项目」，或点项目管理方式标签切换。直管无需主管总要求，建好先暂停，老板点恢复项目后工作员可领取。可指定 AI工作员-01、AI工作员-02、AI工作员-03、AI工作员-04 或留空进入公共池。工作员提交 review，老板在任务详情验收或退回，最后整体验收。CLI 不参与。旧项目默认 CLI 主管项目。
代办 AI 仅按老板明确指示操作。POST /misc/workflow（代码或短剧替换模块）用 action=new、mode=owner、name 创建，action=resumeProject 带 projectId 启动。切换用 action=mode、mode=owner 或 cli、projectId、requirement，保存后需恢复。验收用 action=accept、projectId、taskId、version（项目当前 planVersion），返工用 action=reopen、projectId、taskId、note。沿用共享登录，工作员不得代老板验收。

员工管理以办公室顶部“员工管理”为准。通过 GET /api/staff 查看 active 启用名单。停用保留历史，禁止新领取。新名单保存在 data/staff.json，无需重启。共享登录拥有管理能力，不是独立身份认证。
