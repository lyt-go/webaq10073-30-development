import { SEGMENT_LABELS } from './recipes.js';

export const RUNS_KEY = 'bundle-audit-desk:chunk-trials';
export const CONTINUATIONS_KEY = 'bundle-audit-desk:chunk-trial-continuations';
export const RECEIPTS_KEY = 'bundle-audit-desk:chunk-trial-receipts';

const STATE_LOCK_NAME = 'bundle-audit-desk:chunk-trial-state';
const FALLBACK_LOCK_KEY = 'bundle-audit-desk:chunk-trial-state-lock';
const LOCK_TIMEOUT = 5000;

export const EXPECTED_SEGMENT_ROWS = 4;
export const EXPECTED_DETAIL_ROWS = EXPECTED_SEGMENT_ROWS * 2;

const sleep = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds));
const timestamp = () => new Date().toISOString();

function readList(key) {
  try {
    const value = JSON.parse(localStorage.getItem(key) ?? '[]');
    return Array.isArray(value) ? value : [];
  } catch {
    return [];
  }
}

function writeList(key, records) {
  localStorage.setItem(key, JSON.stringify(records));
}

function sumBytes(resources) {
  if (!Array.isArray(resources)) return 0;
  return resources.reduce((total, resource) => total + (Number(resource.transferBytes) || 0), 0);
}

function messageOf(error) {
  return error instanceof Error ? error.message : String(error ?? '未知错误');
}

export function shortId(id) {
  return id ? String(id).slice(0, 8) : '—';
}

export function formatAttemptState(state) {
  return {
    requesting: '已发出第二段请求，尚未收到结果',
    adopted: '已收到并采用为完整复核',
    unadopted: '已收到，未采用（保留备查）',
    failed: '取回失败，可再次续办',
  }[state] ?? state;
}

export function formatContinuationState(state) {
  return {
    requesting: '等待第二段结果',
    adopted: '本次补件已用于完整复核',
    unadopted: '补件已保存，但未采用',
    failed: '本次补取失败',
  }[state] ?? state;
}

export function formatRunState(state) {
  return {
    running: '办理中',
    partial: '仅第一段已返回',
    complete: '完整复核已成立',
    failed: '未取回第一段',
  }[state] ?? state;
}

/**
 * 同一轮的“采用”“签发”必须串行执行：两个班次同时续办时，
 * 后到的一份要能看见先到的一份已经落盘的采用结果。
 */
export async function withStateLock(task) {
  if (globalThis.navigator?.locks?.request) {
    return navigator.locks.request(STATE_LOCK_NAME, task);
  }
  const token = crypto.randomUUID();
  const deadline = Date.now() + LOCK_TIMEOUT;
  while (true) {
    if (!localStorage.getItem(FALLBACK_LOCK_KEY)) {
      localStorage.setItem(FALLBACK_LOCK_KEY, token);
    }
    if (localStorage.getItem(FALLBACK_LOCK_KEY) === token) break;
    if (Date.now() > deadline) throw new Error('本地状态正在被另一笔办理占用，请稍后重试');
    await sleep(50);
  }
  try {
    return await task();
  } finally {
    if (localStorage.getItem(FALLBACK_LOCK_KEY) === token) {
      localStorage.removeItem(FALLBACK_LOCK_KEY);
    }
  }
}

function normalizeRun(run) {
  if (!run) return run;
  return { segments: [], status: run.status ?? 'complete', ...run };
}

function getSegment(run, index) {
  return run?.segments?.find(segment => segment.index === index) ?? null;
}

/** 旧版本只保存整轮结果，没有分段明细；分段记录以第二段确实成功为准。 */
function segmentSucceeded(run, index) {
  if (!run?.segments?.length) return index === 1 ? run.rows.length > 0 : run.rows.length === EXPECTED_DETAIL_ROWS;
  return getSegment(run, index)?.status === 'succeeded';
}

