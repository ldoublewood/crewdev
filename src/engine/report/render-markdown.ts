import { stripVTControlCharacters } from 'node:util';
import type { CrewConfig } from '../config/config.js';
import type { CommandRecord } from '../store/task-store.js';
import { isWeakEvidence, type Report } from './build-report.js';
import { labels } from './labels.js';

const MAX_OUTPUT_LINES = 20;
const MAX_OUTPUT_CHARS = 2000;

export function renderMarkdown(report: Report, language: CrewConfig['language']): string {
  const t = labels[language];
  const { conclusion, usage } = report;
  const out: string[] = [];
  const section = (title: string, lines: string[]) => out.push(`## ${title}`, '', ...(lines.length ? lines : [t.none]), '');

  out.push(`# ${t.title}`, '', `- ${t.task}：${report.taskId}`, `- ${t.request}：${inline(report.request)}`, `- ${t.mode}：${t.modes[report.mode]}`);
  out.push(`- ${t.branch}：${code(report.branch)}（${report.base.slice(0, 10)} → ${report.head.slice(0, 10)}）`, '');

  out.push(`## 1. ${t.conclusion}`, '', `**${t.verdicts[conclusion.verdict]}**：${t.reasons[conclusion.reason]}`, '');
  if (conclusion.error) out.push(`${t.stoppedBecause}：${inline(conclusion.error)}`, '');
  if (report.weakenedTests.length > 0) {
    out.push(`> **⚠ ${t.weakenedTitle}**`, '>');
    for (const w of report.weakenedTests) out.push(`> - ${code(`${w.file}:${w.line}`)} ${t.weakened[w.kind]}（${inline(w.detail)}）`);
    out.push('');
  }
  const disputed = report.criteria.filter(c => c.status === 'disputed');
  if (disputed.length > 0) {
    out.push(`> **⚠ ${t.disputedTitle}**`, '>');
    for (const c of disputed) out.push(`> - **${c.criterionId}** ${inline(c.description)}`, `>   - ${t.testerNotes}：${inline(c.notes)}`);
    out.push('');
  }
  if (report.defects.length > 0) {
    out.push(`> **⚠ ${t.defectsTitle}**`, '>');
    for (const d of report.defects) out.push(`> - **${d.id}** ${t.defectStatuses[d.status]} ${code(`${d.file}:${d.line}`)} ${inline(d.summary)}`);
    out.push('');
  }
  if (report.tamperedFiles.length > 0) out.push(`> **⚠ ${t.tampered}**：${report.tamperedFiles.map(code).join('、')}`, '');

  if (report.automationFiles.length > 0) out.push(`> **⚠ ${t.automation}**：${report.automationFiles.map(code).join('、')}`, '');

  if (report.unknownCommits.length > 0) {
    out.push(`> **⚠ ${t.unknownCommits}**`, '>');
    for (const { commit, files } of report.unknownCommits) out.push(`> - ${code(commit.slice(0, 10))}：${files.map(f => code(f.path)).join('、')}`);
    out.push('');
  }

  const byId = new Map(report.commands.map(c => [c.id, c]));
  /** 同一条命令可能支持多条标准，只完整显示一次。 */
  const shown = new Set<string>();
  const evidence = (id: string) => {
    const record = byId.get(id);
    if (!record) return [];
    if (shown.has(id)) return [`${id}：${t.seeAbove}`, ''];
    shown.add(id);
    return renderCommand(record, t);
  };
  section(`2. ${t.criteria}`, [
    `| ${t.criterion} | ${t.result} | ${t.basis} |`,
    '|---|---|---|',
    ...report.criteria.map(c => `| **${c.criterionId}** ${cell(shorten(c.description))} | ${t.statuses[c.status]} | ${cell(c.reason)} |`),
    '',
    ...report.criteria.flatMap(c => [
      `### ${c.criterionId}：${t.statuses[c.status]}`,
      '',
      inline(c.description),
      '',
      ...(c.notes ? [`${t.testerNotes}：${inline(c.notes)}`, ''] : []),
      ...(c.objection ? [`${t.objection}：${inline(c.objection)}`, ''] : []),
      ...c.evidence.flatMap(evidence),
    ]),
    ...report.defects.flatMap(d => [`### ${d.id}：${t.defectStatuses[d.status]}`, '', inline(d.summary), '', inline(d.reason), '', ...d.evidence.flatMap(evidence)]),
  ]);

  section(`3. ${t.changes}`, [
    t.changesNote,
    '',
    ...report.changes.flatMap(change => [
      `### ${inline(change.purpose)}`,
      '',
      ...(change.explanation ? [inline(change.explanation), ''] : []),
      ...change.files.map(f => `- ${t.fileStatuses[f.status]} ${code(f.path)}`),
      ...(change.commit ? [`- ${t.commit}：${change.commit.slice(0, 10)}`] : [`- ${t.noCommit}`]),
      '',
    ]),
    ...(report.unfinishedTasks.length ? [`**${t.unfinished}**`, '', ...report.unfinishedTasks.map(x => `- ${x.id} ${inline(x.title)}`)] : []),
  ]);

  section(
    `4. ${t.risks}`,
    report.risks.map(r => {
      const reason = r.source === 'program' ? t.sensitive : `${inline(r.reason)}（${t.fromTester}）`;
      return `- ${code(`${r.file}:${r.line}`)} ${reason}`;
    }),
  );

  section(`5. ${t.commands}`, [
    t.commandsNote,
    '',
    `| ${t.id} | ${t.role} | ${t.command} | ${t.exitCode} |`,
    '|---|---|---|---|',
    ...report.commands.map(c => {
      const who = c.recheckOf ? `${t.program}（${t.recheckOf} ${c.recheckOf}）` : t.roles[c.role];
      const exit = c.outcome === 'executed' ? `${c.exitCode}${c.timedOut ? ` ${t.timedOut}` : ''}${c.exitCode === 0 && isWeakEvidence(c.command) ? ' ※' : ''}` : t.outcomes[c.outcome];
      return `| ${c.id} | ${who} | ${cell(code(shorten(c.command)))} | ${exit} |`;
    }),
    '',
    `※ ${t.weakEvidence}`,
  ]);

  section(`6. ${t.notVerified}`, [
    ...report.criteria.filter(c => c.status === 'unverified' || c.status === 'disputed').map(c => `- **${c.criterionId}** ${inline(c.description)}：${inline(c.reason)}`),
    ...report.notVerified.map(text => `- ${inline(text)}（${t.fromTester}）`),
    `- ${t.alwaysUnverified}`,
  ]);

  const money = (cost: number | null) => (cost === null ? t.unknown : `${cost.toFixed(4)} ${usage.currency}`);
  section(`7. ${t.usage}`, [
    `| ${t.role} | ${t.model} | ${t.calls} | ${t.inputTokens} | ${t.outputTokens} | ${t.cost} | ${t.seconds} |`,
    '|---|---|---|---|---|---|---|',
    ...usage.roles.filter(r => r.calls > 0).map(r => `| ${t.roles[r.role]} | ${r.models.join(', ')} | ${r.calls} | ${r.inputTokens} | ${r.outputTokens} | ${money(r.cost)} | ${r.seconds.toFixed(0)} |`),
    '',
    `${t.total}：${usage.totalTokens} token，${money(usage.totalCost)}。${t.reworks}：${usage.reworks}。`,
  ]);
  return `${out.join('\n').trimEnd()}\n`;
}

