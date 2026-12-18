#!/usr/bin/env node
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const POWER_SHELL = 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe';
const REQUIRED_COMMANDS = [
  'devUni.prjView.bridgeGetVarList', 'devUni.prjView.bridgeSubscribeVar',
  'devUni.prjView.bridgeGetSubscribeVarList', 'devUni.prjView.bridgeCancelSubscribeVar',
  'devUni.prjView.bridgeWriteVar', 'devUni.prjView.bridgeForceWriteVar',
  'devUni.prjView.bridgeReleaseForceWriteVar', 'devUni.prjView.bridgeStartTrace',
  'devUni.prjView.bridgeGetTraceData', 'devUni.prjView.bridgeEndTrace',
];

function parseArgs(argv) {
  const out = { phase: 'inspect', flags: new Set() };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') { out.help = true; continue; }
    if (arg === '--self-test') { out.selfTest = true; continue; }
    if (['--allow-monitoring', '--allow-write', '--bench-outputs-disconnected', '--allow-force', '--allow-task-release', '--confirm-no-other-forces', '--reuse-existing-inspector'].includes(arg)) {
      out.flags.add(arg); continue;
    }
    if (['--profile', '--phase', '--pid', '--code', '--out'].includes(arg)) {
      const value = argv[++i]; if (!value || value.startsWith('--')) throw new Error(`${arg} needs a value`);
      out[arg.slice(2)] = value; continue;
    }
    throw new Error(`Unknown argument: ${arg}`);
  }
  if (!['inspect', 'suite'].includes(out.phase)) throw new Error('--phase must be inspect or suite');
  if (out.flags.has('--allow-force') && !out.flags.has('--allow-write')) throw new Error('--allow-force requires --allow-write');
  return out;
}

function normalizeWindowsPath(value) { return path.resolve(value).replaceAll('\\', '/').toLowerCase(); }
function delay(ms) { return new Promise(resolve => setTimeout(resolve, ms)); }
function flatten(nodes) { return nodes.flatMap(node => node.child?.length ? flatten(node.child) : [node]); }
function tail(value) { return String(value).split(/[./\\]/u).filter(Boolean).at(-1)?.toUpperCase() ?? ''; }
function safeNumber(value) { return typeof value === 'number' && Number.isFinite(value); }
function close(a, b, tolerance = 1e-6) { return safeNumber(a) && safeNumber(b) && Math.abs(a - b) <= tolerance; }

function help() {
  return `DevUni CLI interface tester\n\n` +
    `node devuni-api-test.mjs --profile profile.json [--phase inspect|suite] [--pid EXTENSION_HOST_PID] [--out DIR]\n` +
    `  --phase inspect (default): project/runtime, command registry, variable catalog, plan preflight\n` +
    `  --phase suite: requires --allow-monitoring; exercises monitor and Trace lifecycle\n` +
    `  --allow-write --bench-outputs-disconnected: explicit single-write, read-back and restore\n` +
    `  --allow-force --allow-task-release --confirm-no-other-forces: explicit force + task-wide release + restore\n` +
    `  --reuse-existing-inspector: opt into an already-running localhost Node inspector\n` +
    `  --self-test: offline tests only; no VS Code or PLC access\n`;
}

function runPowerShell(script) {
  return execFileSync(POWER_SHELL, ['-NoProfile', '-NonInteractive', '-Command', script], { encoding: 'utf8', windowsHide: true, timeout: 10_000 }).trim();
}

function listHosts() {
  const script = `Get-CimInstance Win32_Process | Where-Object { $_.Name -eq 'Code.exe' -and $_.CommandLine -match 'node\\.mojom\\.NodeService' } | Select-Object ProcessId,ParentProcessId,CommandLine | ConvertTo-Json -Compress`;
  const text = runPowerShell(script);
  if (!text) return [];
  const parsed = JSON.parse(text);
  return (Array.isArray(parsed) ? parsed : [parsed]).map(x => ({ pid: Number(x.ProcessId), parentPid: Number(x.ParentProcessId), commandLine: String(x.CommandLine ?? '') }))
    .filter(x => Number.isInteger(x.pid) && /node\.mojom\.NodeService/u.test(x.commandLine));
}

