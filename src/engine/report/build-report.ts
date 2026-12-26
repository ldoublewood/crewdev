import type { CrewConfig, Role, TaskMode } from '../config/config.js';
import { ROLES } from '../config/config.js';
import { designSchemaFor, requirementsSchema, type Design, type Requirements } from '../documents/schemas.js';
import { evidenceProblem } from '../execution/command-policy.js';
import { sayIn } from '../language.js';
import type { FileChange, TaskRepository } from '../git/task-repository.js';
import { failuresOf } from '../workflow/crew-workflow.js';
import type { CheckedCriterion, CheckedDefect, CommandRecord, TaskStore } from '../store/task-store.js';
import { conclude, type Verdict, type VerdictReason } from '../verification/conclusion.js';
import { isTestFile } from '../verification/test-files.js';
import { findTestCommandChange, findWeakenedTests, type FileVersion, type Weakening } from '../verification/test-weakening.js';

/** 改动后值得人工看一眼的文件：依赖、构建、CI 和部署配置。 */
const SENSITIVE =
  /(^|\/)(package\.json|[^/]*lock[^/]*\.(json|ya?ml)|yarn\.lock|Cargo\.(toml|lock)|go\.(mod|sum)|requirements[^/]*\.txt|pyproject\.toml|setup\.py|Gemfile(\.lock)?|pom\.xml|build\.gradle(\.kts)?|Dockerfile|docker-compose[^/]*|Makefile|\.npmrc|\.env[^/]*|\.gitattributes|\.gitmodules)$|(^|\/)(\.github|\.gitlab-ci\.yml|\.circleci|\.husky)(\/|$)/;

/** 会被自动执行、能接触到密钥或线上环境的文件：CI、部署和 GitHub Actions。 */
const AUTOMATION =
  /(^|\/)(\.github\/(workflows|actions)|\.circleci|\.buildkite|\.husky|deploy|k8s|kubernetes|helm|terraform)\/|(^|\/)(\.gitlab-ci[^/]*\.ya?ml|\.travis\.yml|azure-pipelines[^/]*\.ya?ml|bitbucket-pipelines\.yml|Jenkinsfile|Dockerfile[^/]*|docker-compose[^/]*|deploy[^/]*\.(sh|js|ts|py|ya?ml)|vercel\.json|netlify\.toml|fly\.toml|Procfile|[^/]*\.tf)$/i;

export interface RoleUsage {
  role: Role;
  models: string[];
  calls: number;
  inputTokens: number;
  outputTokens: number;
  /** 有调用没有价格时为 null。 */
  cost: number | null;
  seconds: number;
}

export interface Report {
  taskId: string;
  request: string;
  mode: TaskMode;
  branch: string;
  base: string;
  head: string;
  conclusion: { verdict: Verdict; reason: VerdictReason; error?: string };
  /** objection 是工程师对标准的异议，未经核实。 */
  criteria: (CheckedCriterion & { description: string; objection?: string })[];
  /** 验收标准没有覆盖到的缺陷，只含最后一轮仍然存在的。 */
  defects: CheckedDefect[];
  weakenedTests: Weakening[];
  tamperedFiles: string[];
  /** 改动过的 CI、部署和自动化配置，合并后可能自动执行。 */
  automationFiles: string[];
  /** 按目的归类的改动。说明来自工程师，文件列表来自 Git。 */
  changes: { purpose: string; explanation: string; commit?: string; files: Pick<FileChange, 'status' | 'path'>[] }[];
  /** 不是由程序创建的提交，来源不明。 */
  unknownCommits: { commit: string; files: Pick<FileChange, 'status' | 'path'>[] }[];
  unfinishedTasks: { id: string; title: string }[];
  risks: { file: string; line: number; reason: string; source: 'program' | 'tester' }[];
  commands: CommandRecord[];
  notVerified: string[];
  usage: { roles: RoleUsage[]; totalTokens: number; totalCost: number | null; currency: string; reworks: number };
}

