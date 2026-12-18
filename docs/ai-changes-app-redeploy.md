## 2026-12-18 · makecli 0.7.16

- skills/makecli/SKILL.md 和 references 下的交付指南、命令参考增加 app redeploy。
- 明确使用目标环境最近一次构建的代码，Prod 需用户授权，超时通过 --status 查询并核对任务编号。
- scripts/test-makecli-app-code-delivery.mjs 覆盖参数、只读查询、环境及凭证保留，更新 CHANGELOG.md。