export function readRuns() {
  return readList(RUNS_KEY).map(normalizeRun);
}

export function readRun(runId) {
  return readRuns().find(run => run.id === runId) ?? null;
}

export function readContinuations(runId) {
  const records = readList(CONTINUATIONS_KEY);
  const scoped = runId ? records.filter(item => item.runId === runId) : records;
  return scoped.sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)));
}

export function findContinuation(id) {
  return readList(CONTINUATIONS_KEY).find(item => item.id === id) ?? null;
}

export function readReceipts() {
  return readList(RECEIPTS_KEY);
}

export function receiptForRun(runId, kind) {
  return readReceipts().find(receipt => receipt.runId === runId && (!kind || receipt.kind === kind)) ?? null;
}

export function createRun(recipe, variant) {
  const run = {
    id: crypto.randomUUID(),
    recipe,
    variant,
    status: 'running',
    rows: [],
    resources: [],
    transferBytes: 0,
    segments: [],
    startedAt: timestamp(),
    completedAt: null,
    error: null,
    adoptedContinuationId: null,
    adoptedAttemptId: null,
    adoptedAt: null,
  };
  writeList(RUNS_KEY, [...readList(RUNS_KEY), run]);
  return run;
}

export function saveRun(run) {
  const history = readList(RUNS_KEY);
  const index = history.findIndex(item => item.id === run.id);
  if (index >= 0) history[index] = run;
  else history.push(run);
  writeList(RUNS_KEY, history);
  return run;
}

export function recordSegment(run, segment) {
  const { resources = [], ...fields } = segment;
  const stored = {
    ...fields,
    status: segment.status ?? 'succeeded',
    resources,
    transferBytes: sumBytes(resources),
  };
  const segments = run.segments.filter(item => item.index !== segment.index);
  segments.push(stored);
  segments.sort((a, b) => a.index - b.index);
  run.segments = segments;
  return stored;
}

export function recordSegmentAttempt(run, index, attempt) {
  const segments = run.segments.filter(item => item.index !== index);
  const segment = getSegment(run, index) ?? { index, status: 'failed', attempts: [] };
  segment.attempts = [...(segment.attempts ?? []), attempt];
  segments.push(segment);
  segments.sort((a, b) => a.index - b.index);
  run.segments = segments;
  return segment;
}

export function isCompleteDetail(run) {
  if (!run || run.recipe !== 'table' || run.variant !== 'detail') return false;
  if (run.status !== 'complete') return false;
  if (!run.segments.length) {
    // 旧版本只保存成功的完整记录，没有分段明细。
    return run.rows.length === EXPECTED_DETAIL_ROWS;
  }
  return segmentSucceeded(run, 2) && run.rows.length === EXPECTED_DETAIL_ROWS;
}

export function runScope(run) {
  if (!run) return { kind: 'none', label: '无记录', count: 0, complete: false };
  if (run.recipe !== 'table' || run.variant !== 'detail') {
    if (run.status !== 'complete') {
      return { kind: 'none', label: `${formatRunState(run.status)}，暂无可签发条目`, count: 0, complete: false };
    }
  }
  if (run.recipe !== 'table') {
    return {
      kind: 'whole',
      label: `${recipeVariantLabel(run)} · ${run.rows.length} 条`,
      count: run.rows.length,
      complete: true,
    };
  }
  if (run.variant !== 'detail') {
    return {
      kind: 'whole',
      label: `交互首开 · ${SEGMENT_LABELS[0]} ${run.rows.length} 条`,
      count: run.rows.length,
      complete: true,
    };
  }
  if (isCompleteDetail(run)) {
    return {
      kind: 'complete',
      label: `完整复核 · ${SEGMENT_LABELS[0]}与${SEGMENT_LABELS[1]}共 ${run.rows.length} 条`,
      count: run.rows.length,
      complete: true,
    };
  }
  const first = getSegment(run, 1);
  if (segmentSucceeded(run, 1)) {
    const count = first?.rows.length ?? run.rows.length;
    return {
      kind: 'partial',
      label: `完整复核 · 仅${SEGMENT_LABELS[0]} ${count} 条（${SEGMENT_LABELS[1]}未取回，八条未成立）`,
      count,
      complete: false,
    };
  }
  return { kind: 'none', label: '第一段尚未返回，暂无可签发条目', count: 0, complete: false };
}