export interface ReportInput {
  store: TaskStore;
  worktree: TaskRepository;
  config: CrewConfig;
  /** 流程没有正常走完时的原因。 */
  error?: string;
}

export async function buildReport({ store, worktree, config, error }: ReportInput): Promise<Report> {
  const say = sayIn(config.language);
  const task = store.readTask();
  const { base, branch } = worktree.record;
  const head = await worktree.head();
  const requirements: Requirements | undefined =
    store.readGate('requirements').decision === 'approved' ? store.readDocument('requirements', requirementsSchema) : undefined;
  const design: Design | undefined =
    requirements && store.readGate('design').decision === 'approved' ? store.readDocument('design', designSchemaFor(requirements)) : undefined;

  const rounds = store.readRounds();
  const last = rounds.at(-1);
  // 只采用针对最终代码的结论。最后一轮没核对完时，之前几轮的结论已经过时。
  const criteria = (requirements?.acceptanceCriteria ?? []).map(({ id, description }) => {
    const checked = last?.checked?.find(c => c.criterionId === id);
    const objection = rounds.flatMap(r => r.fix?.disputes ?? []).findLast(d => d.criterionId === id)?.reason;
    return { description, objection, ...(checked ?? { criterionId: id, status: 'unverified' as const, reason: say('流程在验证完成之前停止', 'the flow stopped before verification finished'), evidence: [], notes: '' }) };
  });

  const defects = last?.defects ?? [];
  const weakenedTests = await detectWeakening(worktree, base, head, rounds.flatMap(r => r.testCommit ?? []));
  const tamperedFiles = [...new Set(rounds.flatMap(r => r.tampered ?? []))];
  const commits = await worktree.commits();
  const completed = store.readCompletedTasks();
  const filesOf = async (commit?: string) =>
    commit ? (await worktree.changedFiles(`${commit}^`, commit)).map(({ status, path }) => ({ status, path })) : [];

  const changes: Report['changes'] = [];
  for (const done of completed) {
    const title = design?.tasks.find(t => t.id === done.taskId)?.title ?? done.taskId;
    changes.push({ purpose: title, explanation: done.summary, commit: done.commit, files: await filesOf(done.commit) });
  }
  for (const { fix, testCommit, round, checked } of rounds) {
    if (fix) {
      const fixed = failuresOf(rounds[round - 1]!).map(f => f.criterionId);
      changes.push({ purpose: say(`返工 ${round}：${fixed.join('、')}`, `Rework ${round}: ${fixed.join(', ')}`), explanation: fix.summary, commit: fix.commit, files: await filesOf(fix.commit) });
    }
    if (testCommit) changes.push({ purpose: say('测试员新增测试', 'Tests added by the tester'), explanation: checked ? '' : say('尚未核对', 'Not checked yet'), commit: testCommit, files: await filesOf(testCommit) });
  }

  const known = new Set(changes.map(c => c.commit));
  const unknownCommits: Report['unknownCommits'] = [];
  for (const commit of commits.filter(c => !known.has(c))) unknownCommits.push({ commit, files: await filesOf(commit) });

  return {
    taskId: store.id,
    request: task.request,
    mode: task.mode,
    branch,
    base,
    head,
    conclusion: {
      ...conclude({ finished: error === undefined, criteria, confirmedDefects: defects.filter(d => d.status === 'confirmed').length, unconfirmedDefects: defects.filter(d => d.status === 'unconfirmed').length, weakenedTests: weakenedTests.length, tampered: tamperedFiles.length > 0, unknownCommits: unknownCommits.length, commits: commits.length }),
      ...(error === undefined ? {} : { error }),
    },
    criteria,
    defects,
    weakenedTests,
    tamperedFiles,
    automationFiles: (await worktree.changedFiles(base, head)).flatMap(f => [...new Set([f.oldPath, f.path])]).filter(path => AUTOMATION.test(path)),
    changes,
    unknownCommits,
    unfinishedTasks: (design?.tasks ?? []).filter(t => !completed.some(c => c.taskId === t.id)).map(({ id, title }) => ({ id, title })),
    risks: await collectRisks(worktree, base, head, last?.claims?.risks ?? []),
    commands: store.readCommands(),
    notVerified: last?.checked ? (last.claims?.notVerified ?? []) : [],
    usage: collectUsage(store, config, Math.max(0, rounds.filter(r => r.fix).length)),
  };
}

