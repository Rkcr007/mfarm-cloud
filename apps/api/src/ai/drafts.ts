import type { PoolClient } from 'pg';
import { withTenant } from '../db.ts';
import { approvalOutcomes } from '../metrics.ts';
import { byEvidence, evidenceRank, groupFindings, type Groupable } from './findings.ts';
import type { StepSignals } from './signals.ts';
import { enqueue } from '../integrations/outbox.ts';
import { CREATE_ISSUE, type CreateIssuePayload } from '../integrations/linear.ts';

/**
 * BUG DRAFTS (ADR-0060 §1 and §8, migration 087, AI Explore E5.2, MFarm Arc P1-6).
 *
 * When an exploration ends, its findings are grouped with the drafts its app already has, by the
 * same rule the run page groups findings across personas (`groupFindings`: one screen and a rare
 * title word in common). A finding in a group that already has a draft JOINS it: the draft counts
 * one more occurrence and is not drafted again. A group with no draft becomes a draft only when one
 * of its findings has evidence; a `none` finding never becomes a draft on its own.
 *
 * Each new draft waits in the approval queue, the one an agent's risky actions wait in (kind
 * `bug`). Approving it files nothing yet: no tracker is connected, and filing will go through the
 * outbox (ADR-0059). Its Markdown (`draftMarkdown`) is what would be filed, and can be copied. A
 * rejection must say why: the reasons are the eval set (D-18). Nobody deciding in two weeks leaves it
 * unfiled; if the same problem is found again after that, it is asked about again.
 */

export const DEFAULT_BUG_APPROVAL_HOURS = 14 * 24;

/** How long a person has to decide a drafted bug (`MFARM_BUG_APPROVAL_HOURS`). Tests wind it down. */
export function bugApprovalMs(env: NodeJS.ProcessEnv = process.env): number {
  const h = Number(env.MFARM_BUG_APPROVAL_HOURS);
  return (Number.isFinite(h) && h > 0 ? h : DEFAULT_BUG_APPROVAL_HOURS) * 3_600_000;
}

/** At most this many of an app's drafts are compared with a run's new findings. */
const COMPARED = 500;

/** One finding standing for each draft the app has: compare one per draft, never every repeat. */
export interface DraftedFinding { findingId: string; draftId: string; title: string; screen: string | null }
export interface FreshFinding { id: string; title: string; screen: string | null; evidence: string; severity: string }

export interface DraftPlan {
  /** New findings that join a draft the app already has. */
  attach: Array<{ findingId: string; draftId: string }>;
  /** New drafts: the finding each is written from, and every new finding in it. */
  create: Array<{ lead: string; members: string[] }>;
}

/**
 * Which new findings join which draft, and which groups become drafts. No database, no model.
 * `existing` is in the order the drafts were made, so a group that touches two drafts joins the older.
 */
export function planDrafts(existing: readonly DraftedFinding[], fresh: readonly FreshFinding[]): DraftPlan {
  const draftOf = new Map(existing.map((e) => [e.findingId, e.draftId]));
  const freshById = new Map(fresh.map((f) => [f.id, f]));
  const all: Groupable[] = [
    ...existing.map((e) => ({ id: e.findingId, title: e.title, screen: e.screen })),
    ...fresh.map((f) => ({ id: f.id, title: f.title, screen: f.screen })),
  ];
  const plan: DraftPlan = { attach: [], create: [] };
  for (const g of groupFindings(all)) {
    const news = g.members.map((id) => freshById.get(id)).filter((f): f is FreshFinding => !!f);
    if (!news.length) continue;
    const draft = g.members.map((id) => draftOf.get(id)).find((d): d is string => !!d);
    if (draft) {
      for (const f of news) plan.attach.push({ findingId: f.id, draftId: draft });
      continue;
    }
    const evidenced = news.filter((f) => f.evidence !== 'none');
    if (!evidenced.length) continue;
    const lead = [...evidenced].sort(byEvidence)[0]!;
    plan.create.push({ lead: lead.id, members: news.map((f) => f.id) });
  }
  return plan;
}

const better = (a: string, b: string) => (evidenceRank(b) < evidenceRank(a) ? b : a);

/**
 * Draft one ended run's findings. Run before the run reads as ended (as the cross-persona checks
 * are), and best effort: a draft that could not be written never fails the run.
 * One app's drafting is serialised, so two runs ending together cannot both draft the same problem.
 */
