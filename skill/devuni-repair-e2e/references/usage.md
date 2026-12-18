# 命令行运行说明

需要 Windows、Node.js 22+、本机 VS Code 已打开目标 `.code-workspace`、已安装 DevUni 插件（`ytak.devuni-ide-vscode`），以及带有已安装依赖（`esbuild`）的 `plc-agent` 仓库。

复制 `profile.example.json` 到临时目录或外部位置，按目标工程替换 `repo`、`workspace`、`projectRoot`、`sourceFile`、`targetIp`、`taskName`、`programName`、`userRequirement` 以及两个剧本的 `bugPatch` / `plan` / `mockClassification`。示例来自 `D:\a8` 水箱液位工程，不要直接套用到其他工程。

## 常用命令

```powershell
$runner = "$env:USERPROFILE\.codex\skills\devuni-repair-e2e\scripts\devuni-repair-e2e.mjs"

# 只读预检：工程状态、任务绑定、变量目录、计划预检
node $runner --profile <配置.json> --phase inspect

# 完整双剧本真机闭环（ST 埋错打回修通 + 计划冲突拦截 + 自动还原重部署）
node $runner --profile <配置.json> --phase e2e --scenario all --allow-deploy --bench-outputs-disconnected --allow-source-mutation

# 只跑剧本 1（ST 逻辑缺陷打回修复正闭环）
node $runner --profile <配置.json> --phase e2e --scenario repair --allow-deploy --bench-outputs-disconnected --allow-source-mutation

# 只跑剧本 2（计划冲突拦截红线，不改动 ST 源码）
node $runner --profile <配置.json> --phase e2e --scenario conflict --allow-deploy --bench-outputs-disconnected

# 多个 VS Code 窗口打开同一工作区或需指定扩展宿主 PID 时
node $runner --profile <配置.json> --phase e2e --pid <EXT_HOST_PID> --allow-deploy --bench-outputs-disconnected --allow-source-mutation
```

## 参数与行为说明

- `--scenario all|repair|conflict`：控制执行范围，默认 `all`（按配置中 `enabled !== false` 的剧本执行）。
- `--out <DIR>`：指定输出目录（必须尚不存在，且禁止位于 `repo` 或被测工程目录内）；默认自动创建于系统临时目录。
- `--reuse-existing-inspector`：目标扩展宿主已开本机调试端口时显式允许复用；脚本绝不关闭原本已存在的调试端口，只关闭自己开启的端口。
- `bugPatch` 匹配会自动兼容 `\r\n` 与 `\n` 换行符；且必须仅修改 `PROGRAM` 的逻辑体，不得改动冻结的 `VAR ... END_VAR` 头部。
- `conflictScenario.mockClassification.requirementQuote` 必须与 `userRequirement` 中的原话逐字一致，否则真实 `StPlanConsistencyReview` 宿主验真会将其降级为 `inconclusive`（这本身也能用来验证宿主防编造引用护栏）。
- 离线自测：`node <skill目录>/scripts/self-test.mjs`（不连接 VS Code 或真实 PLC）。