function recipeVariantLabel(run) {
  return `${run.variant === 'detail' ? '完整复核' : '交互首开'}全量`;
}

export function continuationScope(continuation) {
  const run = readRun(continuation.runId);
  if (run?.recipe === 'table' && run.variant === 'detail') {
    return `${SEGMENT_LABELS[0]} ${continuation.baseRows ?? EXPECTED_SEGMENT_ROWS} 条已保留，本次只补取${SEGMENT_LABELS[1]}`;
  }
  return '该笔续办范围';
}

/**
 * 同一轮可以有多笔续办，但值班员必须能一眼看出哪一笔是“正在请求”的那笔。
 */
export function pendingContinuations(runId) {
  return readContinuations(runId).filter(item => item.status === 'requesting');
}

export function adoptedContinuation(runId) {
  const run = readRun(runId);
  return run?.adoptedContinuationId
    ? readContinuations(runId).find(item => item.id === run.adoptedContinuationId) ?? null
    : null;
}

/**
 * 登记一笔续办。请求先落盘为 requesting，再开始读取第二段；
 * 这样即使结果还没回来，值班员也能看到“已申请补取”。
 */
export function beginContinuation(runId, { receiptId = null, requester = '' } = {}) {
  const run = readRun(runId);
  if (!run) throw new Error('本轮记录已不可用');
  if (run.recipe !== 'table' || run.variant !== 'detail') {
    throw new Error('只有分段体积报告的完整复核需要补取第二段');
  }
  if (isCompleteDetail(run)) throw new Error('完整复核已成立，无需再续办');
  const first = getSegment(run, 1);
  if (!segmentSucceeded(run, 1)) {
    throw new Error('第一段尚未返回，不能补取第二段');
  }
  if (receiptId) {
    const receipt = readReceipts().find(item => item.id === receiptId);
    if (!receipt || receipt.runId !== runId) throw new Error('原回执与本轮不匹配');
    if (receipt.kind !== 'partial') throw new Error('只有按前四条签发的回执可以补办');
  }

  const startedAt = timestamp();
  const attemptId = crypto.randomUUID();
  const continuation = {
    id: crypto.randomUUID(),
    runId,
    receiptId,
    requester: requester.trim() || '当班值班员',
    status: 'requesting',
    baseRows: first?.rows.length ?? run.rows.length,
    createdAt: startedAt,
    updatedAt: startedAt,
    adoptedAttemptId: null,
    adoptedAt: null,
    error: null,
    attempts: [{
      id: attemptId,
      state: 'requesting',
      rows: [],
      resources: [],
      transferBytes: 0,
      error: null,
      startedAt,
      finishedAt: null,
    }],
  };
  writeList(CONTINUATIONS_KEY, [...readList(CONTINUATIONS_KEY), continuation]);
  return { continuation, attempt: continuation.attempts[0] };
}

function updateContinuationRecord(continuationId, mutate) {
  const history = readList(CONTINUATIONS_KEY);
  const index = history.findIndex(item => item.id === continuationId);
  if (index < 0) return null;
  mutate(history[index]);
  history[index].updatedAt = timestamp();
  writeList(CONTINUATIONS_KEY, history);
  return history[index];
}

/**
 * 结果到达后统一在锁内结算：先到的一笔成为本轮唯一采用的第二段，
 * 后到的一笔仍保存补件与传输记录，但标记为未采用。
 */