export async function draftRun(orgId: string, runId: string, env: NodeJS.ProcessEnv = process.env): Promise<{ created: number; attached: number; asked: number }> {
  const ms = bugApprovalMs(env);
  const out = await withTenant(orgId, async (c) => {
    const app = (await c.query<{ package_name: string }>(
      `SELECT b.package_name FROM ai_findings f JOIN app_builds b ON b.id = f.app_build_id
        WHERE f.ai_run_id = $1 LIMIT 1`, [runId])).rows[0]?.package_name;
    if (!app) return { created: 0, attached: 0, asked: 0 };
    await c.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 87))', [`${orgId}/${app}`]);

    const fresh = (await c.query<FreshFinding & { created_at: Date }>(
      `SELECT f.id, f.title, f.screen, f.evidence, f.severity, f.created_at FROM ai_findings f
        WHERE f.ai_run_id = $1 AND NOT EXISTS (SELECT 1 FROM bug_draft_findings x WHERE x.finding_id = f.id)
        ORDER BY f.step_n`, [runId])).rows;
    if (!fresh.length) return { created: 0, attached: 0, asked: 0 };
    // ONE FINDING PER DRAFT: its lead, or its newest if the lead's run is gone. A word is "rare" among
    // the findings compared, so comparing every repeat made a problem's own words common: its third
    // occurrence no longer matched the first two, and was drafted again.
    const existing = (await c.query<{ finding_id: string; draft_id: string; title: string; screen: string | null }>(
      `SELECT * FROM (
         SELECT DISTINCT ON (d.id) x.finding_id, x.draft_id, f.title, f.screen, d.first_seen_at
           FROM bug_drafts d JOIN bug_draft_findings x ON x.draft_id = d.id JOIN ai_findings f ON f.id = x.finding_id
          WHERE d.app_package = $1
          ORDER BY d.id, (f.id = d.lead_finding_id) DESC, x.added_at DESC) one
        ORDER BY first_seen_at LIMIT ${COMPARED}`, [app])).rows
      .map((r) => ({ findingId: r.finding_id, draftId: r.draft_id, title: r.title, screen: r.screen }));

    const plan = planDrafts(existing, fresh);
    const byId = new Map(fresh.map((f) => [f.id, f]));
    let asked = 0;

    const ask = async (draftId: string, leadId: string) => {
      const f = (await c.query<{ title: string; severity: string; evidence: string; evidence_detail: string; expected: string; actual: string;
        step_n: number; ai_run_id: string; persona_name: string | null }>(
        `SELECT title, severity, evidence, evidence_detail, expected, actual, step_n, ai_run_id, persona_name
           FROM ai_findings WHERE id = $1`, [leadId])).rows[0]!;
      await c.query(
        `INSERT INTO approvals (org_id, kind, bug_draft_id, rule, request, deadline)
         VALUES ($1, 'bug', $2, $3, $4, now() + make_interval(secs => $5::double precision / 1000))`,
        [orgId, draftId, `finding:${f.evidence}`, JSON.stringify({
          title: f.title, severity: f.severity, evidence: f.evidence, evidenceDetail: f.evidence_detail,
          expected: f.expected, actual: f.actual, persona: f.persona_name, runId: f.ai_run_id, step: f.step_n, app,
        }), ms]);
      asked++;
    };

    for (const d of plan.create) {
      const lead = byId.get(d.lead)!;
      const evidence = d.members.map((id) => byId.get(id)!.evidence).filter((e) => e !== 'none').reduce(better);
      const id = (await c.query<{ id: string }>(
        `INSERT INTO bug_drafts (org_id, app_package, lead_finding_id, title, severity, evidence, occurrences)
         VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`,
        [orgId, app, lead.id, lead.title, lead.severity, evidence, d.members.length])).rows[0]!.id;
      for (const m of d.members) {
        await c.query('INSERT INTO bug_draft_findings (draft_id, finding_id, org_id) VALUES ($1, $2, $3)', [id, m, orgId]);
      }
      await ask(id, lead.id);
    }

    const joined = new Map<string, string[]>();
    for (const a of plan.attach) joined.set(a.draftId, [...(joined.get(a.draftId) ?? []), a.findingId]);
    for (const [draftId, ids] of joined) {
      for (const m of ids) {
        await c.query('INSERT INTO bug_draft_findings (draft_id, finding_id, org_id) VALUES ($1, $2, $3)', [draftId, m, orgId]);
      }
      const bestNew = ids.map((id) => byId.get(id)!.evidence).filter((e) => e !== 'none');
      await c.query(
        `UPDATE bug_drafts SET occurrences = occurrences + $2, last_seen_at = now(),
                evidence = CASE WHEN $3::text IS NOT NULL AND array_position($4::text[], $3) < array_position($4::text[], evidence)
                                THEN $3 ELSE evidence END
          WHERE id = $1`,
        [draftId, ids.length, bestNew.length ? bestNew.reduce(better) : null, EVIDENCE_ORDER]);
      // Found again after nobody decided in time: it is asked about again. Approved or rejected stands.
      const last = await latestApprovalState(c, draftId);
      if (last === 'expired' || last === 'withdrawn') {
        const lead = (await c.query<{ lead_finding_id: string | null }>('SELECT lead_finding_id FROM bug_drafts WHERE id = $1', [draftId])).rows[0];
        await ask(draftId, lead?.lead_finding_id ?? ids[0]!);
      }
    }
    return { created: plan.create.length, attached: plan.attach.length, asked };
  });
  return out;
}