function listeningPorts(pid) {
  const script = `Get-NetTCPConnection -State Listen | Where-Object { $_.OwningProcess -eq ${pid} -and $_.LocalAddress -in @('127.0.0.1','::1') } | Select-Object -ExpandProperty LocalPort | ConvertTo-Json -Compress`;
  const text = runPowerShell(script);
  if (!text) return [];
  const parsed = JSON.parse(text);
  return (Array.isArray(parsed) ? parsed : [parsed]).map(Number).filter(Number.isInteger);
}

async function inspectTarget(port) {
  try {
    const response = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(450) });
    if (!response.ok) return [];
    const targets = await response.json();
    return Array.isArray(targets) ? targets.filter(x => x.type === 'node' && typeof x.webSocketDebuggerUrl === 'string') : [];
  } catch { return []; }
}

function cdpClient(target) {
  const socket = new WebSocket(target.webSocketDebuggerUrl);
  const pending = new Map(); let seq = 0; let settled = false;
  const ready = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Timed out connecting to extension-host inspector')), 3000);
    socket.addEventListener('open', () => { clearTimeout(timer); resolve(); }, { once: true });
    socket.addEventListener('error', e => { clearTimeout(timer); reject(new Error(`Inspector websocket error: ${String(e.message ?? 'unknown')}`)); }, { once: true });
  });
  socket.addEventListener('message', event => {
    let message; try { message = JSON.parse(event.data); } catch { return; }
    if (!Number.isInteger(message.id)) return;
    const entry = pending.get(message.id); if (!entry) return;
    pending.delete(message.id); clearTimeout(entry.timer); entry.resolve(message);
  });
  socket.addEventListener('close', () => {
    settled = true;
    for (const entry of pending.values()) { clearTimeout(entry.timer); entry.reject(new Error('Inspector connection closed; call outcome may be unknown')); }
    pending.clear();
  });
  return {
    async evaluate(expression, timeoutMs = 20_000) {
      await ready; if (settled) throw new Error('Inspector connection is closed');
      const id = ++seq;
      const reply = await new Promise((resolve, reject) => {
        const timer = setTimeout(() => { pending.delete(id); reject(new Error('Inspector call timed out; a device operation may still be running. Do not repeat it.')); }, timeoutMs);
        pending.set(id, { resolve, reject, timer });
        socket.send(JSON.stringify({ id, method: 'Runtime.evaluate', params: { expression, awaitPromise: true, returnByValue: true } }));
      });
      if (reply.error) throw new Error(`Inspector protocol error: ${reply.error.message ?? JSON.stringify(reply.error)}`);
      if (reply.result?.exceptionDetails) {
        const details = reply.result.exceptionDetails;
        throw new Error(details.exception?.description ?? details.text ?? 'Extension-host evaluation failed');
      }
      return reply.result?.result?.value;
    },
    close() { if (socket.readyState === WebSocket.OPEN) socket.close(); },
  };
}

async function closeInspector(client) {
  try {
    await client.evaluate(`new Promise(resolve => setTimeout(() => { try { process.getBuiltinModule('inspector').close(); } catch {} resolve('closed'); }, 40))`, 1000);
  } catch { /* The close itself may terminate the websocket before its result arrives. */ }
  client.close();
}