export async function settleContinuation(continuationId, attemptId, outcome) {
  return withStateLock(async () => {
    const continuation = findContinuation(continuationId);
    if (!continuation) throw new Error('续办记录已不可用');
    const attempt = continuation.attempts.find(item => item.id === attemptId);
    if (!attempt) throw new Error('该次补取记录已不可用');
    if (attempt.state !== 'requesting') {
      return { adopted: attempt.state === 'adopted', attempt, continuation };
    }

    const resources = outcome.resources ?? [];
    const rows = outcome.rows ?? [];
    const error = outcome.ok ? null : (outcome.error ?? '第二段取回失败');
    const validRows = outcome.ok && rows.length === EXPECTED_SEGMENT_ROWS;

    if (!validRows) {
      const failure = outcome.ok ? '第二段返回条目不足四条，不能用于完整复核' : error;
      const run = readRun(continuation.runId);
      if (run && !isCompleteDetail(run)) {
        const segmentAttempt = {
          id: attempt.id,
          state: 'failed',
          rows,
          resources,
          transferBytes: sumBytes(resources),
          error: failure,
          startedAt: attempt.startedAt,
          finishedAt: timestamp(),
          continuationId,
        };
        const segment = recordSegmentAttempt(run, 2, segmentAttempt);
        segment.status = 'failed';
        segment.error = failure;
        run.status = 'partial';
        run.error = `${SEGMENT_LABELS[1]}未取回：${failure}`;
        saveRun(run);
      }
      attempt.state = 'failed';
      attempt.rows = rows;
      attempt.resources = resources;
      attempt.transferBytes = sumBytes(resources);
      attempt.error = failure;
      attempt.finishedAt = timestamp();
      continuation.status = 'failed';
      continuation.error = failure;
      updateContinuationRecord(continuationId, current => {
        Object.assign(current, {
          status: continuation.status,
          error: continuation.error,
          attempts: current.attempts.map(item => (item.id === attemptId ? attempt : item)),
        });
      });
      return { adopted: false, attempt, continuation, error: failure };
    }

    const run = readRun(continuation.runId);
    if (!run) throw new Error('本轮记录已不可用');

    attempt.rows = rows;
    attempt.resources = resources;
    attempt.transferBytes = sumBytes(resources);
    attempt.finishedAt = timestamp();
    attempt.error = null;

    if (isCompleteDetail(run)) {
      const adopted = readContinuations(run.id).find(item => item.adoptedAttemptId);
      attempt.state = 'unadopted';
      attempt.resultScope = `${SEGMENT_LABELS[1]} ${rows.length} 条单独保存（未并入完整复核）`;
      attempt.unadoptedReason = adopted
        ? `本轮已采用续办 ${shortId(adopted.id)} 的第 ${attemptLabel(adopted, adopted.adoptedAttemptId)} 次补件`
        : '本轮已采用另一笔补件';
      continuation.status = 'unadopted';
      continuation.error = attempt.unadoptedReason;
      updateContinuationRecord(continuationId, current => {
        Object.assign(current, {
          status: continuation.status,
          error: attempt.unadoptedReason,
          attempts: current.attempts.map(item => (item.id === attemptId ? attempt : item)),
        });
      });
      return { adopted: false, attempt, continuation, reason: attempt.unadoptedReason };
    }

    const first = getSegment(run, 1);
    const second = recordSegment(run, {
      index: 2,
      status: 'succeeded',
      rows,
      resources,
      adoptedContinuationId: continuationId,
      adoptedAttemptId: attemptId,
      adoptedAt: timestamp(),
    });
    second.attempts = [...(second.attempts ?? []), {
      id: attempt.id,
      state: 'adopted',
      rows,
      resources,
      transferBytes: attempt.transferBytes,
      error: null,
      startedAt: attempt.startedAt,
      finishedAt: attempt.finishedAt,
      continuationId,
    }];
    run.rows = [...(first?.rows ?? run.rows), ...rows];
    run.resources = [...(first?.resources ?? []), ...resources];
    run.transferBytes = sumBytes(run.resources);
    run.status = 'complete';
    run.completedAt = timestamp();
    run.error = null;
    run.adoptedContinuationId = continuationId;
    run.adoptedAttemptId = attemptId;
    run.adoptedAt = timestamp();
    saveRun(run);

    attempt.state = 'adopted';
    continuation.status = 'adopted';
    continuation.adoptedAttemptId = attemptId;
    continuation.adoptedAt = timestamp();
    continuation.error = null;
    updateContinuationRecord(continuationId, current => {
      Object.assign(current, {
        status: continuation.status,
        adoptedAttemptId: continuation.adoptedAttemptId,
        adoptedAt: continuation.adoptedAt,
        error: null,
        attempts: current.attempts.map(item => (item.id === attemptId ? attempt : item)),
      });
    });
    return { adopted: true, attempt, continuation, run };
  });
}

