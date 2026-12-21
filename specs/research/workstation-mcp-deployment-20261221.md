# 工作机直连 Vivado MCP 部署记录

- 部署日期：2026-12-21
- 代码提交：`05870ea`
- GitHub 分支：`webui/v-astrys`
- 工作机代码目录：`/data3/dev/synthia-workstation-mcp`
- Vivado MCP：`192.168.31.66:8450/mcp`，计划任务 `vivado-mcp`
- Synthia Core：`127.0.0.1:6130`
- Synthia Runtime：`127.0.0.1:9791`
- Synthia Web：`127.0.0.1:5173`

## 处置

工作机上部署了 Core 的直接 MCP 适配层和独立 `vivado-mcp` bundle。Core 通过 `SYNTHIA_VIVADO_MCP_URL`、`SYNTHIA_VIVADO_MCP_TOKEN` 和 `SYNTHIA_VIVADO_MCP_CONNECTOR_ID` 连接 66 机，未启用原远程 mTLS Connector 配置。66 机 bundle 通过 SHA-256 与仓库构建产物核对一致。

当前账户没有 `CREATEDB` 权限，因此新实例暂使用工作机已有的 `synthia_real_ui` 数据库，未覆盖或迁移数据库。加密数据库快照仍保存在仓库的 `database/synthia-real-ui-20261221.pgdump.gpg`，管理员授予建库权限后可使用 `database/restore.sh` 恢复到独立数据库。

## 验证

- 66 机 MCP `/health` 返回 HTTP 200。
- 66 机 `vivado_version` 通过真实 Vivado 2021.1 返回。
- 通过 Core 提交 `validate_sources` exploratory 作业，作业 `job-56a1261a-395a-4adb-bb3f-6004b42f491` 返回 `succeeded`。
- Core evidence manifest 返回真实 SHA-256，`stdout.log` 分页读取返回 `totalChars=578` 和 `nextOffset=64`。
- 新实例 Core、Runtime、Web 三个 systemd 用户服务均为 active。

## 运行边界

直接 MCP 部署支持 exploratory 作业。gate_check 和 formal 作业继续 fail-closed，避免在缺少远程 Connector 注册、租约和工具链证明时绕过正式门禁。MCP Bearer token 和数据库恢复口令均保存在工作机权限受限文件中，没有写入 GitHub。