async function connectExtensionHost({ requestedPid, workspace, reuseExisting }) {
  const hosts = listHosts();
  const candidates = requestedPid ? hosts.filter(x => x.pid === Number(requestedPid)) : hosts;
  if (!candidates.length) throw new Error(requestedPid ? `PID ${requestedPid} is not a VS Code Node extension host` : 'No VS Code extension host found');
  if (requestedPid && candidates.length !== 1) throw new Error(`Could not uniquely identify extension host PID ${requestedPid}`);
  const expected = normalizeWindowsPath(workspace);
  const devuniPath = findDevuniExtension();
  const expression = `(()=>{const api=process.getBuiltinModule('module').createRequire(${JSON.stringify(path.join(devuniPath, 'out', 'extension.js'))})('vscode');return api.workspace.workspaceFile?.fsPath??null})()`;
  const rejected = [], matches = [];
  for (const host of candidates) {
    let client;
    const preexistingPorts = listeningPorts(host.pid);
    let preexistingTargets = [];
    for (const port of preexistingPorts) preexistingTargets.push(...await inspectTarget(port));
    if (preexistingTargets.length && !reuseExisting) {
      if (requestedPid) throw new Error(`Extension host PID ${host.pid} already has an inspector. Use --reuse-existing-inspector only if attaching to it is intended.`);
      rejected.push({ pid: host.pid, reason: 'preexisting inspector requires explicit reuse opt-in' }); continue;
    }
    try {
      if (preexistingTargets.length) {
        client = cdpClient(preexistingTargets[0]);
      } else {
        process._debugProcess(host.pid);
        const until = Date.now() + 3500;
        let targets = [];
        while (Date.now() < until && !targets.length) {
          await delay(100);
          for (const port of listeningPorts(host.pid)) targets.push(...await inspectTarget(port));
        }
        if (!targets.length) throw new Error('extension-host inspector did not open on loopback');
        client = cdpClient(targets[0]);
      }
      const actualWorkspace = await client.evaluate(expression, 4000);
      if (actualWorkspace && normalizeWindowsPath(actualWorkspace) === expected) {
        matches.push({ client, pid: host.pid, workspaceFile: actualWorkspace, preexistingInspector: preexistingTargets.length > 0, devuniPath });
        continue;
      }
      rejected.push({ pid: host.pid, workspaceFile: actualWorkspace ?? null, reason: 'workspace mismatch' });
      if (!preexistingTargets.length) await closeInspector(client); else client.close();
    } catch (error) {
      rejected.push({ pid: host.pid, reason: String(error.message ?? error) });
      if (client && !preexistingTargets.length) await closeInspector(client); else client?.close();
    }
  }
  if (matches.length === 1) return matches[0];
  for (const match of matches) {
    if (!match.preexistingInspector) await closeInspector(match.client); else match.client.close();
  }
  if (matches.length > 1) throw new Error(`Multiple windows have this workspace open. Specify --pid: ${matches.map(x => x.pid).join(', ')}`);
  throw new Error(`No unique extension host matched ${workspace}. Candidates: ${JSON.stringify(rejected)}`);
}

function findDevuniExtension() {
  const root = path.join(os.homedir(), '.vscode', 'extensions');
  if (!fs.existsSync(root)) throw new Error('VS Code extensions directory not found');
  const matches = fs.readdirSync(root).filter(name => /^ytak\.devuni-ide-vscode-/iu.test(name)).map(name => path.join(root, name));
  const active = matches.filter(dir => fs.existsSync(path.join(dir, 'out', 'extension.js')));
  if (active.length !== 1) throw new Error(`Expected exactly one installed DevUni extension with out/extension.js; found ${active.length}`);
  return active[0];
}

async function buildHostBundle(repo, tempDir, devuniPath) {
  const require = createRequire(path.join(repo, 'package.json'));
  let esbuild; try { esbuild = require('esbuild'); } catch { throw new Error(`esbuild is unavailable under ${repo}; install the project's existing dependencies first`); }
  const shim = path.join(tempDir, 'vscode-shim.cjs');
  fs.writeFileSync(shim, `module.exports = process.getBuiltinModule('module').createRequire(${JSON.stringify(path.join(devuniPath, 'out', 'extension.js'))})('vscode');\n`, { flag: 'wx' });
  const bundle = path.join(tempDir, 'live-host.cjs');
  const entry = `export { createDevuniCommandPort } from './src/app/devuniHost';\n` +
    `export { callDevuniVariableCommand, parseDevuniVariableCatalog } from './src/runtime/plugins/devuni/devuniVariables';\n` +
    `export { parseDevuniTrace } from './src/runtime/plugins/devuni/devuniTrace';\n` +
    `export { readDevuniTestPlan } from './src/runtime/plugins/devuni/devuniTestPlan';\n`;
  await esbuild.build({ stdin: { contents: entry, resolveDir: repo, sourcefile: 'live-test-entry.ts', loader: 'ts' },
    bundle: true, platform: 'node', format: 'cjs', target: 'node22', alias: { vscode: shim },
    tsconfigRaw: { compilerOptions: { esModuleInterop: true, target: 'ES2022', module: 'CommonJS' } },
    outfile: bundle, logLevel: 'silent' });
  return bundle;
}

