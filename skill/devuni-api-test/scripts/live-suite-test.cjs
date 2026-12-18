'use strict';
const assert = require('node:assert/strict');
const { runSuite } = require('./live-suite.cjs');

const workspace = 'D:/demo/demo.code-workspace';
const program = 'DemoProgram';
const taskName = 'MainTask';
const paths = ['DemoProgram.Counter'];
const cfg = { workspace, targetIp: '192.0.2.20', taskName, programName: program,
  monitorPaths: paths, tracePaths: paths, frameReads: 3, readIntervalMs: 100,
  traceDurationMs: 500, allowMonitorReplacement: true, diagnoseRuntimePaths: false };
const opt = { phase: 'suite', flags: ['--allow-monitoring'], requiredCommands: [
  'devUni.prjView.bridgeGetVarList', 'devUni.prjView.bridgeSubscribeVar', 'devUni.prjView.bridgeGetSubscribeVarList',
  'devUni.prjView.bridgeCancelSubscribeVar', 'devUni.prjView.bridgeWriteVar', 'devUni.prjView.bridgeForceWriteVar',
  'devUni.prjView.bridgeReleaseForceWriteVar', 'devUni.prjView.bridgeStartTrace', 'devUni.prjView.bridgeGetTraceData',
  'devUni.prjView.bridgeEndTrace'], bundlePath: 'unused', devuniPath: 'unused', outDir: 'unused' };

