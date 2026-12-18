#!/usr/bin/env node
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const POWER_SHELL = 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe';
const LOOPBACK_IPV4 = ['127', '0', '0', '1'].join('.');

export function parseArgs(argv) {
  const out = { phase: 'inspect', only: 'all', timeoutMs: 300_000, flags: new Set() };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') { out.help = true; continue; }
    if (arg === '--self-test') { out.selfTest = true; continue; }
    if (['--allow-deploy', '--bench-outputs-disconnected', '--no-restore-deploy', '--reuse-existing-inspector'].includes(arg)) {
      out.flags.add(arg); continue;
    }
    if (['--profile', '--phase', '--only', '--pid', '--out', '--timeout-ms'].includes(arg)) {
      const value = argv[++i];
      if (!value || value.startsWith('--')) throw new Error(`${arg} needs a value`);
      if (arg === '--timeout-ms') {
        const ms = Number(value);
        if (!Number.isInteger(ms) || ms < 10_000 || ms > 1_200_000) throw new Error('--timeout-ms must be an integer in 10000..1200000');
        out.timeoutMs = ms;
      } else {
        out[arg.slice(2)] = value;
      }
      continue;
    }
    throw new Error(`Unknown argument: ${arg}`);
  }
  if (!['inspect', 'e2e'].includes(out.phase)) throw new Error('--phase must be inspect or e2e');
  if (!['all', 'repair', 'conflict'].includes(out.only)) throw new Error('--only must be all, repair, or conflict');
  return out;
}

function normalizeWindowsPath(value) { return path.resolve(value).replaceAll('\\', '/').toLowerCase(); }
function delay(ms) { return new Promise(resolve => setTimeout(resolve, ms)); }
function runPowerShell(script) {
  return execFileSync(POWER_SHELL, ['-NoProfile', '-NonInteractive', '-Command', script], { encoding: 'utf8', windowsHide: true, timeout: 10_000 }).trim();
}

function help() {
  return `DevUni CLI repair-loop E2E tester\n\n` +
    `node devuni-repair-e2e.mjs --profile profile.json [--phase inspect|e2e] [--only all|repair|conflict] [--pid PID] [--out DIR]\n` +
    `  --phase inspect (default): read-only project/runtime snapshot, catalog, plan preflight\n` +
    `  --phase e2e: requires --allow-deploy --bench-outputs-disconnected\n` +
    `  --only all|repair|conflict: select scenarios to run in e2e phase\n` +
    `  --no-restore-deploy: restore ST file only without redeploying original ST in finally\n` +
    `  --reuse-existing-inspector: opt into an already-running localhost Node inspector\n` +
    `  --timeout-ms MS: overall host evaluation timeout (default 300000)\n` +
    `  --self-test: offline tests only; no VS Code or PLC access\n`;
}

function listHosts() {
  const script = `Get-CimInstance Win32_Process | Where-Object { $_.Name -eq 'Code.exe' -and $_.CommandLine -match 'node\\.mojom\\.NodeService' } | Select-Object ProcessId,ParentProcessId,CommandLine | ConvertTo-Json -Compress`;
  const text = runPowerShell(script);
  if (!text) return [];
  const parsed = JSON.parse(text);
  return (Array.isArray(parsed) ? parsed : [parsed])
    .map(x => ({ pid: Number(x.ProcessId), parentPid: Number(x.ParentProcessId), commandLine: String(x.CommandLine ?? '') }))
    .filter(x => Number.isInteger(x.pid) && /node\.mojom\.NodeService/u.test(x.commandLine));
}

function listeningPorts(pid) {
  const script = `Get-NetTCPConnection -State Listen | Where-Object { $_.OwningProcess -eq ${pid} -and $_.LocalAddress -in @('${LOOPBACK_IPV4}','::1') } | Select-Object -ExpandProperty LocalPort | ConvertTo-Json -Compress`;
  const text = runPowerShell(script);
  if (!text) return [];
  const parsed = JSON.parse(text);
  return (Array.isArray(parsed) ? parsed : [parsed]).map(Number).filter(Number.isInteger);
}

