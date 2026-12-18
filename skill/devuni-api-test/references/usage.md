# 命令行运行说明

需要 Windows、Node.js 22+、本机 VS Code 已打开目标 `.code-workspace`、DevUni 插件和有依赖的 plc-agent checkout。在线测试前由用户准备连接、编译、下载和运行；脚本不会代做。

复制 `profile.example.json` 到自己的配置位置，核对工程路径、设备、任务、程序和完整变量路径。示例来自 a40，不能把这些参数直接套到其他工程。每份配置对应一个任务/程序；多个程序分别运行。普通 VAR 的输入/输出/内部角色无法从目录可靠推断，只有经声明/用户核对后才补 `variableRoles`，否则保留 unknown。

```powershell
$tester = "$env:USERPROFILE\.codex\skills\devuni-api-test\scripts\devuni-api-test.mjs"
# 默认只读：工程状态、命令目录、变量目录、计划预检
node $tester --profile <配置.json> --phase inspect
# 在线监控及两种 Trace 结束方式，不写变量
node $tester --profile <配置.json> --phase suite --allow-monitoring
# 另测指定数值单次写入、读回与恢复
node $tester --profile <配置.json> --phase suite --allow-monitoring --allow-write --bench-outputs-disconnected
# 用户已明确授权任务级解除且确认无其他强制时，才额外测 force
node $tester --profile <配置.json> --phase suite --allow-monitoring --allow-write --bench-outputs-disconnected --allow-force --allow-task-release --confirm-no-other-forces
```

写值/force 限定配置里的同一个数值设定点。先核对 `expectedOriginal`，不符则停机。完整流程另行写回实际读取的原值，并再次读回验证；解除强制本身不意味着恢复原值。写入/强制结果不明时，底层命令可能继续执行，脚本不会重发或立即再写恢复值；会留下原值、任务和未确认状态供人工检查。已确认写入的正常收尾仅在身份仍一致时定向清理/恢复，清理不明留在报告中。

测试输出到唯一临时目录，可用 `--out <尚不存在的目录>` 改位置，禁止放进被测工程或 plc-agent 源码目录。输出含 `report.md`（结论）、`report.json`（结构化结果）、`receipts.jsonl`（原始桥接回执）、配置副本和构建用适配器。报告不得把 missing/unknown/skipped 当作通过。

脚本在本机找到 VS Code 的 Node 扩展宿主，核对完整工作区后通过 Node inspector 发命令。它不是 DevUni 官方 CLI，而是本机测试通道，不修改插件源码。必要时先用 `code --status` 找到目标窗口 `extension-host` PID，再加 `--pid <PID>`；不要用 window PID。已有调试器时默认拒绝复用，可明确加 `--reuse-existing-inspector`；脚本只关闭自己开启的调试端口。

原目录路径若被明确拒绝，可从实际运行树取同一完整路径作一次诊断对照，报告仍算原路径缺陷。超时或结果不明不进入对照重试。工程/设备/指纹变化即停止，不跨设备清理。

测试计划只预检。完整计划执行需展示计划及状态、遵循已有授权并使用项目正式执行器。不要为接口验收改写原计划、删断言或绕过部署证据。

离线自检：`node <skill目录>/scripts/self-test.mjs`。不会连接真实 PLC。插件升级后请重新实测，旧报告不是新版通过证明。