/** 合并请求的标题和说明。内容会公开显示在 GitHub 上，所以不含命令输出，也不能让模型写的文字通知到别人。 */
export function renderSummary(report: Report, title: string, language: CrewConfig['language']): { title: string; body: string } {
  const t = labels[language];
  const warnings = [
    ...report.weakenedTests.map(w => `${t.weakenedTitle}：${code(`${w.file}:${w.line}`)} ${t.weakened[w.kind]}`),
    ...report.defects.map(d => `${t.defectsTitle}：${t.defectStatuses[d.status]} ${code(`${d.file}:${d.line}`)} ${inline(d.summary)}`),
    ...(report.tamperedFiles.length > 0 ? [`${t.tampered}：${report.tamperedFiles.map(code).join('、')}`] : []),
    ...(report.automationFiles.length > 0 ? [`${t.automation}：${report.automationFiles.map(code).join('、')}`] : []),
  ];
  const body = [
    t.summaryNote(report.taskId),
    '',
    `**${t.verdicts[report.conclusion.verdict]}**：${t.reasons[report.conclusion.reason]}`,
    '',
    ...(warnings.length > 0 ? [...warnings.map(w => `- ⚠ ${w}`), ''] : []),
    `| ${t.criterion} | ${t.result} |`,
    '|---|---|',
    ...report.criteria.map(c => `| **${c.criterionId}** ${inline(c.description)} | ${t.statuses[c.status]} |`),
    '',
    `### ${t.changes}`,
    '',
    ...report.changes.filter(c => c.commit).map(c => `- ${inline(c.purpose)}${c.explanation ? `：${inline(c.explanation)}` : ''}`),
  ].join('\n');
  return { title: silence(plain(title).replace(/\s+/g, ' ').trim()).slice(0, 200), body: silence(body).slice(0, 60_000) };
}