async function inspectTarget(port) {
  try {
    const endpoint = `${'http'}://${LOOPBACK_IPV4}:${port}/json/list`;
    const response = await fetch(endpoint, { signal: AbortSignal.timeout(450) });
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
    async evaluate(expression, timeoutMs = 300_000) {
      await ready; if (settled) throw new Error('Inspector connection is closed');
      const id = ++seq;
      const reply = await new Promise((resolve, reject) => {
        const timer = setTimeout(() => { pending.delete(id); reject(new Error('Inspector call timed out; a device operation may still be running.')); }, timeoutMs);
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
  } catch {}
  client.close();
}

function findDevuniExtension() {
  const root = path.join(os.homedir(), '.vscode', 'extensions');
  if (!fs.existsSync(root)) throw new Error('VS Code extensions directory not found');
  const active = fs.readdirSync(root)
    .filter(name => /^ytak\.devuni-ide-vscode-/iu.test(name))
    .map(name => path.join(root, name))
    .filter(dir => fs.existsSync(path.join(dir, 'out', 'extension.js')));
  if (active.length !== 1) throw new Error(`Expected exactly one installed DevUni extension with out/extension.js; found ${active.length}`);
  return active[0];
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
    const preexistingTargets = [];
    for (const port of preexistingPorts) preexistingTargets.push(...await inspectTarget(port));
    if (preexistingTargets.length && !reuseExisting) {
      if (requestedPid) throw new Error(`Extension host PID ${host.pid} already has an inspector. Pass --reuse-existing-inspector if intended.`);
      rejected.push({ pid: host.pid, reason: 'preexisting inspector requires explicit reuse opt-in' }); continue;
    }
    try {
      if (preexistingTargets.length) {
        client = cdpClient(preexistingTargets[0]);
      } else {
        process._debugProcess(host.pid);
        const until = Date.now() + 3500;
        const targets = [];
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

async function buildHostBundle(repo, tempDir, devuniPath) {
  const require = createRequire(path.join(repo, 'package.json'));
  let esbuild;
  try { esbuild = require('esbuild'); } catch { throw new Error(`esbuild is unavailable under ${repo}; install dependencies first`); }
  const shim = path.join(tempDir, 'vscode-shim.cjs');
  fs.writeFileSync(shim, `module.exports = process.getBuiltinModule('module').createRequire(${JSON.stringify(path.join(devuniPath, 'out', 'extension.js'))})('vscode');\n`, { flag: 'wx' });
  const bundle = path.join(tempDir, 'host-bundle.cjs');
  const entry = [
    `export { createDevuniCommandPort } from './src/app/devuniHost';`,
    `export { callDevuniVariableCommand } from './src/runtime/plugins/devuni/devuniVariables';`,
    `export { readDevuniTestPlan, executeDevuniTestPlan } from './src/runtime/plugins/devuni/devuniTestPlan';`,
    `export { RuntimeTestRepairState } from './src/runtime/plugins/devuni/runtimeTestRepair';`,
    `export { executeDevuniDeploy } from './src/runtime/plugins/devuni/devuniDeploy';`,
    `export { StPlanConsistencyReview } from './src/runtime/plugins/st/stPlanConsistencyReview';`,
    `export { localSimTestPlanSchema } from './src/plc/localStSimulator';`,
  ].join('\n');
  await esbuild.build({
    stdin: { contents: entry, resolveDir: repo, sourcefile: 'e2e-entry.ts', loader: 'ts' },
    bundle: true, platform: 'node', format: 'cjs', target: 'node22', alias: { vscode: shim },
    tsconfigRaw: { compilerOptions: { esModuleInterop: true, target: 'ES2022', module: 'CommonJS' } },
    outfile: bundle, logLevel: 'silent',
  });
  return bundle;
}

export function validateProfile(config, args) {
  for (const key of ['repo', 'workspace', 'projectRoot', 'sourcePath', 'targetIp', 'taskName', 'programName']) {
    if (typeof config[key] !== 'string' || !config[key].trim()) throw new Error(`Profile requires non-empty ${key}`);
  }
  if (args.phase === 'e2e') {
    if (!args.flags.has('--allow-deploy')) throw new Error('e2e phase requires explicit --allow-deploy');
    if (!args.flags.has('--bench-outputs-disconnected')) throw new Error('e2e phase requires explicit --bench-outputs-disconnected');
    const runRepair = (args.only === 'all' || args.only === 'repair') && config.repairScenario?.enabled !== false;
    const runConflict = (args.only === 'all' || args.only === 'conflict') && config.conflictScenario?.enabled !== false;
    if (!runRepair && !runConflict) throw new Error('No enabled scenario selected for e2e phase');
    if (runRepair) {
      if (!config.repairScenario?.bugMutation?.find || typeof config.repairScenario?.bugMutation?.replace !== 'string') {
        throw new Error('repairScenario requires bugMutation.find and bugMutation.replace');
      }
      if (!config.repairScenario.plan && !config.repairScenario.planFile) {
        throw new Error('repairScenario requires plan or planFile');
      }
    }
    if (runConflict) {
      if (!config.userRequirement || typeof config.userRequirement !== 'string') {
        throw new Error('conflictScenario requires non-empty userRequirement');
      }
      if (!config.conflictScenario.plan && !config.conflictScenario.planFile) {
        throw new Error('conflictScenario requires plan or planFile');
      }
      const ec = config.conflictScenario.expectedConflict;
      if (!ec?.reason || !ec?.requirementQuote || !ec?.failingCase) {
        throw new Error('conflictScenario requires expectedConflict.{reason, requirementQuote, failingCase}');
      }
    }
  }
}

export function renderMarkdown(report) {
  const lines = [
    '# DevUni 真机修复闭环 E2E 实测报告',
    '',
    `- 时间：${report.startedAt ?? ''} — ${report.finishedAt ?? ''}`,
    `- 阶段 / 范围：${report.phase ?? ''} / ${report.only ?? 'all'}`,
    `- 工作区：${report.workspace ?? ''}`,
    `- 目标设备 / 任务 / 程序：${report.targetIp ?? ''} / ${report.taskName ?? ''} / ${report.programName ?? ''}`,
    '',
    '## 结论与发现',
  ];
  if (report.error) lines.push('', `- 中止错误：${report.error}`);
  if (!report.issues?.length) lines.push('', '- 未发现异常；全部已启用剧本通过。');
  else for (const item of report.issues) lines.push('', `- [${item.severity}] ${item.code}：${item.message}`);

  if (report.inspect) {
    const rt = report.inspect.runtime ?? {};
    lines.push(
      '',
      '## 工程与设备摸底',
      '',
      `- 连接 / 运行态：connected=${rt.connected} / runStatus=${rt.runStatus ?? 'unknown'}`,
      `- 工程指纹：${report.inspect.projectFingerprint ?? '无'}`,
      `- 变量目录状态：${report.inspect.catalogState ?? 'unknown'}`,
    );
    for (const [label, check] of Object.entries(report.inspect.planChecks ?? {})) {
      lines.push(`- 计划预检（${label}）：ready=${check.ready}（unsupported=${check.unsupported?.length ?? 0}, repairable=${check.repairable?.length ?? 0}）`);
    }
  }

  if (report.repairScenario) {
    const r1 = report.repairScenario.round1;
    const r2 = report.repairScenario.round2;
    lines.push(
      '',
      '## 剧本 1：ST 逻辑埋错 -> 真机打回修复 -> 重部署复测',
      '',
      `- 结论：${report.repairScenario.passed ? '通过' : '未通过'}`,
      `- Round 1：state=${r1?.state ?? '无'}, nextAction=${r1?.nextAction ?? '无'}, failureCategory=${r1?.failureCategory ?? '无'}`,
      `- Round 2：state=${r2?.state ?? '无'}, nextAction=${r2?.nextAction ?? '无'}, fingerprintMatched=${r2?.readback?.fingerprintMatched ?? false}`,
    );
    if (r2?.cases?.length) {
      for (const c of r2.cases) {
        lines.push(`  - 用例 ${c.name}：${c.status}（assertions=${c.assertionCount}, cleanupConfirmed=${c.cleanupConfirmed}）`);
      }
    }
  }

  if (report.conflictScenario) {
    const c = report.conflictScenario;
    lines.push(
      '',
      '## 剧本 2：测试计划冲突 -> 真机只读归因拦截',
      '',
      `- 结论：${c.passed ? '通过' : '未通过'}`,
      `- 状态：state=${c.state ?? '无'}, nextAction=${c.nextAction ?? '无'}, verdict=${c.analysis?.verdict ?? '无'} (${c.analysis?.confidence ?? ''})`,
      `- 失败类别：${c.failureCategory ?? '无'}`,
      `- ST 源码未改动：${c.sourceUnchanged ? '是' : '否'}`,
    );
  }

  if (report.restore) {
    const r = report.restore;
    lines.push(
      '',
      '## 收尾与现场恢复',
      '',
      `- 临时计划已删除：${r.tempPlanRemoved ? '是' : '否'}`,
      `- 原始 ST 已还原：${r.sourceRestored ? '是' : '否'}`,
      `- 原版重部署：${r.redeploySkipped ? '已跳过（--no-restore-deploy）' : (r.redeployReached ? '成功' : `失败（${r.redeployError ?? '未知'}）`)}`,
      `- 最终设备状态：connected=${r.connected}, runStatus=${r.runStatus ?? 'unknown'}`,
    );
  }

  lines.push('', '完整结构化回执见同目录 `report.json`。');
  return lines.join('\n') + '\n';
}

function runtimeSource(config, bundlePath, outDir, args) {
  const runnerPath = path.join(path.dirname(fileURLToPath(import.meta.url)), 'live-repair-runner.cjs');
  const opt = {
    bundlePath,
    outDir,
    phase: args.phase,
    only: args.only,
    noRestoreDeploy: args.flags.has('--no-restore-deploy'),
    runnerPath,
  };
  return `(async()=>{` +
    `const CFG=${JSON.stringify(config)};` +
    `const OPT=${JSON.stringify(opt)};` +
    `const req=process.getBuiltinModule('module').createRequire(OPT.runnerPath);` +
    `delete req.cache[req.resolve(OPT.runnerPath)];` +
    `return await req(OPT.runnerPath).runE2E(CFG, OPT);` +
    `})()`;
}

function selfTest() {
  assert.equal(parseArgs(['--profile', 'p.json']).phase, 'inspect');
  assert.equal(parseArgs(['--profile', 'p.json', '--phase', 'e2e', '--only', 'repair', '--allow-deploy', '--bench-outputs-disconnected']).only, 'repair');
  assert.throws(() => parseArgs(['--profile', 'p.json', '--phase', 'live']), /inspect or e2e/);
  assert.throws(() => parseArgs(['--profile', 'p.json', '--only', 'foo']), /all, repair, or conflict/);
  const baseCfg = {
    repo: 'F:/plc-agent', workspace: 'D:/a8/a8.code-workspace', projectRoot: 'D:/a8/SC5100',
    sourcePath: 'D:/a8/SC5100/TankLevelControl.st', targetIp: '192.168.37.202',
    taskName: 'MainControlTask', programName: 'TankLevelControl',
    userRequirement: 'req',
    repairScenario: { enabled: true, bugMutation: { find: 'A', replace: 'B' }, plan: { program: 'TankLevelControl.st', cases: [] } },
    conflictScenario: { enabled: true, plan: { program: 'TankLevelControl.st', cases: [] }, expectedConflict: { reason: 'r', requirementQuote: 'req', failingCase: 'c1' } },
  };
  assert.throws(() => validateProfile(baseCfg, parseArgs(['--profile', 'p.json', '--phase', 'e2e'])), /--allow-deploy/);
  assert.throws(() => validateProfile(baseCfg, parseArgs(['--profile', 'p.json', '--phase', 'e2e', '--allow-deploy'])), /--bench-outputs-disconnected/);
  validateProfile(baseCfg, parseArgs(['--profile', 'p.json', '--phase', 'e2e', '--allow-deploy', '--bench-outputs-disconnected']));
  const md = renderMarkdown({ phase: 'e2e', only: 'all', workspace: 'D:/a8/a8.code-workspace', targetIp: '192.168.37.202', taskName: 'MainControlTask', programName: 'TankLevelControl', issues: [], repairScenario: { passed: true, round1: { state: 'repairable', nextAction: 'repair_st' }, round2: { state: 'passed', nextAction: 'report', readback: { fingerprintMatched: true }, cases: [] } }, conflictScenario: { passed: true, state: 'blocked', nextAction: 'report', analysis: { verdict: 'plan_conflict', confidence: 0.96 }, sourceUnchanged: true } });
  assert.match(md, /剧本 1：ST 逻辑埋错/);
  assert.match(md, /剧本 2：测试计划冲突/);
  console.log('ok: devuni-repair-e2e CLI parsing, safety flags, profile validation, markdown rendering');
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) { console.log(help()); return; }
  if (args.selfTest) { selfTest(); return; }
  if (!args.profile) throw new Error('--profile is required');

  const configPath = path.resolve(args.profile);
  const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  validateProfile(config, args);

  config.repo = path.resolve(config.repo);
  config.workspace = path.resolve(config.workspace);
  config.projectRoot = path.resolve(config.projectRoot);
  config.sourcePath = path.resolve(config.sourcePath);
  if (config.existingPlan) config.existingPlan = path.resolve(config.existingPlan);
  if (config.repairScenario?.planFile) config.repairScenario.planFile = path.resolve(config.repairScenario.planFile);
  if (config.conflictScenario?.planFile) config.conflictScenario.planFile = path.resolve(config.conflictScenario.planFile);

  if (!fs.existsSync(path.join(config.repo, 'src', 'app', 'devuniHost.ts'))) throw new Error(`repo is not a plc-agent checkout: ${config.repo}`);
  if (!fs.existsSync(config.workspace)) throw new Error(`workspace file not found: ${config.workspace}`);
  if (!fs.existsSync(config.sourcePath)) throw new Error(`sourcePath not found: ${config.sourcePath}`);

  const tempRoot = path.join(os.tmpdir(), `devuni-repair-e2e-${new Date().toISOString().replaceAll(':', '-')}-${process.pid}`);
  const outDir = args.out ? path.resolve(args.out) : tempRoot;
  if (fs.existsSync(outDir)) throw new Error(`Output directory already exists: ${outDir}`);
  for (const protectedRoot of [config.repo, path.dirname(config.workspace), config.projectRoot]) {
    const relative = path.relative(protectedRoot, outDir);
    if (!relative.startsWith('..') && !path.isAbsolute(relative)) {
      throw new Error('Output directory must not be inside project source/workspace');
    }
  }
  fs.mkdirSync(outDir, { recursive: false });
  fs.copyFileSync(configPath, path.join(outDir, 'profile.json'), fs.constants.COPYFILE_EXCL);

  let client; let closeOwnedInspector = false;
  try {
    const devuniPath = findDevuniExtension();
    const bundlePath = await buildHostBundle(config.repo, outDir, devuniPath);
    const host = await connectExtensionHost({
      requestedPid: args.pid,
      workspace: config.workspace,
      reuseExisting: args.flags.has('--reuse-existing-inspector'),
    });
    client = host.client;
    closeOwnedInspector = !host.preexistingInspector;

    const expression = runtimeSource(config, bundlePath, outDir, args);
    let result;
    try {
      result = await client.evaluate(expression, args.timeoutMs);
    } catch (error) {
      const reportPath = path.join(outDir, 'report.json');
      if (fs.existsSync(reportPath)) {
        try {
          const partial = JSON.parse(fs.readFileSync(reportPath, 'utf8'));
          partial.error = String(error.message ?? error);
          partial.finishedAt = new Date().toISOString();
          fs.writeFileSync(reportPath, JSON.stringify(partial, null, 2));
          fs.writeFileSync(path.join(outDir, 'report.md'), renderMarkdown(partial));
        } catch {}
      }
      throw error;
    }

    fs.writeFileSync(path.join(outDir, 'report.json'), JSON.stringify(result, null, 2));
    fs.writeFileSync(path.join(outDir, 'report.md'), renderMarkdown(result));
    console.log(JSON.stringify({
      outputDirectory: outDir,
      workspaceFile: host.workspaceFile,
      extensionHostPid: host.pid,
      report: path.join(outDir, 'report.md'),
      repairPassed: result.repairScenario?.passed ?? null,
      conflictPassed: result.conflictScenario?.passed ?? null,
      restore: result.restore ?? null,
      issues: result.issues ?? [],
    }, null, 2));
    if (result.error || (result.issues ?? []).some(x => x.severity === 'blocker' || x.severity === 'defect')) {
      process.exitCode = 2;
    }
  } finally {
    if (client && closeOwnedInspector) await closeInspector(client);
    else client?.close();
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => {
    console.error(error?.message ?? error);
    process.exitCode = 1;
  });
}
