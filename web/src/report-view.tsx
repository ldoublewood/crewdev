import { useState } from 'react';
import { labels } from '../../src/engine/report/labels.js';
import type { Report } from './api.js';
import { useData } from './hooks.js';
import { ErrorText } from './ui.js';

const t = labels.zh;

export function ReportView({ report, taskId }: { report: Report; taskId: string }) {
  const { conclusion, criteria } = report;
  const commands = new Map(report.commands.map(c => [c.id, c]));
  const warnings = [
    ...report.automationFiles.map(file => ({ title: t.automation, detail: file })),
    ...report.weakenedTests.map(w => ({ title: t.weakenedTitle, detail: `${w.file}:${w.line} ${t.weakened[w.kind]}（${w.detail}）` })),
    ...report.defects.map(d => ({ title: `${t.defectsTitle}，${t.defectStatuses[d.status]}`, detail: `${d.file}:${d.line} ${d.summary}` })),
    ...report.tamperedFiles.map(file => ({ title: t.tampered, detail: file })),
    ...report.unknownCommits.map(c => ({ title: t.unknownCommits, detail: c.commit.slice(0, 10) })),
  ];
  return (
    <article className={`report verdict-${conclusion.verdict}`}>
      <h2>{t.verdicts[conclusion.verdict]}</h2>
      <p>{t.reasons[conclusion.reason]}</p>
      {warnings.length > 0 && <ul className="warnings">{warnings.map((w, i) => <li key={i}><strong>{w.title}</strong><br />{w.detail}</li>)}</ul>}

      <h3>{t.criteria}</h3>
      <ul className="results">
        {criteria.map(c => (
          <li key={c.criterionId}>
            <details>
              <summary><span className={`result result-${c.status}`}>{t.statuses[c.status]}</span><span>{c.description}</span></summary>
              <p>{t.basis}：{c.reason}</p>
              {c.notes && <p>{t.testerNotes}：{c.notes}</p>}
              {c.objection && <p>{t.objection}：{c.objection}</p>}
              {c.evidence.flatMap(id => commands.get(id) ?? []).map(command => (
                <div key={command.id}>
                  <pre className="command">{command.command}</pre>
                  <p className="hint">{command.id}，{t.exitCode} {command.exitCode ?? '-'}{command.recheckOf && `，${t.program}`}</p>
                  {(command.stdout || command.stderr) && <pre className="output">{[command.stdout, command.stderr].filter(Boolean).join('\n').slice(-4000)}</pre>}
                </div>
              ))}
            </details>
          </li>
        ))}
      </ul>

      <h3>{t.changes}</h3>
      <p className="hint">{t.changesNote}</p>
      {report.changes.map((change, i) => (
        <div key={i} className="change">
          <h4>{change.purpose}</h4>
          {change.explanation && <p>{change.explanation}</p>}
          <ul>{change.files.map(f => <li key={f.path}>{t.fileStatuses[f.status]} <code>{f.path}</code></li>)}</ul>
        </div>
      ))}
      {report.base !== report.head && <Patch taskId={taskId} />}

      {report.risks.length > 0 && <><h3>{t.risks}</h3><ul>{report.risks.map((r, i) => <li key={i}><code>{r.file}:{r.line}</code> {r.source === 'program' ? t.sensitive : `${r.reason}（${t.fromTester}）`}</li>)}</ul></>}
      <h3>{t.notVerified}</h3>
      <ul>
        {criteria.filter(c => c.status === 'unverified' || c.status === 'disputed').map(c => <li key={c.criterionId}>{c.description}：{c.reason}</li>)}
        {report.notVerified.map((text, i) => <li key={i}>{text}（{t.fromTester}）</li>)}
        <li>{t.alwaysUnverified.replace('第 2 节', '上面的证据')}</li>
      </ul>
    </article>
  );
}

const MAX_LINES = 3000;

function Patch({ taskId }: { taskId: string }) {
  const [open, setOpen] = useState(false);
  const path = `/api/tasks/${taskId}/patch`;
  const { data, error } = useData<string>(open ? path : undefined);
  const lines = data?.split('\n') ?? [];
  return (
    <div className="patch">
      <div className="actions">
        <button type="button" onClick={() => setOpen(!open)} aria-expanded={open}>{open ? '收起代码改动' : '查看代码改动'}</button>
        <a className="button" href={path} download={`${taskId}.patch`}>下载补丁</a>
      </div>
      {open && data && <pre className="diff">{lines.slice(0, MAX_LINES).map((line, i) => <span key={i} className={lineKind(line)}>{line}{'\n'}</span>)}</pre>}
      {open && lines.length > MAX_LINES && <p>只显示了前 {MAX_LINES} 行，完整内容请下载补丁。</p>}
      <ErrorText>{error}</ErrorText>
    </div>
  );
}

function lineKind(line: string): string | undefined {
  if (/^(diff |index |--- |\+\+\+ |new file|deleted file)/.test(line)) return 'meta';
  if (line.startsWith('@@')) return 'hunk';
  if (line.startsWith('+')) return 'added';
  if (line.startsWith('-')) return 'removed';
  return undefined;
}