/** 已有测试与起点比较，测试员新增的测试与它提交时比较，都看最终版本。 */
async function detectWeakening(worktree: TaskRepository, base: string, head: string, testCommits: string[]): Promise<Weakening[]> {
  const found = new Map<string, Weakening>();
  for (const from of [base, ...testCommits]) {
    const versions: FileVersion[] = [];
    for (const { status, path, oldPath } of await worktree.changedFiles(from, head)) {
      if (status === 'added') continue;
      // 测试被移出测试目录后不会再运行，按删除处理。
      if (isTestFile(oldPath)) {
        const after = status === 'deleted' || !isTestFile(path) ? undefined : await worktree.fileAt(head, path);
        versions.push({ path: after === undefined ? oldPath : path, before: (await worktree.fileAt(from, oldPath)) ?? '', after });
      }
      if (/(^|\/)package\.json$/.test(oldPath)) {
        const change = { path, before: (await worktree.fileAt(from, oldPath)) ?? '', after: await worktree.fileAt(head, path) };
        for (const item of findTestCommandChange(change)) found.set(`${item.kind}:${item.file}`, item);
      }
    }
    for (const item of findWeakenedTests(versions)) found.set(`${item.kind}:${item.file}`, item);
  }
  return [...found.values()];
}

async function collectRisks(worktree: TaskRepository, base: string, head: string, claimed: { file: string; line: number; reason: string }[]): Promise<Report['risks']> {
  const risks: Report['risks'] = [];
  for (const { path, status } of await worktree.changedFiles(base, head)) {
    if (SENSITIVE.test(path)) risks.push({ file: path, line: 1, reason: `sensitive:${status}`, source: 'program' });
  }
  for (const risk of claimed) {
    // 测试员可能写错位置，指向不存在的行只会误导用户。
    const lines = (await worktree.fileAt(head, risk.file))?.split('\n').length ?? 0;
    if (risk.line <= lines) risks.push({ ...risk, source: 'tester' });
  }
  return risks;
}

function collectUsage(store: TaskStore, config: CrewConfig, reworks: number): Report['usage'] {
  const events = store.readEvents();
  const roles = ROLES.map((role): RoleUsage => {
    const usage: RoleUsage = { role, models: [], calls: 0, inputTokens: 0, outputTokens: 0, cost: 0, seconds: 0 };
    let started: number | undefined;
    for (const event of events) {
      if (event.type === 'usage' && event.role === role) {
        usage.calls += 1;
        usage.inputTokens += event.inputTokens;
        usage.outputTokens += event.outputTokens;
        usage.cost = usage.cost === null || event.cost === undefined ? null : usage.cost + event.cost;
        if (!usage.models.includes(event.model)) usage.models.push(event.model);
      } else if (event.type === 'role_started' && event.role === role) {
        // 等待用户后恢复时会再次出现，仍算同一次工作。
        started ??= Date.parse(event.at);
      } else if (event.type === 'role_finished' && event.role === role && started !== undefined) {
        usage.seconds += (Date.parse(event.at) - started) / 1000;
        started = undefined;
      }
    }
    return usage;
  });
  const { tokens, cost } = store.totals();
  return { roles, totalTokens: tokens, totalCost: cost ?? null, currency: config.pricing.currency, reworks };
}

/** 报告里标注哪些命令的退出码不足以说明问题。 */
export function isWeakEvidence(command: string): boolean {
  return evidenceProblem(command) !== undefined;
}