/** Best first, as `findings.ts` ranks evidence. */
const EVIDENCE_ORDER = ['crash', 'stuck', 'measured', 'text_found', 'screenshot'];

type Q = PoolClient;
type StepSignalsRow = Pick<StepSignals, 'crash' | 'fault' | 'frozen' | 'a11y'>;

async function latestApprovalState(c: Q, draftId: string): Promise<string | null> {
  // A pending bug whose deadline passed is expired: say so on the row before reading it.
  await expireDueBugs(c, draftId);
  return (await c.query<{ state: string }>(
    'SELECT state FROM approvals WHERE bug_draft_id = $1 ORDER BY asked_at DESC LIMIT 1', [draftId])).rows[0]?.state ?? null;
}

/**
 * A drafted bug nobody decided by its deadline is not filed (ADR-0060 §8). Nothing waits on it, so it
 * is marked when it is next read rather than by a loop.
 */
export async function expireDueBugs(c: Q, draftId?: string): Promise<void> {
  const r = await c.query<{ id: string }>(
    `UPDATE approvals SET state = 'expired', decided_at = now()
      WHERE kind = 'bug' AND state = 'pending' AND deadline <= now() AND ($1::uuid IS NULL OR bug_draft_id = $1)
      RETURNING id`, [draftId ?? null]);
  for (let i = 0; i < r.rows.length; i++) approvalOutcomes.inc({ kind: 'bug', outcome: 'expired' });
}

/* ------------------------------------------------------------------------------------- reading */

export interface DraftSummary {
  id: string; app: string; title: string; severity: string; evidence: string; occurrences: number;
  firstSeenAt: string; lastSeenAt: string;
  /** A person's answer (088, Arc P2-1): true, people already knew it; false, new to us; null, nobody said. */
  alreadyKnown: boolean | null;
  approval: { id: string; state: string; deadline: string; decidedByEmail: string | null; decidedAt: string | null; reason: string | null } | null;
}

const SUMMARY = `d.id, d.app_package, d.title, d.severity, d.evidence, d.occurrences, d.first_seen_at, d.last_seen_at, d.already_known,
  a.id AS approval_id, a.state, a.deadline, a.decided_by_email, a.decided_at, a.reason`;
const LATEST = `LEFT JOIN LATERAL (SELECT * FROM approvals x WHERE x.bug_draft_id = d.id ORDER BY x.asked_at DESC LIMIT 1) a ON true`;

interface SummaryRow {
  id: string; app_package: string; title: string; severity: string; evidence: string; occurrences: number;
  first_seen_at: Date; last_seen_at: Date; already_known: boolean | null; approval_id: string | null; state: string | null; deadline: Date | null;
  decided_by_email: string | null; decided_at: Date | null; reason: string | null;
}

const summaryOf = (r: SummaryRow): DraftSummary => ({
  id: r.id, app: r.app_package, title: r.title, severity: r.severity, evidence: r.evidence, occurrences: r.occurrences,
  firstSeenAt: r.first_seen_at.toISOString(), lastSeenAt: r.last_seen_at.toISOString(), alreadyKnown: r.already_known,
  approval: r.approval_id ? {
    id: r.approval_id, state: r.state!, deadline: r.deadline!.toISOString(), decidedByEmail: r.decided_by_email,
    decidedAt: r.decided_at?.toISOString() ?? null, reason: r.reason,
  } : null,
});

export async function listDrafts(orgId: string, o: { app?: string; limit?: number } = {}): Promise<DraftSummary[]> {
  return withTenant(orgId, async (c) => {
    await expireDueBugs(c);
    const r = await c.query<SummaryRow>(
      `SELECT ${SUMMARY} FROM bug_drafts d ${LATEST}
        WHERE ($1::text IS NULL OR d.app_package = $1) ORDER BY d.last_seen_at DESC LIMIT $2`,
      [o.app ?? null, Math.min(Math.max(o.limit ?? 50, 1), 200)]);
    return r.rows.map(summaryOf);
  });
}

export interface DraftStep { n: number; words: string }

/**
 * What the farm kept that backs a draft (P1-6, #304): the run's recording and system log, and what
 * code measured on the step that found it. The accessibility check's own list, not the screen's whole
 * tree: the names and sizes of the controls it found, enough to find them on the screenshot.
 */
export interface DraftEvidence {
  sessionId: string | null;
  recording: { id: string; url: string; sizeBytes: number } | null;
  log: { id: string; url: string; sizeBytes: number } | null;
  crash: string | null;
  fault: { exception: string; at: string | null } | null;
  frozenMs: number | null;
  a11y: { unit: string; min: number; unnamed: Array<string | null>; small: Array<{ name: string | null; w: number; h: number }> } | null;
}