function runtimeSource(config, bundlePath, devuniPath, outDir, phase, flags) {
  const serialized = JSON.stringify(config);
  const args = JSON.stringify({ bundlePath, devuniPath, outDir, phase, flags: [...flags], requiredCommands: REQUIRED_COMMANDS,
    suitePath: path.join(path.dirname(fileURLToPath(import.meta.url)), 'live-suite.cjs') });
  return `(async()=>{const CFG=JSON.parse(${JSON.stringify(serialized)});const OPT=${args};` +
    `const fs=process.getBuiltinModule('fs');const path=process.getBuiltinModule('path');` +
    `const req=process.getBuiltinModule('module').createRequire(OPT.suitePath);` +
    `delete req.cache[req.resolve(OPT.suitePath)];` +
    `try{return await req(OPT.suitePath).runSuite(CFG,OPT)}catch(e){const reportPath=path.join(OPT.outDir,'report.json');try{const report=JSON.parse(fs.readFileSync(reportPath,'utf8'));report.error=String(e.message??e);report.finishedAt=new Date().toISOString();fs.writeFileSync(reportPath,JSON.stringify(report,null,2));}catch{}throw e}})()`;
}

function markdown(report) {
  const lines = ['# DevUni 接口实测报告', '', `- 时间：${report.startedAt ?? ''} — ${report.finishedAt ?? ''}`, `- 工程：${report.workspace ?? ''}`, `- 任务：${report.taskName ?? ''}`, `- 设备：${report.targetIp ?? ''}`, `- 阶段：${report.phase ?? ''}`, ''];
  lines.push('## 发现');
  if (report.error) lines.push('', `测试中止：${report.error}`);
  if (!report.issues?.length) lines.push('', '未发现接口问题；仅覆盖本报告列出的实测项。');
  else for (const item of report.issues) lines.push('', `- **${item.severity} / ${item.code}：** ${item.message}`);
  if (report.monitor) lines.push('', '## 在线监控', '', `- ID：${report.monitor.dispatchId}`, `- 收到帧数：${report.monitor.frames?.length ?? 0}`, `- 帧号推进：${report.monitor.frameAdvanced ? '是' : '否/未证实'}`, `- 停止已确认：${report.cleanup?.find(x => x.kind === 'monitor')?.confirmed ? '是' : '否'}`);
  if (report.trace) lines.push('', '## Trace', '', `- ID：${report.trace.dispatchId}`, `- 状态/结束原因：${report.trace.state ?? ''} / ${report.trace.reason ?? ''}`, `- 样本/缺帧/丢弃：${report.trace.samples?.length ?? 0} / ${report.trace.missingFramesWithinRetainedRange ?? '未知'} / ${report.trace.droppedSamples ?? '未知'}`, `- 完整性：${report.trace.complete ? '区间完整' : '不完整或无法确认'}`);
  if (report.write) lines.push('', '## 单次写值', '', `- ${report.write.path}: ${report.write.before} → ${report.write.value}; 回执 ${report.write.receipt?.state ?? '未确认'}`, `- 写后读回：${report.write.observed ?? '未确认'}`, `- 恢复回执/读回：${report.write.restore?.state ?? '未确认'} / ${report.write.restoredValue ?? '未确认'}`);
  if (report.force) lines.push('', '## 强制', '', `- ${report.force.path}: 强制回执 ${report.force.receipt?.state ?? '未确认'}; 任务级解除 ${report.cleanup?.find(x => x.kind === 'release_task')?.confirmed ? '成功' : '未确认'}`, `- 强制读回/解除后值：${report.force.observed ?? '未确认'} / ${report.force.valueAfterRelease ?? '未确认'}`, `- 原值恢复读回：${report.force.restoredValue ?? '请看结构化清理结果'}`);
  if (report.plan) lines.push('', '## 测试计划预检', '', `- 可执行：${report.plan.ready ? '是' : '否'}`, `- 用例数：${report.plan.caseCount}`, `- 不支持项：${report.plan.unsupportedProblems?.length ?? 0}`, `- 可修问题：${report.plan.repairableProblems?.length ?? 0}`, '', ...(report.plan.unsupportedProblems ?? []).map(x => `- ${x}`));
  lines.push('', '详细原始回执见同目录 `receipts.jsonl`。');
  if (report.cleanup?.length) lines.push('', '## 清理', '', ...report.cleanup.map(x => `- ${x.kind} / ${x.dispatchId ?? x.path ?? ''}：${x.confirmed ? '已确认' : '未确认，请检查'}`));
  if (report.skipped?.length) lines.push('', `未测试：${report.skipped.join('、')}`);
  return lines.join('\n');
}