async function main() {
  let nextId = 0, frameSeq = 0;
  let value = 12, rejectUnknownWrite = false;
  const cancelled = [], ended = [], invocations = [];
  const activeTraces = new Map();
  const snapshot = () => ({ workspaceFile: workspace, projectFingerprint: 'source-1', needsReload: false,
    tasks: [{ name: taskName, pouList: [program] }], runtime: { workspaceFile: workspace, connected: true,
      connectedKnown: true, targetIp: cfg.targetIp, runStatus: 'running', deploymentFingerprint: 'deploy-1' } });
  const port = { workspaceFile: workspace,
    inspectProject: async () => snapshot(), readRuntime: async () => snapshot().runtime,
    async invoke(command, ...args) { invocations.push({ command, args }); return { status: true }; } };
  const commands = [...opt.requiredCommands, 'devUni.prjView.GetTasks', 'devUni.prjView.GetUpStreamPrjNodes'];
  const vscode = { extensions: { getExtension: () => ({ isActive: true, packageJSON: { version: 'test' }, activate: async () => ({}) }) },
    commands: { getCommands: async () => commands, executeCommand: async () => [] } };
  const catalog = [{ taskName, varList: [{ id: program, path: program, child: [{ id: 'Counter', path: paths[0], type: 'UDINT', child: [] }] }] }];
  const lib = { async callDevuniVariableCommand(p, req) {
    if (req.action === 'catalog') { await p.invoke('bridgeGetVarList', workspace); return { state: 'catalog', data: catalog }; }
    if (req.action === 'subscribe') { const id = ++nextId; await p.invoke('bridgeSubscribeVar', workspace, req.variables); return { state: 'subscribed', data: { dispatchId: id } }; }
    if (req.action === 'latest') { await p.invoke('bridgeGetSubscribeVarList', workspace, req.dispatchId, req.paths); return { state: 'latest', data: {
      frame: { frameSeq: String(++frameSeq), missingFrameCount: 0 }, list: req.paths.map(varPath => ({ varPath, value })) } }; }
    if (req.action === 'cancel') { await p.invoke('bridgeCancelSubscribeVar', workspace, req.dispatchId); cancelled.push(req.dispatchId); return { state: 'stopped', data: { dispatchId: req.dispatchId } }; }
    if (req.action === 'traceStart') { const id = ++nextId; await p.invoke('bridgeStartTrace', workspace, req.taskName, req.paths, req.durationMs); activeTraces.set(id, 'running'); return { state: 'subscribed', data: { dispatchId: id } }; }
    if (req.action === 'traceRead') { await p.invoke('bridgeGetTraceData', workspace, req.dispatchId); return { state: 'trace', data: {
      dispatchId: req.dispatchId, state: activeTraces.get(req.dispatchId) === 'running' ? 'timeLimit' : 'stopped',
      active: false, samples: [{ frameSeq: '1', values: [12] }], totalSamples: 1, droppedSamples: 0,
      truncated: false, missingFramesWithinRetainedRange: '0', complete: true } }; }
    if (req.action === 'traceStop') { await p.invoke('bridgeEndTrace', workspace, req.dispatchId); activeTraces.set(req.dispatchId, 'stopped'); ended.push(req.dispatchId); return { state: 'stopped' }; }
    if (req.action === 'write' || req.action === 'force') {
      await p.invoke(req.action === 'write' ? 'bridgeWriteVar' : 'bridgeForceWriteVar', workspace, req.variables, req.taskName);
      value = req.variables[0].value;
      return rejectUnknownWrite && req.action === 'write' ? { state: 'unknown', message: 'Injected ambiguous write' } : { state: 'confirmed', confirmation: 'platform_reported_success' };
    }
    if (req.action === 'releaseTask') { await p.invoke('bridgeReleaseForceWriteVar', workspace, req.taskName); return { state: 'confirmed', confirmation: 'platform_reported_success' }; }
    throw new Error(`Unexpected action: ${req.action}`);
  } };
  const report = await runSuite(cfg, opt, { lib, vscode, port, wait: async () => {}, save: () => {} });
  assert.equal(report.error, undefined);
  assert.equal(report.monitor.frameAdvanced, true);
  assert.equal(report.cleanup.filter(x => x.kind === 'monitor' && x.confirmed).length, 1);
  assert.ok(report.monitor.afterStop);
  assert.equal(report.trace.complete, true);
  assert.equal(report.manualTrace.stop.state, 'stopped');
  assert.equal(report.manualTrace.history.state, 'trace');
  assert.deepEqual(cancelled, [1]);
  assert.equal(ended.length, 1);
  assert.equal(invocations.filter(x => x.command.endsWith('bridgeStartTrace')).length, 2);
  assert.equal(invocations.filter(x => x.command.endsWith('bridgeEndTrace')).length, 1);
  console.log('ok: suite validates workspace-bound monitor/Trace lifecycle and targeted cleanup without device access');
  const writableCfg = { ...cfg, write: { path: paths[0], expectedOriginal: 12, value: 13 }, force: { path: paths[0], expectedOriginal: 12, value: 14 } };
  const writableOpt = { ...opt, flags: [...opt.flags, '--allow-write', '--allow-force', '--allow-task-release', '--bench-outputs-disconnected', '--confirm-no-other-forces'] };
  const wrote = await runSuite(writableCfg, writableOpt, { lib, vscode, port, wait: async () => {}, save: () => {} });
  assert.equal(wrote.error, undefined);
  assert.equal(wrote.write.observed, 13);
  assert.equal(wrote.write.restoredValue, 12);
  assert.equal(wrote.force.observed, 14);
  assert.equal(wrote.force.valueAfterRelease, 14, 'release does not restore original value');
  assert.equal(wrote.force.restoredValue, 12);
  assert.equal(value, 12);
  assert.ok(wrote.cleanup.every(x => x.confirmed));
  console.log('ok: single write, forced value, task release, and exact original-value readback');
  rejectUnknownWrite = true;
  const mark = invocations.length;
  const ambiguous = await runSuite(writableCfg, writableOpt, { lib, vscode, port, wait: async () => {}, save: () => {} });
  assert.ok(ambiguous.error);
  assert.equal(ambiguous.write.receipt.state, 'unknown');
  assert.equal(invocations.slice(mark).filter(x => x.command === 'bridgeWriteVar').length, 1);
  assert.equal(invocations.slice(mark).filter(x => x.command === 'bridgeForceWriteVar' || x.command === 'bridgeReleaseForceWriteVar').length, 0);
  assert.ok(ambiguous.cleanup.some(x => x.kind === 'write_restore' && !x.confirmed));
  console.log('ok: uncertain device result halts without replay/unsafe restoration and leaves explicit cleanup evidence');
  const wrongPort = { ...port, readRuntime: async () => ({ ...snapshot().runtime, targetIp: '192.0.2.99' }) };
  const beforeWrong = invocations.length;
  const drift = await runSuite(cfg, opt, { lib, vscode, port: wrongPort, wait: async () => {}, save: () => {} });
  assert.ok(drift.error);
  assert.equal(invocations.slice(beforeWrong).filter(x => x.command !== 'bridgeGetVarList').length, 0);
  console.log('ok: target drift stops before monitor/Trace/write device commands');
}

main().catch(e => { console.error(e.stack ?? String(e)); process.exitCode = 1; });
