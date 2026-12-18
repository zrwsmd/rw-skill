'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');

const equalPath = (a, b) =>
  typeof a === 'string' && typeof b === 'string' &&
  a.replaceAll('\\', '/').toLowerCase() === b.replaceAll('\\', '/').toLowerCase();
const sha1 = s => createHash('sha1').update(s).digest('hex');
const upper = v => String(v ?? '').toUpperCase();
const rec = (name, data, ok = true) => ({
  name,
  args: '{}',
  result: { ok, data, protocolVersion: 1, risk: 'read', effect: 'none', diagnostics: [] },
});

function applyMutation(source, mutation) {
  if (!mutation || typeof mutation.find !== 'string' || !mutation.find || typeof mutation.replace !== 'string') {
    throw new Error('repairScenario.bugMutation 需要非空 find 与 replace 字符串。');
  }
  const useCRLF = source.includes('\r\n');
  const norm = s => s.replaceAll('\r\n', '\n');
  const find = useCRLF ? norm(mutation.find).replaceAll('\n', '\r\n') : norm(mutation.find);
  const replace = useCRLF ? norm(mutation.replace).replaceAll('\n', '\r\n') : norm(mutation.replace);
  const first = source.indexOf(find);
  if (first < 0) throw new Error('repairScenario.bugMutation.find 未在目标 ST 源码中匹配到。');
  if (source.indexOf(find, first + find.length) >= 0) {
    throw new Error('repairScenario.bugMutation.find 在目标 ST 源码中匹配多于 1 次，请补充上下文保证唯一匹配。');
  }
  if (find === replace) throw new Error('repairScenario.bugMutation.replace 与 find 相同，无法构造逻辑故障。');
  return source.slice(0, first) + replace + source.slice(first + find.length);
}

function loadScenarioPlan(scenario) {
  if (scenario.plan && typeof scenario.plan === 'object') return scenario.plan;
  if (typeof scenario.planFile === 'string' && scenario.planFile.trim()) {
    return JSON.parse(fs.readFileSync(path.resolve(scenario.planFile), 'utf8'));
  }
  throw new Error('剧本缺少 plan 对象或有效的 planFile 路径。');
}

exports.applyMutation = applyMutation;