function selfTest() {
  assert.deepEqual(parseArgs(['--profile', 'x.json']).phase, 'inspect');
  assert.equal(parseArgs(['--profile', 'x.json', '--phase', 'suite', '--allow-monitoring']).phase, 'suite');
  assert.throws(() => parseArgs(['--profile', 'x', '--phase', 'live']), /inspect or suite/);
  assert.throws(() => parseArgs(['--profile', 'x', '--allow-force']), /force requires --allow-write/);
  assert.equal(tail('Program.PressureSetpoint_MPa'), 'PRESSURESETPOINT_MPA');
  assert.equal(close(0.40000000596, 0.4, 1e-6), true);
  assert.equal(close(0.42, 0.4, 1e-6), false);
  assert.deepEqual(flatten([{ id: 'P', child: [{ id: 'A', child: [] }] }]).map(x => x.id), ['A']);
  console.log('ok: CLI parsing, exact selector matching helpers, float tolerance, tree leaf selection');
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) { console.log(help()); return; }
  if (args.selfTest) { selfTest(); return; }
  if (!args.profile) throw new Error('--profile is required');
  const configPath = path.resolve(args.profile);
  const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  config.frameReads ??= 3; config.readIntervalMs ??= 250; config.traceDurationMs ??= 1000;
  for (const [key, low, high] of [['frameReads', 2, 8], ['readIntervalMs', 50, 1000], ['traceDurationMs', 1, 10000]]) {
    if (!Number.isInteger(config[key]) || config[key] < low || config[key] > high) throw new Error(`${key} must be an integer in ${low}..${high}`);
  }
  if (args.phase === 'suite') for (const key of ['monitorPaths', 'tracePaths']) {
    if (!Array.isArray(config[key]) || !config[key].length || config[key].length > 16 || !config[key].every(x => typeof x === 'string' && x.trim())) throw new Error(`${key} needs 1..16 full variable paths`);
  }
  for (const key of ['repo', 'workspace', 'targetIp', 'taskName', 'programName']) if (typeof config[key] !== 'string' || !config[key].trim()) throw new Error(`Profile requires non-empty ${key}`);
  const repo = path.resolve(config.repo), workspace = path.resolve(config.workspace);
  if (!fs.existsSync(path.join(repo, 'src', 'app', 'devuniHost.ts'))) throw new Error(`repo is not a plc-agent checkout: ${repo}`);
  if (!fs.existsSync(workspace)) throw new Error(`workspace file not found: ${workspace}`);
  if (args.phase === 'suite' && !args.flags.has('--allow-monitoring')) throw new Error('suite needs explicit --allow-monitoring authorization');
  if (args.flags.has('--allow-write') && !args.flags.has('--bench-outputs-disconnected')) throw new Error('--allow-write requires --bench-outputs-disconnected');
  if (args.flags.has('--allow-force')) for (const flag of ['--allow-write', '--allow-task-release', '--confirm-no-other-forces', '--bench-outputs-disconnected']) if (!args.flags.has(flag)) throw new Error(`--allow-force requires ${flag}`);
  if (args.phase === 'suite' && (config.monitorPaths?.length || config.tracePaths?.length) && config.allowMonitorReplacement !== true) throw new Error('Profile must explicitly set allowMonitorReplacement:true because start may replace a bridge-created monitor');
  if (args.flags.has('--allow-write') && (!config.write || !safeNumber(config.write.value) || !safeNumber(config.write.expectedOriginal))) throw new Error('write profile must include finite expectedOriginal and value');
  if (args.flags.has('--allow-force') && (!config.force || !safeNumber(config.force.value) || !safeNumber(config.force.expectedOriginal))) throw new Error('force profile must include finite expectedOriginal and value');
  const tempRoot = path.join(os.tmpdir(), `devuni-api-test-${new Date().toISOString().replaceAll(':', '-')}-${process.pid}`);
  const outDir = args.out ? path.resolve(args.out) : tempRoot;
  if (fs.existsSync(outDir)) throw new Error(`Output directory already exists: ${outDir}`);
  for (const protectedRoot of [repo, path.dirname(workspace)]) {
    const relative = path.relative(protectedRoot, outDir);
    if (!relative.startsWith('..') && !path.isAbsolute(relative)) throw new Error('Output directory must not be inside project source/workspace');
  }
  fs.mkdirSync(outDir, { recursive: false });
  fs.copyFileSync(configPath, path.join(outDir, 'profile.json'), fs.constants.COPYFILE_EXCL);
  let client; let closeOwnedInspector = false; let host;
  try {
    const devuniPath = findDevuniExtension();
    const bundlePath = await buildHostBundle(repo, outDir, devuniPath);
    host = await connectExtensionHost({ requestedPid: args.pid, workspace, reuseExisting: args.flags.has('--reuse-existing-inspector') });
    client = host.client; closeOwnedInspector = !host.preexistingInspector;
    const expression = runtimeSource(config, bundlePath, host.devuniPath, outDir, args.phase, args.flags);
    let result;
    try { result = await client.evaluate(expression, 135_000); }
    catch (error) {
      const reportPath = path.join(outDir, 'report.json');
      if (fs.existsSync(reportPath)) {
        try {
          const partial = JSON.parse(fs.readFileSync(reportPath, 'utf8'));
          partial.error = String(error.message ?? error); partial.finishedAt = new Date().toISOString();
          fs.writeFileSync(reportPath, JSON.stringify(partial, null, 2));
          fs.writeFileSync(path.join(outDir, 'report.md'), markdown(partial));
        } catch { /* Preserve the original report even if partial finalization fails. */ }
      }
      throw error;
    }
    fs.writeFileSync(path.join(outDir, 'report.json'), JSON.stringify(result, null, 2));
    if (!fs.existsSync(path.join(outDir, 'receipts.jsonl'))) fs.writeFileSync(path.join(outDir, 'receipts.jsonl'), result.actions.map(x => JSON.stringify(x)).join('\n') + (result.actions.length ? '\n' : ''));
    fs.writeFileSync(path.join(outDir, 'report.md'), markdown(result));
    console.log(JSON.stringify({ outputDirectory: outDir, workspaceFile: host.workspaceFile, extensionHostPid: host.pid, report: path.join(outDir, 'report.md'), actions: result.actions.length, issues: result.issues }, null, 2));
    if (result.error || result.issues.some(x => x.severity === 'blocker' || x.severity === 'defect')) process.exitCode = 2;
  } finally {
    if (client && closeOwnedInspector) await closeInspector(client);
    else client?.close();
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) main().catch(error => { console.error(error.stack ?? String(error)); process.exitCode = 1; });