function attemptLabel(continuation, attemptId) {
  const index = continuation.attempts.findIndex(item => item.id === attemptId);
  return index >= 0 ? index + 1 : '—';
}

/**
 * 签发前四条或八条回执。八条只认“第二段确实取回并被本轮采用”的那一笔，
 * 且同一轮只能有一份生效的八条回执；未采用的补件只保留备查。
 */
export async function issueReceipt(runId, limit, source = { kind: 'run' }) {
  if (!Number.isSafeInteger(limit) || limit < 0) throw new Error('请输入非负整数字节上限');
  return withStateLock(async () => {
    const run = readRun(runId);
    if (!run) throw new Error('本轮记录已不可用');
    const scope = runScope(run);
    if (scope.kind === 'none') throw new Error('第一段尚未返回，暂无可签发条目');

    if (source.kind === 'continuation') {
      // 先核对这笔补件本身，再检查是否已有八条回执，避免把“未采用”误报成“重复签发”。
      const continuation = findContinuation(source.continuationId);
      if (!continuation || continuation.runId !== runId) throw new Error('该续办不属于本轮');
      const attempt = continuation.attempts.find(item => item.id === source.attemptId);
      if (!attempt) throw new Error('该次补件已不可回查');
      if (attempt.state !== 'adopted') {
        throw new Error(attempt.state === 'requesting'
          ? `续办 ${shortId(continuation.id)} 仍在等待第二段结果，八条暂不能签发`
          : `续办 ${shortId(continuation.id)} 的补件 ${shortId(attempt.id)} 未用于完整复核（${attempt.unadoptedReason ?? attempt.error ?? '未采用'}），只能保留备查`);
      }
    }

    if (scope.kind === 'complete') {
      const existing = receiptForRun(runId, 'complete');
      if (existing) {
        throw new Error(`本轮已有生效的八条回执 ${shortId(existing.id)}，另一笔补件只能保留备查`);
      }
    } else {
      if (source.kind === 'continuation') throw new Error('第二段尚未取回，八条不能签发');
      // 同一轮的四条范围回执只需一份；补件到达前不得提前「看见」八条。
      const existing = receiptForRun(runId, 'partial');
      if (existing) {
        throw new Error(`本轮已有按前 ${existing.resultCount} 条签发的回执 ${shortId(existing.id)}，可据此办理续办`);
      }
    }

    const snapshot = runScope(run);
    const receipt = {
      id: crypto.randomUUID(),
      runId: run.id,
      recipe: run.recipe,
      variant: run.variant,
      kind: snapshot.kind,
      resultScope: snapshot.label,
      resultCount: snapshot.count,
      result: run.rows,
      transferBytes: run.transferBytes,
      resources: run.resources,
      budgetBytes: limit,
      verdict: run.transferBytes <= limit ? '通过' : '超限',
      source: {
        kind: source.kind,
        continuationId: source.continuationId ?? null,
        attemptId: source.attemptId ?? null,
      },
      createdAt: timestamp(),
    };
    writeList(RECEIPTS_KEY, [...readList(RECEIPTS_KEY), receipt]);
    return receipt;
  });
}

export { messageOf };