/** At most this many controls of each accessibility kind are listed on a draft. */
const A11Y_LISTED = 8;
export interface DraftDetail extends DraftSummary {
  lead: {
    findingId: string; runId: string; step: number; persona: string | null; expected: string; actual: string;
    evidenceDetail: string; build: string | null; device: string | null; screenshotUrl: string | null;
  } | null;
  /**
   * A draft from a diagnosed failure (ADR-0065): what failed, and the model's account of why, labelled
   * as the model's. Null for a draft from an exploration's findings.
   */
  diagnosis: {
    id: string; sessionId: string; runId: string | null; test: string | null; failure: string | null; summary: string;
    evidence: string[]; suggestedFix: string | null; model: string; build: string | null; device: string | null;
  } | null;
  steps: DraftStep[];
  /** What the farm kept that backs it. (`evidence` is the grade, from DraftSummary.) */
  kept: DraftEvidence;
  /** Its filing in a tracker, once approved with one connected. Null: nothing was asked of a tracker. */
  filed: DraftFiling | null;
  seen: Array<{ findingId: string; runId: string; persona: string | null; build: string | null; at: string }>;
  markdown: string;
}

/** Where a step went, in a reader's words. Steps that are not moves (a report, a note) are left out. */
export function stepLine(action: { tool?: string; input?: Record<string, unknown>; target?: { text?: string | null; label?: string | null; id?: string | null } | null } | null): string | null {
  if (!action?.tool) return null;
  if (NOT_A_MOVE.has(action.tool)) return null;
  const t = action.target;
  const name = t ? t.text || t.label || t.id || null : null;
  const i = action.input ?? {};
  const q = (s: unknown) => `“${String(s).slice(0, 80)}”`;
  switch (action.tool) {
    case 'tap_element': return name ? `Tap ${q(name)}` : 'Tap an element';
    case 'tap_point': return name ? `Tap ${q(name)}` : `Tap at (${i.x}, ${i.y})`;
    case 'type_text': return `Type ${q(i.text ?? '')}${name ? ` into ${q(name)}` : ''}`;
    case 'scroll': return `Scroll ${i.direction ?? ''}`.trim();
    case 'press_key': return `Press ${i.key ?? 'a key'}`;
    case 'launch_app': return 'Open the app';
    case 'wait': return 'Wait for the screen to settle';
    case 'fill_form': return 'Fill in the form';
    default: return action.tool.replace(/_/g, ' ');
  }
}

const NOT_A_MOVE = new Set(['report_issue', 'end_exploration', 'finish', 'replay_stopped', 'record_try', 'note']);

export async function readDraft(orgId: string, id: string): Promise<DraftDetail | null> {
  return withTenant(orgId, (c) => readDraftOn(c, id));
}

