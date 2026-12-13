# Minimap 个人单机部署

适用于一个用户、一台 Windows 电脑和本机 Codex/MCP。

## 常用命令

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\tools\minimap.ps1 start
powershell -NoProfile -ExecutionPolicy Bypass -File .\tools\minimap.ps1 status
powershell -NoProfile -ExecutionPolicy Bypass -File .\tools\minimap.ps1 stop
powershell -NoProfile -ExecutionPolicy Bypass -File .\tools\minimap.ps1 backup
powershell -NoProfile -ExecutionPolicy Bypass -File .\tools\minimap.ps1 restore-drill
```

## 开机启动

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\tools\minimap.ps1 install-autostart
```

计划任务 `Minimap-Server` 在当前用户登录后启动服务。卸载：

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\tools\minimap.ps1 uninstall-autostart
```

## 每日备份

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\tools\minimap.ps1 install-backup
```

计划任务 `Minimap-Backup` 每日 03:00 创建并验证备份，文件保存在 `backups/scheduled/`，默认保留 30 天。

## 恢复演练

`restore-drill` 会从正在运行的数据库一致快照复制到系统临时目录，执行完整性和行数校验后删除临时文件，不替换真实数据库。

建议每月执行一次，并定期把 `backups/scheduled/` 复制到另一块磁盘或加密云存储。

## 单机边界

- 只监听 `127.0.0.1`，不暴露到局域网或公网。
- 本机其他进程理论上可以伪造本地身份头，因此不要运行不可信本机程序。
- 自动启动和备份任务只对当前 Windows 用户有效。

## 数据维护

Web 顶部“管理”页面可以：

- 归档不再使用的项目，任务数据会完整保留并离开默认列表。
- 恢复归档项目。
- 查看并恢复单独归档的任务。
- 归档操作不会修改数据库文件，也不会执行永久删除。
