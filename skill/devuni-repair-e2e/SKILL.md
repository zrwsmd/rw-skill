---
name: devuni-repair-e2e
description: 通过 Windows 命令行连接已打开的 DevUni 工程与真机 PLC，全自动实测“编译 -> 停机卸载 -> 临时部署 -> 运行 -> 真机执行测试计划 -> 失败打回修 ST -> 重编重部署复测通过 + 指纹回读”以及“计划冲突（plan_conflict）拦截不改 ST”两条端到端闭环，保存结构化报告并自动还原现场。不修改插件或 plc-agent 生产源码，不依赖 UI 点击或外部大模型。
---

# DevUni 真机闭环 E2E 实测

使用 `scripts/devuni-repair-e2e.mjs`。它复用与 `devuni-api-test` 相同的本机通道：枚举目标 VS Code 扩展宿主进程、通过本机 loopback Node inspector（CDP）注入运行、使用 `plc-agent` 仓库里的 `esbuild` 现场打包真实适配器（`devuniHost` / `devuniDeploy` / `devuniTestPlan` / `runtimeTestRepair` / `stPlanConsistencyReview`）到系统临时目录，测完自动关闭本次开启的调试端口并还原 ST 文件与设备运行态。

## 核心验证剧本

1. `--phase inspect`（默认只读）：
   - 核对工作区路径、POU/任务绑定、编译产物、真机连接与运行状态、变量目录，以及配置中提供的测试计划预检结果（`readDevuniTestPlan`）。不修改任何源码，不下发设备写/部署命令。
2. `--phase e2e`（真机闭环实测，支持 `--scenario all|repair|conflict`）：
   - **剧本 1（repair：ST 逻辑缺陷打回修复正闭环）**：在保留冻结 `VAR` 声明头的前提下，对 ST 逻辑体应用配置中的 `bugPatch` -> 真实调用 `compileProject()` -> 通过 `RuntimeTestRepairState.prepare / cycle` 在真机上执行冻结计划 -> 验收第 1 轮返回 `state=repairable`、`nextAction=repair_st` 且清理已确认 -> 恢复正确 ST 逻辑体 -> 真实重编译、停机卸载、临时部署、运行 -> 验收第 2 轮返回 `state=passed` 且只读回读 `projectFingerprint === deploymentFingerprint`。
   - **剧本 2（conflict：测试计划冲突拦截红线）**：使用正确 ST 搭配配置中故意不可达/与需求矛盾的测试计划 -> 真机真实跑出失败与窗口观测统计（如 `wait_timeout` + `observation.windows`）-> 经真实 `StPlanConsistencyReview.reviewFailure()` 宿主验真（逐字需求引用 + 观测窗口）判 `plan_conflict` -> 验收闭环置为 `state=blocked`、`nextAction=report` 且 ST 源码一字未动。
   - **自动收尾恢复**：无论成败，`finally` 块自动删除临时计划文件、还原原始 ST 源码；若配置 `redeployOnRestore: true`，自动重新编译并临时部署运行原版 ST，使真机恢复到正常在线运行态。

## 授权和安全边界

- `--phase e2e` 涉及停机、卸载旧程序、临时重装运行、变量监控与写值，必须显式传入 `--allow-deploy --bench-outputs-disconnected`。
- 启用 `repair` 剧本会临时改写并还原目标 ST 文件，必须额外显式传入 `--allow-source-mutation`。
- 仅用于**台架无真实执行机构或输出已安全断开**的测试 PLC；当前会话已获得用户明确授权时直接执行，不重复索取确认。
- 默认配置必须显式提供 `repo`、`workspace`、`projectRoot`、`sourceFile`、`targetIp`、`taskName`、`programName`；参考 `references/profile.example.json` 和 `references/usage.md`。
- 临时打包文件、配置副本、`report.json` 和 `report.md` 默认写入系统临时目录唯一子目录，禁止输出到 `plc-agent` 或被测工程目录内。
- 本 Skill 驱动的是 `plc-agent` 真实状态机与真机接口（确定性执行、不调用外部聊天模型），若需连同真实大模型自主改代码一起端到端测试，请在 VS Code 中直接触发或另行接入模型配置。

## 命令

```powershell
$runner = "$env:USERPROFILE\.codex\skills\devuni-repair-e2e\scripts\devuni-repair-e2e.mjs"
# 1. 只读预检
node $runner --profile <配置.json> --phase inspect
# 2. 完整真机闭环（剧本 1 + 剧本 2）
node $runner --profile <配置.json> --phase e2e --scenario all --allow-deploy --bench-outputs-disconnected --allow-source-mutation
# 3. 仅跑计划冲突拦截（不改 ST）
node $runner --profile <配置.json> --phase e2e --scenario conflict --allow-deploy --bench-outputs-disconnected
```

首次安装或修改脚本后，运行离线自测（不连接 VS Code 或真实 PLC）：

```powershell
node "$env:USERPROFILE\.codex\skills\devuni-repair-e2e\scripts\self-test.mjs"
```