async function readDraftOn(c: Q, id: string): Promise<DraftDetail | null> {
  {
    await expireDueBugs(c, id);
    const d = (await c.query<SummaryRow & { lead_finding_id: string | null; lead_diagnosis_id: string | null }>(
      `SELECT ${SUMMARY}, d.lead_finding_id, d.lead_diagnosis_id FROM bug_drafts d ${LATEST} WHERE d.id = $1`, [id])).rows[0];
    if (!d) return null;
    const diag = d.lead_diagnosis_id ? (await c.query<{
      id: string; session_id: string; summary: string; evidence: string[] | null; suggested_fix: string | null; model: string;
      run_id: string | null; test_name: string | null; failed_name: string | null; failure: string | null; version: string | null; device: string | null;
    }>(
      `SELECT g.id, g.session_id, g.summary, g.evidence, g.suggested_fix, g.model,
              r.id AS run_id, t.name AS test_name,
              (SELECT name FROM test_results WHERE session_id = g.session_id AND status = 'failed' ORDER BY reported_at LIMIT 1) AS failed_name,
              (SELECT failure FROM test_results WHERE session_id = g.session_id AND status = 'failed' ORDER BY reported_at LIMIT 1) AS failure,
              coalesce(b.version_name, b.version_code::text) AS version,
              (SELECT dv.model FROM devices dv WHERE dv.id = s.device_id) AS device
         FROM ai_diagnoses g JOIN sessions s ON s.id = g.session_id LEFT JOIN app_builds b ON b.id = s.app_build_id
         LEFT JOIN LATERAL (SELECT id, ai_test_id FROM ai_runs WHERE session_id = g.session_id ORDER BY created_at DESC LIMIT 1) r ON true
         LEFT JOIN ai_tests t ON t.id = r.ai_test_id
        WHERE g.id = $1`, [d.lead_diagnosis_id])).rows[0] : undefined;
    const lead = d.lead_finding_id ? (await c.query<{
      id: string; ai_run_id: string; step_n: number; persona_name: string | null; expected: string; actual: string; evidence_detail: string;
      version: string | null; device: string | null; has_shot: boolean; session_id: string | null; signals: StepSignalsRow | null;
    }>(
      `SELECT f.id, f.ai_run_id, f.step_n, f.persona_name, f.expected, f.actual, f.evidence_detail, r.session_id,
              (SELECT st.signals FROM ai_steps st WHERE st.ai_run_id = f.ai_run_id AND st.n = f.step_n) AS signals,
              coalesce(b.version_name, b.version_code::text) AS version,
              (SELECT dv.model FROM sessions s JOIN devices dv ON dv.id = s.device_id WHERE s.id = r.session_id) AS device,
              EXISTS (SELECT 1 FROM ai_steps st WHERE st.ai_run_id = f.ai_run_id AND st.n = f.step_n AND st.screenshot_sha256 IS NOT NULL) AS has_shot
         FROM ai_findings f JOIN ai_runs r ON r.id = f.ai_run_id LEFT JOIN app_builds b ON b.id = f.app_build_id
        WHERE f.id = $1`, [d.lead_finding_id])).rows[0] : undefined;
    const steps: DraftStep[] = [];
    if (lead) {
      const rows = (await c.query<{ n: number; action: Parameters<typeof stepLine>[0]; result: string | null }>(
        'SELECT n, action, result FROM ai_steps WHERE ai_run_id = $1 AND n < $2 ORDER BY n', [lead.ai_run_id, lead.step_n])).rows;
      for (const s of rows) {
        const w = stepLine(s.action);
        if (w && (s.result === null || s.result === 'ok' || s.result === 'done')) steps.push({ n: s.n, words: w });
      }
    } else if (diag?.run_id) {
      // An AI run's failure: every move it made, to where it failed.
      const rows = (await c.query<{ n: number; action: Parameters<typeof stepLine>[0]; result: string | null }>(
        'SELECT n, action, result FROM ai_steps WHERE ai_run_id = $1 ORDER BY n', [diag.run_id])).rows;
      for (const s of rows) {
        const w = stepLine(s.action);
        if (w && (s.result === null || s.result === 'ok' || s.result === 'done')) steps.push({ n: s.n, words: w });
      }
    }
    const sessionId = lead?.session_id ?? diag?.session_id ?? null;
    const stored = sessionId ? (await c.query<{ id: string; kind: string; size_bytes: string }>(
      `SELECT DISTINCT ON (kind) id, kind, size_bytes FROM artifacts
        WHERE session_id = $1 AND kind IN ('video', 'logcat') ORDER BY kind, created_at DESC`, [sessionId])).rows : [];
    const blob = (kind: string) => {
      const a = stored.find((k) => k.kind === kind);
      return a ? { id: a.id, url: `/v1/artifacts/${a.id}/blob`, sizeBytes: Number(a.size_bytes) } : null;
    };
    const sig = lead?.signals ?? null;
    const kept: DraftEvidence = {
      sessionId,
      recording: blob('video'),
      log: blob('logcat'),
      crash: sig?.crash ?? null,
      fault: sig?.fault ? { exception: sig.fault.exception, at: sig.fault.at ?? null } : null,
      frozenMs: typeof sig?.frozen === 'number' ? sig.frozen : null,
      a11y: sig?.a11y ? {
        unit: sig.a11y.unit, min: sig.a11y.min,
        unnamed: sig.a11y.unnamed.slice(0, A11Y_LISTED).map((x) => x.name),
        small: sig.a11y.small.slice(0, A11Y_LISTED).map((x) => ({ name: x.name, w: x.size?.w ?? x.width, h: x.size?.h ?? x.height })),
      } : null,
    };
    const seen = (await c.query<{ id: string; ai_run_id: string; persona_name: string | null; version: string | null; created_at: Date }>(
      `SELECT f.id, f.ai_run_id, f.persona_name, coalesce(b.version_name, b.version_code::text) AS version, f.created_at
         FROM bug_draft_findings x JOIN ai_findings f ON f.id = x.finding_id LEFT JOIN app_builds b ON b.id = f.app_build_id
        WHERE x.draft_id = $1 ORDER BY f.created_at DESC LIMIT 50`, [id])).rows;
    const filing = (await c.query<{ state: string; external_id: string | null; last_error: string | null; provider: string }>(
      `SELECT state, external_id, last_error, provider FROM integration_outbox WHERE dedupe_key = $1 ORDER BY created_at DESC LIMIT 1`,
      [filingKey(id)])).rows[0];
    const detail: DraftDetail = {
      ...summaryOf(d),
      lead: lead ? {
        findingId: lead.id, runId: lead.ai_run_id, step: lead.step_n, persona: lead.persona_name, expected: lead.expected,
        actual: lead.actual, evidenceDetail: lead.evidence_detail, build: lead.version, device: lead.device,
        screenshotUrl: lead.has_shot ? `/v1/ai/runs/${lead.ai_run_id}/steps/${lead.step_n}/screenshot` : null,
      } : null,
      diagnosis: diag ? {
        id: diag.id, sessionId: diag.session_id, runId: diag.run_id, test: diag.test_name ?? diag.failed_name,
        failure: diag.failure ? diag.failure.slice(0, 2000) : null, summary: diag.summary, evidence: diag.evidence ?? [],
        suggestedFix: diag.suggested_fix, model: diag.model, build: diag.version, device: diag.device,
      } : null,
      steps,
      kept,
      filed: filing ? { provider: filing.provider, state: filing.state, url: filing.external_id, error: filing.last_error } : null,
      seen: seen.map((s) => ({ findingId: s.id, runId: s.ai_run_id, persona: s.persona_name, build: s.version, at: s.created_at.toISOString() })),
      markdown: '',
    };
    detail.markdown = draftMarkdown(detail);
    return detail;
  }
}

