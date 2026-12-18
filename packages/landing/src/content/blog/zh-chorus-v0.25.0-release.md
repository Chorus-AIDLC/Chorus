---
title: "Chorus v0.25.0: 待处理视图，以及 Antigravity CLI 接入"
description: "Agent 产出的方案和任务越来越多，等人审批、验收的事项也随之堆积。v0.25.0 把这些事项集中到一个页面，同时新增对 Google Antigravity CLI 的支持。"
date: 2026-12-18
lang: zh
postSlug: chorus-v0.25.0-release
---

# Chorus v0.25.0: 待处理视图，以及 Antigravity CLI 接入

[Chorus](https://github.com/Chorus-AIDLC/Chorus) v0.25.0 已发布。本版本有两项主要更新：新增 Pending（待处理）视图，以及接入 Google Antigravity CLI（`agy`）。

---

## Pending 视图

在 Chorus 的流程里，Proposal 需要人审批，Task 完成后需要人验收，Idea 的澄清问题需要人回答。此前这些事项只通过通知送达。通知标记已读后就不再显示，但对应的事项未必已经处理；要确认当前还有哪些事项在等自己，只能回头翻通知历史。

v0.25.0 新增 `/pending` 页面，列出当前用户需要处理的事项，包括六类：

- Proposal 待审批
- Task 待验收
- Idea 澄清问题待回答
- Agent 执行中断
- Agent 唤醒后的执行轮次失败
- Agent 离线，且仍有未完成的指派任务

列表在每次读取时根据 Proposal、Task、澄清轮次和执行记录的当前状态计算，不单独存储。事项一旦处理、撤回或被他人完成，就会从列表中消失；通知已读不影响列表。

处理人按以下规则确定：Proposal、Task 和澄清问题归属于对应 Idea 的创建人或指派人；没有关联 Idea 的 Quick Task 归属于其创建人或指派人；Agent 的执行异常归属于该 Agent 的所有者。每个事项会显示处理后的影响，例如批准后将生成的任务和文档数量、验收后将解锁的下游任务数量。

Proposal 的批准、驳回，以及 Task 的验收、打回可以在列表中直接完成，权限和验收标准的校验与详情页一致。如果事项在用户加载列表之后发生了变更，操作会被拒绝并提示刷新，以确保批准的内容就是用户看到的版本。任务详情页的"标记为已验收"也改为先确认再执行。

通知方面，对应事项已不再待处理的通知会标注"已不再待处理"。另新增每日汇总通知，每个项目每天最多一条，可在通知偏好中关闭。

使用说明见文档 [Pending](https://doc.chorus-ai.dev/zh/guides/pending/) 和 [通知](https://doc.chorus-ai.dev/zh/guides/notifications/)。

---

## Antigravity CLI 接入

Gemini 最新一代模型表现很好，Antigravity CLI 是 Google 用来运行这些模型的 Agent 命令行工具。v0.25.0 为 `agy` 提供了与其他运行时同等的 Chorus 支持。至此，Chorus 支持的 Agent 运行时共八种：Claude Code、Codex/TRAE、OpenClaw、Kiro、Pi、dsh、Hermes 和 Antigravity CLI。

### 安装

```bash
export CHORUS_URL="http://localhost:8637"
export CHORUS_API_KEY="cho_your_api_key"
chorus agents add --agents agy
```

该命令会检查 `agy` 是否已安装，从 Chorus 实例下载插件文件，通过 `agy plugin install` 安装插件，并把 Chorus 注册为 `agy` 的全局 MCP 服务器。任一文件下载失败时，安装会在写入任何内容之前中止；重装失败时会恢复原有版本。插件已安装但被禁用时，命令会重新启用它。后续升级通过 `upgrade-plugins` 完成。

`agy` 自身的模型配置（`~/.gemini/config/config.json`）由用户维护，Chorus 不会修改。

### 插件内容

插件采用 `agy` 原生的插件格式，内容与其他运行时保持一致：

- Chorus 工作流技能（idea、proposal、develop、review、yolo 等）
- 三个只读的评审子 Agent：proposal、task 和 code reviewer
- 生命周期 hook：会话开始时签到并注入上下文，区分主会话和子 Agent；调用 Chorus 工作流工具后发送评审提醒；子 Agent 启动和结束时开关对应的 Chorus 会话；会话停止时发送心跳并签出

### Daemon 唤醒

Daemon 可以在后台唤醒 `agy` 执行 Chorus 任务：

```bash
chorus daemon --agent agy
```

每次唤醒以 stream-json 模式运行一轮，提示词通过标准输入传入，不经过命令行参数。每个 Idea 对应一个 `agy` 会话，下次唤醒时用 `--conversation` 继续同一会话，不会误接到同一目录下其他最近的会话。执行错误和 token 用量都会上报到 Chorus，界面上该连接显示为 "Antigravity CLI"。Daemon 的运行和管理见 [Daemon 运维](https://doc.chorus-ai.dev/zh/guides/daemon-operations/)。

权限有两种模式。默认的 yolo 模式不做限制。`chorus` 模式下，插件只自动放行 Chorus MCP 调用、文件读取，以及子 Agent 向自己主会话发送的消息，其余操作一律拒绝。

### 终端会话同步

在终端中通过 `chorus agents run agy` 启动的会话会同步到 Chorus，退出时上传会话记录，之后 Daemon 可以接着这个会话继续工作。

`agy` 的会话记录里没有工作目录信息，同一台机器上同时运行的另一个 `agy` 会话无法与当前会话区分。为避免上传错会话，`chorus agents run` 每次启动时创建一个仅当前用户可读写的启动文件，插件在会话开始时把主会话 ID 写入该文件。只有记录在这个文件中的会话才会被上传。如果插件未安装或已禁用，不会上传任何内容。

### 已知限制

- `agy` 的 MCP 配置不支持环境变量，Chorus 的 API Key 以明文写入 `~/.gemini/config/mcp_config.json`，安装程序会把文件权限设为 600。执行 `agy mcp add` 的短暂时间内，Key 在进程列表中对本机其他用户可见。
- MCP 注册是全局的，一个系统用户下只能配置一个 Chorus Agent 身份。
- `agy` 没有会话结束事件，会话在 Stop 时关闭，否则由服务端按不活跃超时处理。
- 评审提醒会延后一次模型调用才送达。
- 已验证版本为 agy 1.5.25（Linux x64），其他版本尚未验证。

安装、配置和排障的完整说明见文档 [Antigravity CLI](https://doc.chorus-ai.dev/zh/reference/agents/agy/)。

---

## 其他更新

- CLI 在每次唤醒 Claude Code 或 Codex 时记录套餐额度快照并上报，服务端暂未存储。手动启动的 Claude 会话也会上传 token 用量。
- 修复 Daemon 后台启动时日志文件描述符未关闭、启动失败导致进程崩溃的问题。
- 默认账号的密码比较改为常数时间比较。
- `vite` 升级至 `^8.3.8`，修复安全公告 GHSA-p4f5-76q4-ffq7。
- 全部八个插件、standalone 技能和四个 npm 包的版本统一为 `0.25.0`。standalone 技能此后跟随应用版本号，不再单独编号。

**文档**: [doc.chorus-ai.dev](https://doc.chorus-ai.dev/zh/)

**GitHub**: [Chorus-AIDLC/Chorus](https://github.com/Chorus-AIDLC/Chorus)
