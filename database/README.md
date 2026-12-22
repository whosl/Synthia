# Synthia 数据库备份

本目录保存可恢复的 PostgreSQL custom dump。备份文件使用 GPG 对称加密，仓库不保存明文数据库、解密口令、连接串或运行时令牌。

整机迁移使用 [工作机迁移 Release](https://github.com/whosl/Synthia/releases/tag/workstation-migration-20261222)，包含更新的数据库快照和工作区、会话、历史证据。操作步骤见 [工作机部署说明](../deploy/workstation-mcp.md)。

## 恢复

在目标工作机准备 PostgreSQL 数据库，并将备份口令写入权限为 `0600` 的本地文件。随后执行：

```bash
DATABASE_URL='postgresql://synthia_core:<password>@127.0.0.1:5432/synthia' \
SYNTHIA_DB_BACKUP_PASSPHRASE_FILE=/path/to/passphrase \
SYNTHIA_DB_RESTORE_CONFIRM=YES \
  ./database/restore.sh
```

恢复脚本使用 `pg_restore --clean --if-exists --no-owner --no-privileges`，因此只应指向专用的目标数据库。数据库迁移仍由 Synthia 的迁移脚本负责，恢复完成后启动 Core 前应核对 `schema_migrations`。

## 快照说明

文件名中的日期是生成日期。快照来自工作机上的 `synthia_real_ui` 数据库，包含项目、任务、会话事件、自进化技能和审计记录。GitHub 仓库为公开仓库，任何部署机都必须通过受控方式单独取得解密口令。