const EVIDENCE_WORDS: Record<string, string> = {
  crash: 'the app crashed', stuck: 'the screen did not change', measured: 'measured on the screen',
  text_found: 'the words are on the screen', screenshot: 'a screenshot only', test_failed: 'a test failed',
};

/** What would be filed: the draft as a tracker's issue body. Plain Markdown, no farm secrets. */
export function draftMarkdown(d: Pick<DraftDetail, 'title' | 'severity' | 'evidence' | 'occurrences' | 'app' | 'lead' | 'steps' | 'seen'> & { kept?: DraftEvidence; diagnosis?: DraftDetail['diagnosis'] }): string {
  if (d.diagnosis) return diagnosisMarkdown(d, d.diagnosis);
  const l = d.lead;
  const builds = [...new Set(d.seen.map((s) => s.build).filter(Boolean))];
  const lines = [
    `## ${d.title}`,
    '',
    `**Severity:** ${d.severity} · **Evidence:** ${EVIDENCE_WORDS[d.evidence] ?? d.evidence} · **Seen:** ${d.occurrences} time${d.occurrences === 1 ? '' : 's'}`,
    `**App:** ${d.app}${l?.build ? ` ${l.build}` : ''}${l?.device ? ` · **Device:** ${l.device}` : ''}${l?.persona ? ` · **Persona:** ${l.persona}` : ''}`,
  ];
  if (builds.length > 1) lines.push(`**Builds:** ${builds.join(', ')}`);
  lines.push('', '### Steps');
  if (d.steps.length) d.steps.forEach((s, i) => lines.push(`${i + 1}. ${s.words}`));
  else lines.push('_The exploration found it on the screen it opened on._');
  if (l) {
    lines.push('', '### Expected', l.expected || '_Not said._', '', '### Actual', l.actual);
    if (l.evidenceDetail) lines.push('', `_Evidence: ${l.evidenceDetail}_`);
  }
  const k = d.kept;
  const measured = k ? [
    k.crash ? `- Android: ${k.crash === 'anr' ? 'the app was not responding' : k.crash === 'crash' ? 'the app stopped' : 'the app was not running afterwards'}` : null,
    k.fault ? `- System log: \`${k.fault.exception}\`${k.fault.at ? ` at \`${k.fault.at}\`` : ''}` : null,
    k.frozenMs !== null ? `- The screen took ${(k.frozenMs / 1000).toFixed(1)} s to respond` : null,
    k.a11y?.unnamed.length ? `- No name a screen reader can read: ${k.a11y.unnamed.map((n) => (n ? `“${n}”` : 'an unlabelled control')).join(', ')}` : null,
    k.a11y?.small.length ? `- Below ${k.a11y.min} ${k.a11y.unit}: ${k.a11y.small.map((s) => `${s.name ? `“${s.name}”` : 'a control'} (${s.w}×${s.h})`).join(', ')}` : null,
  ].filter(Boolean) as string[] : [];
  if (measured.length) lines.push('', '### Measured', ...measured);
  if (k && (k.recording || k.log)) {
    const what = [k.recording ? 'a recording' : null, k.log ? 'the system log' : null].filter(Boolean) as string[];
    const said = what.join(' and ');
    lines.push('', `_${said[0]!.toUpperCase()}${said.slice(1)} of the session ${what.length === 1 ? 'is' : 'are'} kept in MFARM._`);
  }
  lines.push('', '_Drafted by an MFARM exploration and approved by a person._');
  return lines.join('\n');
}

/** A diagnosed failure's issue body (ADR-0065): what failed is code's; why is the model's, and says so. */
function diagnosisMarkdown(d: Pick<DraftDetail, 'title' | 'severity' | 'evidence' | 'occurrences' | 'app' | 'steps'> & { kept?: DraftEvidence },
  g: NonNullable<DraftDetail['diagnosis']>): string {
  const lines = [
    `## ${d.title}`,
    '',
    `**Severity:** ${d.severity} · **Evidence:** ${EVIDENCE_WORDS[d.evidence] ?? d.evidence} · **Seen:** ${d.occurrences} time${d.occurrences === 1 ? '' : 's'}`,
    `**App:** ${d.app}${g.build ? ` ${g.build}` : ''}${g.device ? ` · **Device:** ${g.device}` : ''}`,
    '', '### What failed',
    g.test ? `The test **${g.test}** failed.` : 'A test failed.',
  ];
  if (g.failure) lines.push('', '```', g.failure.split('\n').slice(0, 12).join('\n'), '```');
  if (d.steps.length) {
    lines.push('', '### Steps');
    d.steps.forEach((s, i) => lines.push(`${i + 1}. ${s.words}`));
  }
  lines.push('', '### Why, in the diagnosis', g.summary);
  if (g.evidence.length) lines.push('', ...g.evidence.slice(0, 8).map((e) => `- ${e}`));
  if (g.suggestedFix) lines.push('', `**Suggested fix:** ${g.suggestedFix}`);
  lines.push('', `_The diagnosis is a model's account (${g.model}) of the session's own evidence; a person read it and called it the app's bug._`);
  const k = d.kept;
  if (k && (k.recording || k.log)) {
    const what = [k.recording ? 'a recording' : null, k.log ? 'the system log' : null].filter(Boolean) as string[];
    const said = what.join(' and ');
    lines.push('', `_${said[0]!.toUpperCase()}${said.slice(1)} of the session ${what.length === 1 ? 'is' : 'are'} kept in MFARM._`);
  }
  lines.push('', '_Drafted from an MFARM failure diagnosis and approved by a person._');
  return lines.join('\n');
}

