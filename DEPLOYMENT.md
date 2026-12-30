# 部署说明

## 运行环境

本项目使用 Node.js 原生模块，无需安装项目依赖；建议使用 Node.js 18 或更新版本。正式运行时应使用专用系统账户和独立工作目录，并由你自行选择进程管理器、反向代理与访问策略。

## 首次启动

1. 将仓库文件放入你选择的部署目录，确认 Node.js 可用。
2. 复制 `config.example.json` 为 `config.json`。为远程访问设置独立的登录用户名和强密码；`sessionSecret` 与 `token` 留空时服务会在首次启动时生成。`config.json` 仅用于本机部署，不应提交到版本库。
3. 核心接力使用工作台账号登录，不要求模型服务商 API Key。只有启用可选 API 模块时，才需要在本地配置对应服务商地址和凭据；CLI/MCP 也需由部署者在自己的执行环境中安装、授权和配置。
4. 本机试运行：`node server.mjs`，默认监听 `127.0.0.1:4318`。如需远程访问，建议置于 HTTPS 反向代理之后；不要在未启用账号密码和 TLS 的情况下直接暴露服务。

## 定时执行器

`systemd/` 中的四个 unit 是通用示例：engine timer 每分钟触发一次任务领取/执行，patrol timer 每 30 分钟触发一次主管巡检。按你的系统修改 unit 里的 `/opt/ai-worker-workbench`、`workbench` 用户名和 Node.js 可执行文件路径；这些只是示例值，不是仓库内置部署地址。

将 unit 安装到 systemd 目录后，按需启用两个 timer。服务账户必须能读写本项目的 `data/` 目录及私有 `config.json`。若启用 CLI 执行器，设置 `CODEX_USER` 指向专用执行账户，并只授权所需的受限命令；不要授予宽泛的免密 sudo 权限。可将 `CODEX_USER`、`CODEX_WORKDIR`、`PORT`、`PATROL_MODEL` 等环境变量放在权限受限且位于仓库之外的环境文件中。

这些 unit 仅负责 engine 与 patrol 定时任务；Web 服务可由你选择的进程管理器启动，例如 `./start.sh`。首次上线前请在受控环境中检查登录、TLS、文件权限、定时器和 CLI 沙箱设置。

## 运行数据与密钥

运行状态、上传文件和对话记录写入 `data/`；本地登录信息、会话密钥和可选 API 凭据写入 `config.json`。两者均应留在本机并做好备份与访问控制，不要上传到公开仓库。