/** 在 @ 和 # 后面插入看不见的字符：GitHub 不会再通知别人，也不会关联或关闭其他问题。 */
function silence(text: string): string {
  return text.replace(/@(?=[\w-])/g, '@\u200b').replace(/#(?=\d)/g, '#\u200b').replace(/\b(GH-)(?=\d)/gi, '$1\u200b');
}

function renderCommand(c: CommandRecord, t: (typeof labels)['zh']): string[] {
  const output = tail([c.stdout, c.stderr].filter(Boolean).join('\n'));
  const source = c.recheckOf ? `${t.program}，${t.recheckOf} ${c.recheckOf}` : t.roles[c.role];
  return [`${c.id}（${source}），${t.exitCode} ${c.exitCode ?? '-'}：`, '', fenced(c.command, 'sh'), '', ...(output ? [`${t.keyOutput}：`, '', fenced(output), ''] : [`${t.noOutput}`, ''])];
}

/** 结果和错误通常在输出末尾。 */
function tail(text: string): string {
  const lines = plain(text).trim().split('\n');
  const kept = lines.slice(-MAX_OUTPUT_LINES).join('\n').slice(-MAX_OUTPUT_CHARS);
  return kept.length < plain(text).trim().length ? `……\n${kept}` : kept;
}

function shorten(text: string): string {
  const flat = plain(text).replace(/\s+/g, ' ');
  return flat.length > 80 ? `${flat.slice(0, 80)}…` : flat;
}

function plain(text: string): string {
  return stripVTControlCharacters(text).replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, '');
}

/** 模型写的内容不可信：压成一行并转义，避免伪造标题、表格或结论。 */
function inline(text: string): string {
  return plain(text).replace(/\s+/g, ' ').trim().replace(/[\\`*<>[\]|#]/g, '\\$&');
}

function cell(text: string): string {
  return text.startsWith('`') ? text.replaceAll('|', '\\|') : inline(text);
}

/** 围栏比内容里最长的反引号更长，内容就无法提前结束代码块。 */
function fence(text: string, min: number): string {
  return '`'.repeat(Math.max(min, ...[...text.matchAll(/`+/g)].map(m => m[0].length + 1)));
}

function code(text: string): string {
  const flat = plain(text).replace(/\s+/g, ' ');
  const mark = fence(flat, 1);
  return mark.length > 1 ? `${mark} ${flat} ${mark}` : `\`${flat}\``;
}

function fenced(text: string, language = ''): string {
  const body = plain(text);
  const mark = fence(body, 3);
  return `${mark}${language}\n${body}\n${mark}`;
}