export interface DraftFiling { provider: string; state: string; url: string | null; error: string | null }

/** One filing per draft, ever: approving twice (it cannot) or a retry is the same outbox row. */
export const filingKey = (draftId: string) => `bug-draft:${draftId}`;

/**
 * FILE AN APPROVED DRAFT (ADR-0059 §5): an outbox row, written in the transaction that approved it,
 * through the org's active Linear connection that names a team for bugs and holds a token. None:
 * nothing is filed, and the approval says so. The outbox's sender makes the call.
 */
export async function fileApproved(c: Q, orgId: string, draftId: string): Promise<'queued' | 'no_tracker'> {
  const conn = (await c.query<{ id: string; config: { bugTeamId?: string; bugLabelIds?: string[] } }>(
    `SELECT k.id, k.config FROM integration_connections k
      WHERE k.org_id = $1 AND k.provider = 'linear' AND k.status = 'active' AND k.config ? 'bugTeamId'
        AND EXISTS (SELECT 1 FROM integration_credentials cr WHERE cr.connection_id = k.id AND cr.kind = 'token')
      ORDER BY k.created_at LIMIT 1`, [orgId])).rows[0];
  if (!conn) return 'no_tracker';
  const d = await readDraftOn(c, draftId);
  if (!d) return 'no_tracker';
  await enqueue(c, {
    orgId, connectionId: conn.id, operation: CREATE_ISSUE, dedupeKey: filingKey(draftId),
    payload: {
      teamId: conn.config.bugTeamId!, labelIds: conn.config.bugLabelIds ?? [],
      title: d.title, description: d.markdown.replace(/^## .*\n\n/, ''),
    } satisfies CreateIssuePayload,
  });
  return 'queued';
}

/** Edit a drafted bug's title before it is decided (ADR-0060 §8). False once it is decided. */
export async function retitleDraft(orgId: string, id: string, title: string): Promise<'ok' | 'not_found' | 'decided'> {
  return withTenant(orgId, async (c) => {
    const last = await latestApprovalState(c, id);
    const exists = (await c.query('SELECT 1 FROM bug_drafts WHERE id = $1', [id])).rows.length > 0;
    if (!exists) return 'not_found';
    if (last !== 'pending') return 'decided';
    await c.query('UPDATE bug_drafts SET title = $2 WHERE id = $1', [id, title]);
    return 'ok';
  });
}

/**
 * Whether people already knew this bug (088, Arc P2-1): only a person can say, and they may say it at any
 * time, before the decision or long after it — a team often finds its old ticket only once this is filed.
 */
export async function markKnown(orgId: string, id: string, known: boolean | null): Promise<'ok' | 'not_found'> {
  return withTenant(orgId, async (c) => {
    const r = await c.query('UPDATE bug_drafts SET already_known = $2 WHERE id = $1', [id, known]);
    return r.rowCount ? 'ok' : 'not_found';
  });
}

/* ------------------------------------------------------- a diagnosed failure (ADR-0065, 090) */

export type DiagnosisDraftOutcome =
  | { outcome: 'created' | 'joined' | 'already'; draftId: string }
  | { outcome: 'not_found' }
  | { outcome: 'not_app_bug'; verdict: string }
  | { outcome: 'no_app' };

/** Which failing test a diagnosis is about: a saved test, else the suite's failed test, else the session. */
export function failureKeyOf(s: { aiTestId: string | null; failedTest: string | null; sessionId: string }): string {
  if (s.aiTestId) return `ai-test:${s.aiTestId}`;
  if (s.failedTest) return `test:${s.failedTest.slice(0, 290)}`;
  return `session:${s.sessionId}`;
}

/** The test's name and the diagnosis's first sentence, within a title's 200 characters. */
export function diagnosisTitle(test: string | null, summary: string): string {
  const first = (summary.split(/(?<=[.!?])\s+/)[0] ?? '').trim();
  const t = test && first ? `${test}: ${first}` : test || first || 'A test failed';
  return t.length > 200 ? `${t.slice(0, 199)}…` : t;
}

/**
 * A person drafts a bug from a diagnosis that says `app_bug` (ADR-0065). It joins the failing test's
 * draft while that one still waits; otherwise it is a new draft, asked about like an exploration's.
 */
export async function draftFromDiagnosis(orgId: string, diagnosisId: string, env: NodeJS.ProcessEnv = process.env): Promise<DiagnosisDraftOutcome> {
  const ms = bugApprovalMs(env);
  return withTenant(orgId, async (c) => {
    const d = (await c.query<{ id: string; session_id: string; verdict: string; summary: string; package_name: string | null }>(
      `SELECT d.id, d.session_id, d.verdict, d.summary, b.package_name
         FROM ai_diagnoses d JOIN sessions s ON s.id = d.session_id LEFT JOIN app_builds b ON b.id = s.app_build_id
        WHERE d.id = $1`, [diagnosisId])).rows[0];
    if (!d) return { outcome: 'not_found' };
    if (d.verdict !== 'app_bug') return { outcome: 'not_app_bug', verdict: d.verdict };
    if (!d.package_name) return { outcome: 'no_app' };
    const app = d.package_name;
    await c.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 87))', [`${orgId}/${app}`]);
    const already = (await c.query<{ draft_id: string }>('SELECT draft_id FROM bug_draft_diagnoses WHERE diagnosis_id = $1', [diagnosisId])).rows[0];
    if (already) return { outcome: 'already', draftId: already.draft_id };

    const run = (await c.query<{ id: string; ai_test_id: string | null; test_name: string | null }>(
      `SELECT r.id, r.ai_test_id, t.name AS test_name FROM ai_runs r LEFT JOIN ai_tests t ON t.id = r.ai_test_id
        WHERE r.session_id = $1 ORDER BY r.created_at DESC LIMIT 1`, [d.session_id])).rows[0] ?? null;
    const failed = (await c.query<{ name: string; failure: string | null }>(
      `SELECT name, failure FROM test_results WHERE session_id = $1 AND status = 'failed' ORDER BY reported_at LIMIT 1`,
      [d.session_id])).rows[0] ?? null;
    const key = failureKeyOf({ aiTestId: run?.ai_test_id ?? null, failedTest: failed?.name ?? null, sessionId: d.session_id });
    const test = run?.test_name ?? failed?.name ?? null;
    const link = (draftId: string) => c.query(
      'INSERT INTO bug_draft_diagnoses (draft_id, diagnosis_id, org_id) VALUES ($1, $2, $3)', [draftId, diagnosisId, orgId]);

    // The failing test's draft, if one still waits for a person. A decided one stands; the next is new.
    const candidates = (await c.query<{ id: string }>(
      `SELECT id FROM bug_drafts WHERE app_package = $1 AND failure_key = $2 ORDER BY first_seen_at DESC LIMIT 5`, [app, key])).rows;
    for (const cand of candidates) {
      if (await latestApprovalState(c, cand.id) !== 'pending') continue;
      await link(cand.id);
      await c.query('UPDATE bug_drafts SET occurrences = occurrences + 1, last_seen_at = now() WHERE id = $1', [cand.id]);
      return { outcome: 'joined', draftId: cand.id };
    }

    const title = diagnosisTitle(test, d.summary);
    const failure = (failed?.failure ?? '').split('\n')[0]!.slice(0, 500) || null;
    const id = (await c.query<{ id: string }>(
      `INSERT INTO bug_drafts (org_id, app_package, lead_diagnosis_id, failure_key, title, severity, evidence)
       VALUES ($1, $2, $3, $4, $5, 'major', 'test_failed') RETURNING id`,
      [orgId, app, diagnosisId, key, title])).rows[0]!.id;
    await link(id);
    await c.query(
      `INSERT INTO approvals (org_id, kind, bug_draft_id, rule, request, deadline)
       VALUES ($1, 'bug', $2, 'diagnosis:app_bug', $3, now() + make_interval(secs => $4::double precision / 1000))`,
      [orgId, id, JSON.stringify({
        title, severity: 'major', evidence: 'test_failed',
        evidenceDetail: failure ? `The test failed: ${failure}` : 'The test failed.',
        expected: test ? `“${test}” passes.` : 'The test passes.', actual: failure ?? d.summary.slice(0, 500),
        persona: null, runId: run?.id ?? null, step: null, app, diagnosisId, sessionId: d.session_id, test,
      }), ms]);
    return { outcome: 'created', draftId: id };
  });
}