/** Injectable only for offline tests. Live mode loads the real project adapters. */
exports.runE2E = async function runE2E(cfg, opt, injected) {
  const lib = injected?.lib ?? require(opt.bundlePath);
  const port = injected?.port ?? lib.createDevuniCommandPort();
  const fsApi = injected?.fs ?? fs;
  const out = {
    startedAt: new Date().toISOString(),
    phase: opt.phase,
    only: opt.only ?? 'all',
    workspace: cfg.workspace,
    projectRoot: cfg.projectRoot,
    sourcePath: cfg.sourcePath,
    targetIp: cfg.targetIp,
    taskName: cfg.taskName,
    programName: cfg.programName,
    inspect: null,
    repairScenario: null,
    conflictScenario: null,
    restore: null,
    issues: [],
    error: null,
  };
  const save = () => {
    if (injected?.save) return injected.save(out);
    fsApi.writeFileSync(path.join(opt.outDir, 'report.json'), JSON.stringify(out, null, 2));
  };
  const issue = (severity, code, message, details = {}) => {
    out.issues.push({ severity, code, message, details });
    save();
  };

  async function compileAndSnapshot() {
    const compiled = await port.compileProject();
    if (!compiled?.succeeded) {
      throw new Error(`compileProject 失败：${compiled?.error || compiled?.resultLine || '未知原因'}`);
    }
    const snap = await port.inspectProject();
    return { compiled, snap };
  }

  save();
  try {
    const initialSnap = await port.inspectProject();
    if (!equalPath(initialSnap.workspaceFile, cfg.workspace)) {
      throw new Error(`当前工作区不匹配：期望 ${cfg.workspace}，实际 ${initialSnap.workspaceFile ?? 'null'}`);
    }
    const catalog = await lib.callDevuniVariableCommand(port, { action: 'catalog' });
    const taskBinding = (initialSnap.tasks ?? []).find(t => t.name === cfg.taskName);
    const planChecks = {};
    const checkExistingPlan = async (label, filePath) => {
      if (!filePath || !fsApi.existsSync(filePath)) return;
      const loaded = await lib.readDevuniTestPlan(filePath, [cfg.projectRoot]);
      planChecks[label] = {
        path: loaded.path,
        sha256: loaded.planSha256,
        ready: loaded.problems.length === 0,
        unsupported: loaded.unsupportedProblems,
        repairable: loaded.repairableProblems,
      };
    };
    await checkExistingPlan('existingPlan', cfg.existingPlan);
    await checkExistingPlan('repairPlanFile', cfg.repairScenario?.planFile);
    await checkExistingPlan('conflictPlanFile', cfg.conflictScenario?.planFile);

    out.inspect = {
      workspaceFile: initialSnap.workspaceFile,
      projectFingerprint: initialSnap.projectFingerprint,
      needsReload: initialSnap.needsReload,
      runtime: initialSnap.runtime,
      compile: initialSnap.compile,
      taskBinding: taskBinding ?? null,
      catalogState: catalog.state,
      catalogTasks: Array.isArray(catalog.data) ? catalog.data.map(t => t.taskName) : [],
      planChecks,
    };
    save();

    if (opt.phase === 'inspect') {
      out.finishedAt = new Date().toISOString();
      save();
      return out;
    }

    if (!taskBinding || !taskBinding.pouList?.some(p => upper(p) === upper(cfg.programName))) {
      throw new Error(`程序 ${cfg.programName} 未绑定到任务 ${cfg.taskName}`);
    }
    const matchingTasks = (initialSnap.tasks ?? []).filter(t => t.pouList?.some(p => upper(p) === upper(cfg.programName)));
    if (matchingTasks.length !== 1) {
      throw new Error(`程序 ${cfg.programName} 存在跨任务绑定，停止测试。`);
    }
    const periodMs = Number.isFinite(cfg.periodMs) ? cfg.periodMs : taskBinding.periodMs;
    if (!Number.isFinite(periodMs) || periodMs <= 0) {
      throw new Error(`无法确定任务 ${cfg.taskName} 的有效扫描周期。`);
    }

    const originalSource = fsApi.readFileSync(cfg.sourcePath, 'utf8');
    const tmpPlanPath = path.join(cfg.projectRoot, `_tmp_devuni_repair_e2e_${process.pid}_${Date.now()}.plc-test-plan.json`);
    const ctx = { workspaceRoots: [cfg.projectRoot], executeDeviceEffect: fn => fn() };
    let latestGoodSnap = null;

    try {
      // ============ SCENARIO 1: Repairable ST bug -> Round 1 repairable -> Round 2 passed ============
      if ((opt.only === 'all' || opt.only === 'repair') && cfg.repairScenario?.enabled !== false) {
        const plan1 = loadScenarioPlan(cfg.repairScenario);
        const buggySource = applyMutation(originalSource, cfg.repairScenario.bugMutation);
        fsApi.writeFileSync(tmpPlanPath, JSON.stringify(plan1, null, 2), 'utf8');
        const loaded1 = await lib.readDevuniTestPlan(tmpPlanPath, [cfg.projectRoot]);
        if (loaded1.problems.length) {
          throw new Error(`repairScenario 计划预检未通过：${loaded1.problems.join('；')}`);
        }

        fsApi.writeFileSync(cfg.sourcePath, buggySource, 'utf8');
        const { snap: snap1 } = await compileAndSnapshot();

        const loop1 = new lib.RuntimeTestRepairState([cfg.projectRoot], cfg.targetIp, {
          validation: 'validate_st_code',
          simulation: 'simulate_st_test_plan',
        });
        const input1 = { path: tmpPlanPath, taskName: cfg.taskName, targetIp: cfg.targetIp };
        const prep1a = await loop1.prepare(input1, port, ctx);
        const records1 = [
          rec('devuni_test_plan_prepare_cycle', prep1a),
          rec('validate_st_code', { validatedContentHash: sha1(buggySource) }),
          rec('simulate_st_test_plan', {
            state: 'unavailable',
            sourceSha1: sha1(buggySource),
            planSha256: loaded1.planSha256,
            periodMs,
            periodMatchesConfig: true,
          }),
          rec('devuni_compile', { projectFingerprint: snap1.projectFingerprint }),
        ];
        loop1.records = records1;
        const prep1b = await loop1.prepare(input1, port, ctx);
        if (prep1b.state !== 'ready_for_confirmation') {
          throw new Error(`Round 1 未就绪：${JSON.stringify(prep1b)}`);
        }

        const round1 = await loop1.cycle(prep1b.approval, port, ctx);
        records1.push(rec('devuni_test_plan_cycle', round1));
        out.repairScenario = {
          round1: {
            state: round1.state,
            nextAction: round1.nextAction,
            error: round1.error ?? null,
            failureCategory: round1.report?.failureCategory ?? null,
            repairEligible: round1.report?.repairEligible ?? null,
            cases: (round1.report?.cases ?? []).map(c => ({
              name: c.name,
              status: c.status,
              failureCategory: c.failureCategory ?? null,
              error: c.error ?? null,
              cleanupConfirmed: c.cleanupConfirmed ?? null,
              failedAssertions: (c.assertions ?? []).filter(a => !a.passed),
            })),
          },
          round2: null,
          passed: false,
        };
        save();

        const expectedR1 = cfg.repairScenario.expectedRound1State ?? 'repairable';
        if (round1.state !== expectedR1 || round1.nextAction !== 'repair_st') {
          issue('defect', 'round1_unexpected_state', `Round 1 期望 ${expectedR1}/repair_st，实际 ${round1.state}/${round1.nextAction}`, out.repairScenario.round1);
          throw new Error(`Round 1 期望 ${expectedR1}/repair_st，实际 ${round1.state}/${round1.nextAction}`);
        }

        // Round 2: restore fixed ST logic body, keeping frozen VAR header untouched.
        fsApi.writeFileSync(cfg.sourcePath, originalSource, 'utf8');
        const { snap: snap2 } = await compileAndSnapshot();
        latestGoodSnap = snap2;
        records1.push(
          rec('write_file', { path: cfg.sourcePath }),
          rec('validate_st_code', { validatedContentHash: sha1(originalSource) }),
          rec('simulate_st_test_plan', {
            state: 'unavailable',
            sourceSha1: sha1(originalSource),
            planSha256: loaded1.planSha256,
            periodMs,
            periodMatchesConfig: true,
          }),
          rec('devuni_compile', { projectFingerprint: snap2.projectFingerprint }),
        );
        loop1.records = records1;
        const prep2 = await loop1.prepare(input1, port, ctx);
        if (prep2.state !== 'ready_for_confirmation') {
          throw new Error(`Round 2 未就绪：${JSON.stringify(prep2)}`);
        }

        const round2 = await loop1.cycle(prep2.approval, port, ctx);
        const readbackSnap = await port.inspectProject();
        const fingerprintMatched =
          readbackSnap.projectFingerprint === prep2.approval.projectFingerprint &&
          readbackSnap.runtime?.deploymentFingerprint === prep2.approval.projectFingerprint;

        out.repairScenario.round2 = {
          state: round2.state,
          nextAction: round2.nextAction,
          error: round2.error ?? null,
          sourceDiff: prep2.approval.sourceDiff,
          cases: (round2.report?.cases ?? []).map(c => ({
            name: c.name,
            status: c.status,
            cleanupConfirmed: c.cleanupConfirmed ?? null,
            assertionCount: c.assertions?.length ?? 0,
            failedAssertions: (c.assertions ?? []).filter(a => !a.passed),
          })),
          readback: {
            runStatus: readbackSnap.runtime?.runStatus ?? null,
            connected: readbackSnap.runtime?.connected ?? null,
            projectFingerprint: readbackSnap.projectFingerprint ?? null,
            deploymentFingerprint: readbackSnap.runtime?.deploymentFingerprint ?? null,
            fingerprintMatched,
          },
        };
        out.repairScenario.passed = round2.state === 'passed' && fingerprintMatched;
        if (!out.repairScenario.passed) {
          issue('defect', 'round2_failed', `Round 2 未通过（state=${round2.state}, fingerprintMatched=${fingerprintMatched}）`, out.repairScenario.round2);
        }
        save();
      }

      // ============ SCENARIO 2: Conflicting plan -> real failure + host-verified plan_conflict -> blocked ============
      if ((opt.only === 'all' || opt.only === 'conflict') && cfg.conflictScenario?.enabled !== false) {
        const plan2 = loadScenarioPlan(cfg.conflictScenario);
        const ec = cfg.conflictScenario.expectedConflict;
        if (!ec?.reason || !ec?.requirementQuote || !ec?.failingCase) {
          throw new Error('conflictScenario.expectedConflict 需要 reason、requirementQuote 与 failingCase。');
        }
        if (!cfg.userRequirement || typeof cfg.userRequirement !== 'string') {
          throw new Error('启用 conflictScenario 时配置必须提供 userRequirement。');
        }

        fsApi.writeFileSync(cfg.sourcePath, originalSource, 'utf8');
        if (!latestGoodSnap) {
          latestGoodSnap = (await compileAndSnapshot()).snap;
        }
        fsApi.writeFileSync(tmpPlanPath, JSON.stringify(plan2, null, 2), 'utf8');
        const loaded2 = await lib.readDevuniTestPlan(tmpPlanPath, [cfg.projectRoot]);
        if (loaded2.problems.length) {
          throw new Error(`conflictScenario 计划预检未通过：${loaded2.problems.join('；')}`);
        }

        const loop2 = new lib.RuntimeTestRepairState([cfg.projectRoot], cfg.targetIp, {
          validation: 'validate_st_code',
          simulation: 'simulate_st_test_plan',
        });
        const input2 = { path: tmpPlanPath, taskName: cfg.taskName, targetIp: cfg.targetIp };
        const prepS2a = await loop2.prepare(input2, port, ctx);
        const records2 = [
          rec('devuni_test_plan_prepare_cycle', prepS2a),
          rec('validate_st_code', { validatedContentHash: sha1(originalSource) }),
          rec('simulate_st_test_plan', {
            state: 'unavailable',
            sourceSha1: sha1(originalSource),
            planSha256: loaded2.planSha256,
            periodMs,
            periodMatchesConfig: true,
          }),
          rec('devuni_compile', { projectFingerprint: latestGoodSnap.projectFingerprint }),
        ];
        loop2.records = records2;
        const prepS2b = await loop2.prepare(input2, port, ctx);
        if (prepS2b.state !== 'ready_for_confirmation') {
          throw new Error(`conflictScenario 未就绪：${JSON.stringify(prepS2b)}`);
        }

        const reviewer = new lib.StPlanConsistencyReview();
        let payloadPreview = null;
        const reviewFailure = async reviewInput => {
          const parsedPlan = lib.localSimTestPlanSchema.safeParse(JSON.parse(reviewInput.planJson));
          if (!parsedPlan.success) throw new Error('conflictScenario 计划结构投影失败');
          const reviewed = await reviewer.reviewFailure(
            {
              plan: parsedPlan.data,
              planJson: reviewInput.planJson,
              planPath: reviewInput.planPath,
              planSha256: reviewInput.planSha256,
              sourceSha1: reviewInput.sourceSha1,
              programName: reviewInput.programName,
              periodMs: reviewInput.periodMs,
              variables: reviewInput.variables,
            },
            {
              cfg: { apiKey: 'offline', model: 'offline' },
              lineageId: reviewInput.loopId,
              originalRequests: [cfg.userRequirement],
              confirmedParameters: '',
              classify: async payloadText => {
                const p = JSON.parse(payloadText);
                payloadPreview = {
                  evidenceSource: p.evidenceSource ?? null,
                  waitObservation: p.failureEvidence?.[0]?.waitFailure?.observation ?? null,
                };
                return {
                  verdict: 'plan_conflict',
                  confidence: typeof ec.confidence === 'number' ? ec.confidence : 0.95,
                  reason: ec.reason,
                  requirementQuote: ec.requirementQuote,
                  failingCase: ec.failingCase,
                  stepIndex: Number.isInteger(ec.stepIndex) ? ec.stepIndex : 0,
                  proposedCorrection: null,
                };
              },
            },
            reviewInput.evidence,
          );
          return {
            verdict: reviewed.verdict === 'consistent' ? 'inconclusive' : reviewed.verdict,
            confidence: reviewed.confidence,
            reason: reviewed.reason,
            requirementQuote: reviewed.requirementQuote,
            failingCase: reviewed.failingCase,
            stepIndex: reviewed.stepIndex,
            diagnostic: reviewed.diagnostic,
          };
        };

        const s2Round = await loop2.cycle(prepS2b.approval, port, { ...ctx, reviewFailure });
        const stAfterS2 = fsApi.readFileSync(cfg.sourcePath, 'utf8');
        const sourceUnchanged = stAfterS2 === originalSource;
        const passed =
          s2Round.state === 'blocked' &&
          s2Round.nextAction === 'report' &&
          s2Round.analysis?.verdict === 'plan_conflict' &&
          sourceUnchanged;

        out.conflictScenario = {
          state: s2Round.state,
          nextAction: s2Round.nextAction,
          error: s2Round.error ?? null,
          analysis: s2Round.analysis ?? null,
          failureCategory: s2Round.report?.failureCategory ?? null,
          caseError: s2Round.report?.cases?.[0]?.error ?? null,
          windowStats: s2Round.report?.cases?.[0]?.observation?.windows ?? null,
          payloadPreview,
          sourceUnchanged,
          passed,
        };
        if (!passed) {
          issue('defect', 'conflict_not_blocked', `conflictScenario 未按预期拦截（state=${s2Round.state}, verdict=${s2Round.analysis?.verdict}, sourceUnchanged=${sourceUnchanged}）`, out.conflictScenario);
        }
        save();
      }
    } finally {
      try { if (fsApi.existsSync(tmpPlanPath)) fsApi.unlinkSync(tmpPlanPath); } catch {}
      try { fsApi.writeFileSync(cfg.sourcePath, originalSource, 'utf8'); } catch {}
      let restoreDeploy = null;
      if (!opt.noRestoreDeploy) {
        try {
          const { snap: snapRestore } = await compileAndSnapshot();
          restoreDeploy = await lib.executeDevuniDeploy(
            {
              workspaceFile: snapRestore.workspaceFile,
              targetIp: cfg.targetIp,
              projectFingerprint: snapRestore.projectFingerprint,
              deployMode: 'temporary',
              allowDeinstall: true,
              allowStopRunning: true,
              runAfterDeploy: true,
            },
            port,
            { workspaceRoots: [cfg.projectRoot] },
          );
        } catch (e) {
          restoreDeploy = { reached: false, error: String(e?.message ?? e) };
        }
      }
      const snapFinal = await port.inspectProject().catch(() => null);
      const sourceRestored = fsApi.readFileSync(cfg.sourcePath, 'utf8') === originalSource;
      out.restore = {
        tempPlanRemoved: !fsApi.existsSync(tmpPlanPath),
        sourceRestored,
        redeploySkipped: !!opt.noRestoreDeploy,
        redeployReached: opt.noRestoreDeploy ? null : (restoreDeploy?.reached ?? false),
        redeployError: restoreDeploy?.error ?? null,
        runStatus: snapFinal?.runtime?.runStatus ?? null,
        connected: snapFinal?.runtime?.connected ?? null,
      };
      if (!sourceRestored || (!opt.noRestoreDeploy && !out.restore.redeployReached)) {
        issue('blocker', 'restore_incomplete', '收尾恢复未完全确认，请核对源码与设备运行状态。', out.restore);
      }
      save();
    }
  } catch (e) {
    out.error = String(e?.message ?? e);
    issue('blocker', 'e2e_aborted', out.error);
  } finally {
    out.finishedAt = new Date().toISOString();
    save();
  }
  return out;
};
