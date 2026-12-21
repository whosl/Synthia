# 工作机部署说明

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
