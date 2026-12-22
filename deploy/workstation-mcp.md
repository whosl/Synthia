# 工作机部署说明

## 从现有 Synthia 迁移到新电脑

完整迁移使用 [2026-12-22 工作机迁移 Release](https://github.com/whosl/Synthia/releases/tag/workstation-migration-20261222) 中的加密迁移包分卷。源码在 `webui/v-astrys` 分支。Release 包含当日数据库快照、项目独立 Git 工作区、任务工作区、Runtime 会话状态、经过冻结哈希核验的历史证据和可供人工审计的原始 Worker 存档。数据库目录中的 2026-12-21 快照适用于单独恢复数据库的情况。

目标电脑可以使用 Windows 或 Linux。先安装 Git、Bun、PostgreSQL 16 或兼容的新版本（包括 `psql` 和 `pg_restore` 命令）、GPG、支持 gzip 的 tar，以及可用的 Vivado。将相关命令添加到 PATH，创建一个专用的空 PostgreSQL 数据库，并保证数据库账号能够创建 schema、表和所需扩展。

```bash
git clone -b webui/v-astrys https://github.com/whosl/Synthia.git
cd Synthia
```

通过单独渠道从源服务器取得备份口令文件。复制 `deploy/workstation.env.example` 为 `.env.workstation`，填写目标数据库连接串、备份口令文件位置、Vivado 安装路径、大模型地址及 API Key。Windows 路径可以使用正斜杠（如 `D:/Xilinx/Vivado/2021.1/bin/vivado.bat`）。如果本地没有完整加密包，`setup` 会从 Release 自动下载并校验各分卷，拼接为完整的 `synthia-workstation-20261222.tar.gz.gpg`。也可将 `migration-parts.json` 及所有 `*.part-*` 下载到仓库根目录，或单独先执行 `download`。已验证的分卷在续跑时可以复用。

```bash
bun --env-file=.env.workstation deploy/workstation.ts setup
bun --env-file=.env.workstation deploy/workstation.ts start
```

`setup` 安装依赖、构建 Web、解密并恢复数据、执行数据库迁移并生成新的本地访问令牌。恢复过程要求目标数据库和目标数据目录均为空，避免覆盖已有实例。默认数据根目录为用户家目录下的 `.synthia-workstation`，可用 `SYNTHIA_WORKSTATION_DATA_DIR` 指定。建议预留至少 10 GB 可用磁盘空间用于分卷拼接、解密、解包和 PostgreSQL。安装或配置阶段可分别执行 `install`、`restore`、`configure`，便于排查和续接。

`start` 在前台启动本地 MCP、Core、Runtime、Web，以及配置开启时的自进化后台服务。访问 `http://127.0.0.1:5173/`，从数据根目录的 `tokens.env` 读取 `ADMIN_TOKEN` 登录。按 Ctrl+C 停止这一组进程。已有兼容 Vivado MCP 时，设置 `SYNTHIA_VIVADO_MCP_URL` 和 `SYNTHIA_VIVADO_MCP_TOKEN` 即可复用。

历史证据从 `SYNTHIA_HISTORICAL_EVIDENCE_DIR` 读取。Core 根据目标项目的终态作业及冻结证据清单校验文件长度和 SHA-256。`unavailable-evidence.json` 记录源端未找到内容或哈希不匹配的清单项，原始存档位于 `raw-worker-archives`。快照属于在线备份，保留了源数据库中未终结作业的记录，需要在新环境核对这些作业的状态。迁移包内的 `migration.json` 记录具体统计值。

## 自行配置服务

工作机部署使用 Synthia Core 的直接 Vivado MCP 适配层。Core 仍负责项目归属、任务记录、运行状态、证据清单和审计，Vivado MCP 只负责在工作机上执行受 Core 生成的 TCL。运行环境不再配置 `SYNTHIA_CONNECTOR_CONFIG`，也不启动远程 Worker 桥。

## Vivado MCP

在装有 Vivado 的工作机上运行仓库内的 `vivado-mcp`：

```bash
cd vivado-mcp
bun install --frozen-lockfile
VIVADO_MCP_TOKEN='<workstation-secret>' \
VIVADO_BINARY='/path/to/Vivado/bin/vivado' \
VIVADO_MCP_HOST='0.0.0.0' \
  bun run start
```

Windows 机器使用 `start-vivado-mcp.cmd`，并通过系统环境变量注入 `VIVADO_MCP_TOKEN` 和 `VIVADO_BINARY`。`run_tcl` 具备任意 TCL 能力，令牌必须使用工作机的受控密钥存储，不能写入仓库或日志。跨主机访问时应使用受控局域网或 TLS 反向代理。

## Synthia Core

Core 服务设置以下变量后会优先使用直接 MCP：

```text
SYNTHIA_VIVADO_MCP_URL=http://<vivado-host>:8450/mcp
SYNTHIA_VIVADO_MCP_TOKEN=<same-secret-as-vivado-mcp>
SYNTHIA_VIVADO_MCP_CONNECTOR_ID=vivado-mcp-workstation
SYNTHIA_VIVADO_MCP_PROJECT_SCOPE=<project-id-1>,<project-id-2>
```

不设置 `SYNTHIA_VIVADO_MCP_PROJECT_SCOPE` 时，适配层接受所有经过 Core 鉴权的项目。直接 MCP 部署支持 exploratory 作业。gate_check 和 formal 作业继续 fail-closed，避免在缺少远程 Connector 的注册、租约和工具链证明时绕过正式门禁。

## 数据库

先按 [`database/README.md`](../database/README.md) 恢复加密快照，再执行仓库迁移。数据库连接串、MCP 令牌、模型密钥和恢复口令均通过工作机的服务环境或密钥存储注入，不进入 GitHub。

## 验证

启动后检查 `GET /api/v1/projects`，再用 Core 的任务 API 发起一个 exploratory `validate_sources`。证据应显示 `mcp://<job>/<workspace-file>` URI，并可通过 Core 的 evidence content 分页接口读取。
