'use strict';
const fs = require('node:fs');
const path = require('node:path');
const equalPath = (a, b) => typeof a === 'string' && typeof b === 'string' && a.replaceAll('\\', '/').toLowerCase() === b.replaceAll('\\', '/').toLowerCase();
const flatten = nodes => nodes.flatMap(n => n.child?.length ? flatten(n.child) : [n]);
const upper = value => String(value ?? '').toUpperCase();
const near = (a, b, tolerance = 1e-6) => typeof a === 'number' && Number.isFinite(a) && typeof b === 'number' && Number.isFinite(b) && Math.abs(a - b) <= tolerance;

/** Injectable only for offline tests. Live mode loads the real project adapters. */
exports.runSuite = async function runSuite(cfg, opt, injected) {
  const lib = injected?.lib ?? require(opt.bundlePath);
  const vscode = injected?.vscode ?? require('node:module').createRequire(path.join(opt.devuniPath, 'out', 'extension.js'))('vscode');
  const port = injected?.port ?? lib.createDevuniCommandPort();
  const wait = injected?.wait ?? (ms => new Promise(resolve => setTimeout(resolve, ms)));
  const flags = new Set(opt.flags);
  const report = { startedAt: new Date().toISOString(), workspace: cfg.workspace, targetIp: cfg.targetIp, taskName: cfg.taskName, programName: cfg.programName, phase: opt.phase, actions: [], issues: [], cleanup: [], skipped: [], finalState: null };
  const journal = [];
  const save = () => {
    if (injected?.save) return injected.save(report, journal);
    fs.writeFileSync(path.join(opt.outDir, 'report.json'), JSON.stringify(report, null, 2));
    fs.writeFileSync(path.join(opt.outDir, 'receipts.jsonl'), journal.map(x => JSON.stringify(x)).join('\n') + (journal.length ? '\n' : ''));
  };
  const issue = (severity, code, message, details = {}) => { report.issues.push({ severity, code, message, details }); save(); };
  const liveIds = new Map();
  let baseline, halted = false;
  function verifyIdentity(snapshot, cleanup = false) {
    const r = snapshot.runtime;
    if (!equalPath(port.workspaceFile, cfg.workspace) || !equalPath(snapshot.workspaceFile, cfg.workspace)) throw new Error('工程工作区已改变，停止操作。');
    if (r.workspaceFile && !equalPath(r.workspaceFile, cfg.workspace)) throw new Error('运行状态不属于本工程。');
    if (!r.connectedKnown || !r.connected || r.targetIp !== cfg.targetIp) throw new Error('设备连接或目标 IP 已改变/无法确认，停止操作。');
    if (!cleanup && (r.runStatus !== 'running' || snapshot.needsReload || snapshot.degradedReason)) throw new Error('当前程序未运行或工程状态不完整。');
    if (baseline && snapshot.projectFingerprint !== baseline.projectFingerprint) throw new Error('工程源码或配置版本已改变，停止操作。');
    if (baseline?.runtime.deploymentFingerprint && r.deploymentFingerprint !== baseline.runtime.deploymentFingerprint) throw new Error('已部署版本发生改变。');
  }
  async function checkBinding(cleanup = false) {
    const snapshot = await port.inspectProject();
    snapshot.runtime = await port.readRuntime();
    verifyIdentity(snapshot, cleanup);
  }
  async function call(kind, request, cleanup = false, allowUnknownForRecovery = false) {
    if (halted && !cleanup) throw new Error('前一操作结果不明，后续测试已停止。');
    await checkBinding(cleanup);
    const wrapped = {
      get workspaceFile() { return port.workspaceFile; },
      async invoke(command, ...args) {
        const raw = await port.invoke(command, ...args);
        journal.push({ at: new Date().toISOString(), kind, command, args, raw, returnedUndefined: raw === undefined }); save();
        return raw;
      },
    };
    const receipt = await lib.callDevuniVariableCommand(wrapped, request);
    report.actions.push({ at: new Date().toISOString(), kind, request, receipt });
    if (request.action === 'subscribe' && receipt.state === 'subscribed') liveIds.set(`monitor:${receipt.data.dispatchId}`, { type: 'monitor', id: receipt.data.dispatchId });
    if (request.action === 'traceStart' && receipt.state === 'subscribed') liveIds.set(`trace:${receipt.data.dispatchId}`, { type: 'trace', id: receipt.data.dispatchId });
    save();
    if (receipt.state === 'unknown') {
      halted = true;
      issue('blocker', 'unknown_result', '接口结果无法确认，停止后续测试，不自动重发。', { kind, receipt });
      if (!allowUnknownForRecovery) throw new Error(`接口结果不明：${kind}`);
    }
    await checkBinding(cleanup);
    return receipt;
  }
  async function stop(type, id) {
    // Delete before attempting: a failed/unknown cleanup must never be replayed automatically.
    liveIds.delete(`${type}:${id}`);
    let receipt;
    try { receipt = await call(`${type}_stop`, { action: type === 'monitor' ? 'cancel' : 'traceStop', dispatchId: id }, true); }
    catch (e) { receipt = { state: 'unknown', message: String(e.message ?? e) }; }
    const confirmed = receipt.state === 'stopped';
    report.cleanup.push({ kind: type, dispatchId: id, confirmed, receipt }); save();
    if (!confirmed) { halted = true; issue('blocker', 'cleanup_unconfirmed', '清理未确认，请核查此 ID；脚本不会再次发送停止。', { type, id, receipt }); }
    return receipt;
  }
  try {
    save();
    if (!['inspect', 'suite'].includes(opt.phase)) throw new Error('Unknown phase');
    if (opt.phase === 'suite' && (!flags.has('--allow-monitoring') || cfg.allowMonitorReplacement !== true)) throw new Error('在线测试需要显式授权监控及替换已有桥接监控。');
    if (flags.has('--allow-write') && !flags.has('--bench-outputs-disconnected')) throw new Error('写入测试需要确认台架输出断开。');
    if (flags.has('--allow-force')) for (const f of ['--allow-write', '--allow-task-release', '--confirm-no-other-forces', '--bench-outputs-disconnected']) if (!flags.has(f)) throw new Error(`强制测试缺少 ${f}`);
    const ext = vscode.extensions.getExtension('ytak.devuni-ide-vscode');
    if (!ext) throw new Error('DevUni 插件未安装');
    await ext.activate();
    const commands = await vscode.commands.getCommands(true);
    report.plugin = { version: ext.packageJSON?.version, active: ext.isActive, availableCommands: Object.fromEntries(opt.requiredCommands.map(n => [n, commands.includes(n)])) };
    baseline = await port.inspectProject(); report.initialState = structuredClone(baseline);
    if (!equalPath(baseline.workspaceFile, cfg.workspace)) throw new Error('当前工作区与配置不匹配。');
    const catalogReceipt = await lib.callDevuniVariableCommand(port, { action: 'catalog' });
    report.actions.push({ kind: 'catalog', receipt: catalogReceipt });
    journal.push({ kind: 'catalog', ...catalogReceipt }); save();
    if (catalogReceipt.state !== 'catalog') throw new Error(`变量目录不可用：${catalogReceipt.message}`);
    const catalog = catalogReceipt.data;
    const task = catalog.find(t => t.taskName === cfg.taskName);
    report.catalog = catalog.map(t => ({ taskName: t.taskName, variables: flatten(t.varList).map(n => ({ ...n, role: cfg.variableRoles?.[n.path] ?? 'unknown' })) }));
    if (!task) throw new Error(`目录中没有任务 ${cfg.taskName}`);
    const leaves = flatten(task.varList);
    const runtimeLeavesByTask = new Map();
    if (cfg.diagnoseRuntimePaths === true) {
      try {
        // Read-only diagnostic access to the actual live runtime tree. No patched or guessed paths.
        const tasks = await vscode.commands.executeCommand('devUni.prjView.GetTasks');
        const taskNames = new Set([cfg.taskName, cfg.traceTaskName, cfg.write?.taskName, cfg.force?.taskName].filter(Boolean));
        for (const taskName of taskNames) {
          const node = Array.isArray(tasks) ? tasks.find(t => t?.getName?.() === taskName) : null;
          const chain = node ? await vscode.commands.executeCommand('devUni.prjView.GetUpStreamPrjNodes', node) : [];
          const sub = Array.isArray(chain) ? chain.find(n => typeof n?.getSubVarTreeFromDep === 'function') : null;
          if (sub) runtimeLeavesByTask.set(taskName, flatten(sub.getSubVarTreeFromDep(null, [taskName])));
        }
      } catch (e) { issue('observation', 'runtime_tree_unavailable', '无法取得实际运行树，不猜测替代路径。', { error: String(e.message ?? e) }); }
    }
    report.pathComparison = Object.fromEntries([...new Set([cfg.taskName, cfg.traceTaskName, cfg.write?.taskName, cfg.force?.taskName].filter(Boolean))]
      .map(name => [name, { catalogPaths: flatten(catalog.find(t => t.taskName === name)?.varList ?? []).map(n => n.path), runtimePaths: (runtimeLeavesByTask.get(name) ?? []).map(n => n.path) }]));
    if (cfg.plan) {
      try {
        const loaded = await lib.readDevuniTestPlan(cfg.plan, [path.dirname(cfg.plan)]);
        report.plan = { path: loaded.path, sha256: loaded.planSha256, caseCount: loaded.plan.cases.length, caseTypes: loaded.plan.cases.map(c => c.type), ready: !loaded.problems.length, unsupportedProblems: loaded.unsupportedProblems, repairableProblems: loaded.repairableProblems };
      } catch (e) { issue('observation', 'plan_check_failed', '计划预检未通过；本脚本不会执行或修改计划。', { error: String(e.message ?? e) }); }
    }
    if (opt.phase === 'inspect') {
      report.skipped.push('在线监控/Trace、写值、强制、完整计划执行');
      if (!baseline.runtime.connectedKnown || !baseline.runtime.connected || baseline.runtime.runStatus !== 'running') issue('observation', 'online_not_ready', '当前设备未确认连接并运行，仅完成离线可读项，未做在线接口测试。');
      return report;
    }
    verifyIdentity(baseline);
    if (!baseline.projectFingerprint) throw new Error('无法绑定当前工程指纹。');
    const binding = baseline.tasks.find(t => t.name === cfg.taskName);
    if (!binding?.pouList.some(n => upper(n) === upper(cfg.programName))) throw new Error('指定程序未唯一绑定到目标任务。');
    if (baseline.tasks.filter(t => t.pouList.some(n => upper(n) === upper(cfg.programName))).length !== 1) throw new Error('程序存在跨任务绑定，停止测试。');
    const needed = opt.requiredCommands.filter(n => !/bridge(?:ForceWriteVar|ReleaseForceWriteVar|WriteVar)$/.test(n));
    if (flags.has('--allow-write')) needed.push('devUni.prjView.bridgeWriteVar');
    if (flags.has('--allow-force')) needed.push('devUni.prjView.bridgeForceWriteVar', 'devUni.prjView.bridgeReleaseForceWriteVar');
    if (needed.some(n => !commands.includes(n))) throw new Error(`缺少命令：${needed.filter(n => !commands.includes(n)).join(', ')}`);
    function select(names, taskName = cfg.taskName, programName = cfg.programName) {
      const selectedTask = catalog.find(t => t.taskName === taskName);
      if (!selectedTask) throw new Error(`目录中没有任务 ${taskName}`);
      const selectedLeaves = flatten(selectedTask.varList);
      const selectedBinding = baseline.tasks.find(t => t.name === taskName);
      if (!selectedBinding) throw new Error(`工程状态中没有任务 ${taskName}`);
      return names.map(name => {
        if (typeof name !== 'string' || !upper(name).startsWith(`${upper(programName)}.`)) throw new Error(`请使用 ${programName} 的完整变量路径：${name}`);
        if (!selectedBinding.pouList.some(p => upper(p) === upper(programName))) throw new Error(`${programName} 未绑定到任务 ${taskName}`);
        if (baseline.tasks.filter(t => t.pouList.some(p => upper(p) === upper(programName))).length !== 1) throw new Error(`${programName} 存在跨任务绑定`);
        const found = selectedLeaves.filter(n => upper(n.path) === upper(name));
        if (found.length !== 1) throw new Error(`变量路径不存在或不唯一：${name}`);
        return found[0];
      });
    }
    function actualPath(node, taskName = cfg.taskName) {
      const found = (runtimeLeavesByTask.get(taskName) ?? []).filter(n => upper(n.path) === upper(node.path));
      return found.length === 1 ? found[0].path : node.path;
    }
    function tree(nodes, useRuntime, taskName = cfg.taskName) {
      const wanted = new Set(nodes.map(n => n.path));
      const pick = items => items.flatMap(n => {
        if (n.child?.length) { const child = pick(n.child); return child.length ? [{ ...n, child }] : []; }
        return wanted.has(n.path) ? [{ ...n, path: useRuntime ? actualPath(n, taskName) : n.path, child: [] }] : [];
      });
      const selectedTask = catalog.find(t => t.taskName === taskName);
      return selectedTask ? pick(selectedTask.varList) : [];
    }
    async function subscribe(nodes, label, preferActual = false, taskName = cfg.taskName, cleanup = false) {
      let variables = tree(nodes, preferActual, taskName), receipt = await call(`${label}_start`, { action: 'subscribe', variables }, cleanup);
      if (receipt.state === 'rejected' && cfg.diagnoseRuntimePaths === true && !preferActual && nodes.some(n => actualPath(n, taskName) !== n.path)) {
        variables = tree(nodes, true, taskName);
        receipt = await call(`${label}_runtime_path_diagnostic`, { action: 'subscribe', variables }, cleanup);
        if (receipt.state === 'subscribed') issue('defect', 'catalog_path_monitor', '目录原路径建立监控失败，实际运行树路径成功。', { original: nodes.map(n => n.path), actual: flatten(variables).map(n => n.path) });
      }
      if (receipt.state !== 'subscribed') throw new Error(`未建立监控：${receipt.message}`);
      return { id: receipt.data.dispatchId, paths: flatten(variables).map(n => n.path) };
    }
    async function readValue(node, label, cleanup = false, taskName = cfg.taskName) {
      const mon = await subscribe([node], label, cfg.diagnoseRuntimePaths === true, taskName, cleanup);
      try {
        for (let i = 0; i < 6; i++) {
          await wait(cfg.readIntervalMs);
          const r = await call(`${label}_read`, { action: 'latest', dispatchId: mon.id, paths: mon.paths }, cleanup);
          if (r.state === 'latest') return r.data.list[0].value;
          if (r.state !== 'no_frame') throw new Error(`无法读到变量值：${r.message}`);
        }
        throw new Error('等待首帧到期，不能将无值当作 0。');
      } finally { await stop('monitor', mon.id); }
    }
    const monitored = select(cfg.monitorPaths);
    const mon = await subscribe(monitored, 'monitor_catalog');
    report.monitor = { dispatchId: mon.id, frames: [], frameAdvanced: false };
    try {
      for (let i = 0; i < cfg.frameReads; i++) {
        await wait(cfg.readIntervalMs);
        const r = await call('monitor_read', { action: 'latest', dispatchId: mon.id, paths: mon.paths });
        if (r.state === 'latest') report.monitor.frames.push(r.data);
        else if (r.state !== 'no_frame') throw new Error(`监控读取失败：${r.message}`);
      }
      const f = report.monitor.frames;
      report.monitor.frameAdvanced = f.length > 1 && BigInt(f.at(-1).frame.frameSeq) > BigInt(f[0].frame.frameSeq);
      if (!report.monitor.frameAdvanced) issue('observation', 'frames_not_advanced', '本次读取没有证明帧号前进。');
    } finally { await stop('monitor', mon.id); }
    if (halted) throw new Error('监控清理未确认，停止后续测试。');
    report.monitor.afterStop = await call('monitor_query_after_stop', { action: 'latest', dispatchId: mon.id, paths: mon.paths });
    if (report.monitor.afterStop.state === 'rejected') issue('observation', 'monitor_terminal_query', '停止后的 ID 查询未返回保留终态。若接口承诺停止后可查，则应反馈修复。', { receipt: report.monitor.afterStop });
    const traceNodes = select(cfg.tracePaths);
    let tracePaths = traceNodes.map(n => n.path);
    let t = await call('trace_catalog_start', { action: 'traceStart', taskName: cfg.taskName, paths: tracePaths, durationMs: cfg.traceDurationMs });
    if (t.state === 'rejected' && cfg.diagnoseRuntimePaths === true && traceNodes.some(n => n.path !== actualPath(n))) {
      tracePaths = traceNodes.map(actualPath);
      t = await call('trace_runtime_path_diagnostic', { action: 'traceStart', taskName: cfg.taskName, paths: tracePaths, durationMs: cfg.traceDurationMs });
      if (t.state === 'subscribed') issue('defect', 'catalog_path_trace', '目录原路径启动 Trace 失败，实际运行树路径成功。', { original: traceNodes.map(n => n.path), actual: tracePaths });
    }
    if (t.state !== 'subscribed') throw new Error(`未启动 Trace：${t.message}`);
    const tid = t.data.dispatchId;
    try {
      await wait(cfg.traceDurationMs + 150);
      let read;
      for (let i = 0; i < 8; i++) {
        read = await call('trace_read', { action: 'traceRead', dispatchId: tid });
        if (read.state !== 'trace' || read.data.state !== 'running') break;
        await wait(150);
      }
      if (read.state !== 'trace') throw new Error(`Trace 历史不可读：${read.message}`);
      report.trace = read.data;
      if (read.data.state !== 'running') {
        liveIds.delete(`trace:${tid}`);
        report.cleanup.push({ kind: 'trace', dispatchId: tid, confirmed: true, reason: read.data.state });
      }
      if (!read.data.complete) issue('observation', 'trace_incomplete', 'Trace 返回区间不完整，不能当作完整采样通过。', { state: read.data.state });
    } finally { if (liveIds.has(`trace:${tid}`)) await stop('trace', tid); }
    // A separate short trace verifies manual stop and retained history without re-stopping an expired ID.
    const manual = await call('trace_manual_start', { action: 'traceStart', taskName: cfg.taskName, paths: tracePaths, durationMs: 2000 });
    if (manual.state !== 'subscribed') throw new Error('手动停止对照 Trace 未启动。');
    await wait(250);
    const manualStop = await stop('trace', manual.data.dispatchId);
    if (halted) throw new Error('Trace 停止未确认。');
    const history = await call('trace_read_after_manual_stop', { action: 'traceRead', dispatchId: manual.data.dispatchId });
    report.manualTrace = { dispatchId: manual.data.dispatchId, stop: manualStop, history };
    if (history.state !== 'trace') issue('observation', 'trace_terminal_query', '手动停止后无法读取保留历史。', { history });
    if (flags.has('--allow-write')) {
      const w = cfg.write, node = select([w.path])[0], wire = cfg.diagnoseRuntimePaths === true ? actualPath(node) : node.path;
      const before = await readValue(node, 'write_baseline');
      if (!near(before, w.expectedOriginal, w.tolerance)) throw new Error('写前值与 expectedOriginal 不符，未执行写入。');
      const wr = report.write = { path: wire, before, value: w.value };
      try {
        wr.attempted = true;
        wr.receipt = await call('single_write', { action: 'write', taskName: cfg.taskName, variables: [{ varPath: wire, value: w.value }] }, false, true);
        if (wr.receipt.state === 'unknown') throw new Error('单次写入回执不明，底层可能仍在执行；停止后续命令，请人工核对原值。');
        if (wr.receipt.state !== 'confirmed') throw new Error('单次写入被拒绝。');
        wr.observed = await readValue(node, 'write_readback');
        if (!near(wr.observed, w.value, w.tolerance)) issue('defect', 'write_readback_mismatch', '写入返回成功，读回未确认请求值。', wr);
      } finally {
        if (wr.receipt?.state === 'confirmed') {
          try {
            wr.restore = await call('write_restore', { action: 'write', taskName: cfg.taskName, variables: [{ varPath: wire, value: before }] }, true);
            if (wr.restore.state === 'confirmed') wr.restoredValue = await readValue(node, 'write_restored_readback', true);
          } catch (e) { wr.restoreError = String(e.message ?? e); }
          report.cleanup.push({ kind: 'write_restore', confirmed: wr.restore?.state === 'confirmed' && near(wr.restoredValue, before, w.tolerance), path: wire, before });
          if (!report.cleanup.at(-1).confirmed) { halted = true; issue('blocker', 'restore_unconfirmed', '原值恢复未完整确认，停止后续测试。', wr); }
        } else if (wr.attempted && wr.receipt?.state !== 'rejected') {
          report.cleanup.push({ kind: 'write_restore', path: wire, before, confirmed: false, reason: '写入或归属不明，不能自动恢复；底层命令可能继续执行。' });
        }
      }
      if (halted) throw new Error('单次写入恢复未确认。');
    } else report.skipped.push('write');
    if (flags.has('--allow-force')) {
      const f = cfg.force, node = select([f.path])[0], wire = cfg.diagnoseRuntimePaths === true ? actualPath(node) : node.path;
      if (!report.write || report.write.path !== wire) throw new Error('强制仅支持刚已核对原值并恢复的同一个变量。');
      const before = await readValue(node, 'force_baseline');
      if (!near(before, f.expectedOriginal, f.tolerance)) throw new Error('强制前值与 expectedOriginal 不符。');
      const fr = report.force = { path: wire, before, value: f.value };
      try {
        fr.attempted = true;
        fr.receipt = await call('force_write', { action: 'force', taskName: cfg.taskName, variables: [{ varPath: wire, value: f.value }] }, false, true);
        if (fr.receipt.state === 'unknown') throw new Error('强制回执不明，底层可能仍在执行；停止后续命令，请人工确认强制状态并解除。');
        if (fr.receipt.state !== 'confirmed') throw new Error('强制被拒绝。');
        fr.observed = await readValue(node, 'force_readback');
        if (!near(fr.observed, f.value, f.tolerance)) issue('defect', 'force_readback_mismatch', '强制返回成功，读回未确认请求值。', fr);
      } finally {
        if (fr.receipt?.state === 'confirmed') {
          try {
            fr.release = await call('release_task', { action: 'releaseTask', taskName: cfg.taskName }, true);
            report.cleanup.push({ kind: 'release_task', confirmed: fr.release.state === 'confirmed', receipt: fr.release });
            if (fr.release.state === 'confirmed') {
              fr.valueAfterRelease = await readValue(node, 'after_release', true);
              if (!near(fr.valueAfterRelease, before, f.tolerance)) {
                fr.restore = await call('force_test_restore', { action: 'write', taskName: cfg.taskName, variables: [{ varPath: wire, value: before }] }, true);
                if (fr.restore.state === 'confirmed') fr.restoredValue = await readValue(node, 'force_restored_readback', true);
              }
            }
          } catch (e) { fr.cleanupError = String(e.message ?? e); }
          const confirmed = fr.release?.state === 'confirmed' && (near(fr.valueAfterRelease, before, f.tolerance) || (fr.restore?.state === 'confirmed' && near(fr.restoredValue, before, f.tolerance)));
          report.cleanup.push({ kind: 'force_restore', path: wire, before, confirmed });
          if (!confirmed) issue('blocker', 'force_cleanup_unconfirmed', '强制解除或原值恢复未完整确认，需要人工检查。', fr);
        } else if (fr.attempted && fr.receipt?.state !== 'rejected') {
          report.cleanup.push({ kind: 'force_restore', path: wire, before, taskName: cfg.taskName, confirmed: false, reason: '强制或归属不明，不能自动解除并声称已恢复；需要人工确认。' });
        }
      }
    } else report.skipped.push('force/release_task');
  } catch (e) {
    report.error = String(e.message ?? e);
    issue('blocker', 'test_stopped', report.error);
  } finally {
    for (const { type, id } of [...liveIds.values()]) await stop(type, id);
    report.finalState = await port.inspectProject().catch(e => ({ error: String(e.message ?? e) }));
    report.finishedAt = new Date().toISOString(); save();
  }
  return report;
};
