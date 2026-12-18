import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const dir = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
const { applyMutation, runE2E } = require(path.join(dir, 'live-repair-runner.cjs'));

execFileSync(process.execPath, [path.join(dir, 'devuni-repair-e2e.mjs'), '--self-test'], {
  stdio: 'inherit',
  windowsHide: true,
});

const lf = 'PROGRAM P\nIF A THEN\n  X := FALSE;\nEND_IF;\nEND_PROGRAM\n';
const crlf = lf.replaceAll('\n', '\r\n');
assert.equal(applyMutation(lf, { find: 'IF A THEN\n  X := FALSE;', replace: 'IF A THEN\n  X := TRUE;' }), 'PROGRAM P\nIF A THEN\n  X := TRUE;\nEND_IF;\nEND_PROGRAM\n');
assert.equal(applyMutation(crlf, { find: 'IF A THEN\n  X := FALSE;', replace: 'IF A THEN\n  X := TRUE;' }), 'PROGRAM P\r\nIF A THEN\r\n  X := TRUE;\r\nEND_IF;\r\nEND_PROGRAM\r\n');
assert.throws(() => applyMutation(lf, { find: 'NO_MATCH', replace: 'X' }), /未在目标 ST 源码中匹配到/);
assert.throws(() => applyMutation('A\nA\n', { find: 'A', replace: 'B' }), /匹配多于 1 次/);

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'devuni-repair-e2e-selftest-'));
try {
  const projRoot = path.join(tmp, 'proj');
  const outDir = path.join(tmp, 'out');
  fs.mkdirSync(projRoot, { recursive: true });
  fs.mkdirSync(outDir, { recursive: true });
  const sourcePath = path.join(projRoot, 'Demo.st');
  fs.writeFileSync(sourcePath, lf, 'utf8');

  let currentFp = 'fp-initial';
  let deployedFp = 'fp-initial';
  let compileCount = 0;

  const mockPort = {
    async compileProject() {
      compileCount += 1;
      const content = fs.readFileSync(sourcePath, 'utf8');
      currentFp = content.includes('X := TRUE;') ? 'fp-buggy' : 'fp-fixed';
      return { succeeded: true };
    },
    async inspectProject() {
      return {
        workspaceFile: path.join(tmp, 'demo.code-workspace'),
        projectFingerprint: currentFp,
        needsReload: false,
        tasks: [{ name: 'MainTask', periodMs: 50, pouList: ['Demo'] }],
        runtime: { connected: true, runStatus: 'running', targetIp: '127.0.0.1', deploymentFingerprint: deployedFp },
        compile: { succeeded: true },
      };
    },
  };

  class FakeLoop {
    constructor() { this.records = []; this.round = 0; }
    async prepare() {
      const hasCompile = this.records.some(r => r.name === 'devuni_compile');
      if (!hasCompile) return { state: 'preparing' };
      const latestCompile = [...this.records].reverse().find(r => r.name === 'devuni_compile');
      return {
        state: 'ready_for_confirmation',
        approval: {
          projectFingerprint: latestCompile.result.data.projectFingerprint,
          sourceDiff: 'diff',
        },
      };
    }
    async cycle(approval, _port, ctx) {
      deployedFp = approval.projectFingerprint;
      this.round += 1;
      if (ctx.reviewFailure) {
        const reviewed = await ctx.reviewFailure({
          loopId: 'loop-2',
          planJson: JSON.stringify({ program: 'Demo.st', cases: [] }),
          planPath: 'p',
          planSha256: 's',
          sourceSha1: 'a',
          programName: 'Demo',
          periodMs: 50,
          variables: [],
          evidence: {},
        });
        return {
          state: 'blocked',
          nextAction: 'report',
          analysis: reviewed,
          report: { failureCategory: 'wait_timeout', cases: [{ error: 'timeout', observation: { windows: {} } }] },
        };
      }
      if (this.round === 1) {
        return {
          state: 'repairable',
          nextAction: 'repair_st',
          report: { failureCategory: 'logic_assertion_failed', repairEligible: true, cases: [{ name: 'c1', status: 'failed', cleanupConfirmed: true, assertions: [{ passed: false }] }] },
        };
      }
      return {
        state: 'passed',
        nextAction: 'report',
        report: { cases: [{ name: 'c1', status: 'passed', cleanupConfirmed: true, assertions: [{ passed: true }] }] },
      };
    }
  }

  class FakeReviewer {
    async reviewFailure(_meta, opts) {
      return await opts.classify(JSON.stringify({ evidenceSource: 'device_monitor_polled_frames', failureEvidence: [{ waitFailure: { observation: { sampleCount: 10 } } }] }));
    }
  }

  const mockLib = {
    callDevuniVariableCommand: async () => ({ state: 'catalog', data: [{ taskName: 'MainTask' }] }),
    readDevuniTestPlan: async p => ({ path: p, planSha256: 'sha256-plan', problems: [], unsupportedProblems: [], repairableProblems: [] }),
    RuntimeTestRepairState: FakeLoop,
    StPlanConsistencyReview: FakeReviewer,
    localSimTestPlanSchema: { safeParse: x => ({ success: true, data: x }) },
    executeDevuniDeploy: async input => { deployedFp = input.projectFingerprint; return { reached: true, error: null }; },
  };

  const cfg = {
    workspace: path.join(tmp, 'demo.code-workspace'),
    projectRoot: projRoot,
    sourcePath,
    targetIp: '127.0.0.1',
    taskName: 'MainTask',
    programName: 'Demo',
    periodMs: 50,
    userRequirement: 'requirement quote here',
    repairScenario: {
      enabled: true,
      bugMutation: { find: 'IF A THEN\n  X := FALSE;', replace: 'IF A THEN\n  X := TRUE;' },
      plan: { program: 'Demo.st', cases: [] },
    },
    conflictScenario: {
      enabled: true,
      plan: { program: 'Demo.st', cases: [] },
      expectedConflict: { reason: 'conflict', requirementQuote: 'requirement quote here', failingCase: 'c1', stepIndex: 0, confidence: 0.95 },
    },
  };

  const res = await runE2E(cfg, { phase: 'e2e', only: 'all', outDir, noRestoreDeploy: false }, { lib: mockLib, port: mockPort });
  assert.equal(res.error, null);
  assert.equal(res.issues.length, 0);
  assert.equal(res.repairScenario.passed, true);
  assert.equal(res.conflictScenario.passed, true);
  assert.equal(res.conflictScenario.sourceUnchanged, true);
  assert.equal(res.restore.tempPlanRemoved, true);
  assert.equal(res.restore.sourceRestored, true);
  assert.equal(res.restore.redeployReached, true);
  assert.equal(fs.readFileSync(sourcePath, 'utf8'), lf);
  assert.equal(compileCount, 3);
  console.log('ok: live-repair-runner offline E2E simulation (repair + conflict + restore)');
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
