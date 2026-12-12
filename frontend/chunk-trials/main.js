import { fetchSecondSegment, recipeLabels, recipes, reportSegments, SEGMENT_LABELS } from './recipes.js';
import {
  beginContinuation,
  createRun,
  formatAttemptState,
  formatContinuationState,
  formatRunState,
  issueReceipt,
  messageOf,
  pendingContinuations,
  readContinuations,
  readReceipts,
  readRun,
  readRuns,
  receiptForRun,
  recordSegment,
  runScope,
  saveRun,
  settleContinuation,
  shortId,
} from './runs.js';

const trialForm = document.querySelector('#trial');
const acceptanceForm = document.querySelector('#acceptance');
const continuationForm = document.querySelector('#continuation');
const runSelect = acceptanceForm.elements.run;
const continuationRunSelect = continuationForm.elements.run;
const continuationRequester = continuationForm.elements.requester;
const status = document.querySelector('#trial-status');
const trialResult = document.querySelector('#trial-result');
const acceptanceStatus = document.querySelector('#acceptance-status');
const continuationStatus = document.querySelector('#continuation-status');
const exportButton = document.querySelector('#export');
const receiptList = document.querySelector('#receipt-list');
const receiptDetail = document.querySelector('#receipt-detail');
const continuationList = document.querySelector('#continuation-list');
const continuationDetail = document.querySelector('#continuation-detail');
let receipt;

const sleep = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds));

function resourceEntries(startedAt) {
  return performance.getEntriesByType('resource')
    .filter(entry => entry.startTime >= startedAt && entry.name.startsWith(location.origin + '/'))
    .map(entry => ({
      url: new URL(entry.name).pathname,
      start: Math.round(entry.startTime - startedAt),
      finish: Math.round(entry.responseEnd - startedAt),
      transferBytes: entry.transferSize,
      encodedBytes: entry.encodedBodySize,
    }));
}

function sumBytes(resources) {
  return resources.reduce((total, resource) => total + (Number(resource.transferBytes) || 0), 0);
}

function textElement(tag, text, className) {
  const element = document.createElement(tag);
  element.textContent = text;
  if (className) element.className = className;
  return element;
}

function listOf(rows) {
  const list = document.createElement('ul');
  for (const row of rows) list.append(textElement('li', row));
  return list;
}

function transferRows(resources) {
  return resources.map(resource => `${resource.url} · 传输 ${resource.transferBytes} B · 响应体 ${resource.encodedBytes} B`);
}

function runLabel(run) {
  const label = recipeLabels[run.recipe];
  const variant = run.variant === 'detail' ? '完整复核' : '交互首开';
  const scope = runScope(run);
  if (scope.kind === 'none') {
    return `${label} · ${variant} · 无可签发条目 · ${run.transferBytes} B · ${formatRunState(run.status)}`;
  }
  return `${label} · ${variant} · ${scope.count} 条 · ${run.transferBytes} B · ${formatRunState(run.status)}`;
}

function refreshRuns(selectedId) {
  const runs = readRuns();
  const options = runs.map(run => new Option(runLabel(run), run.id));
  const candidates = runs.filter(run => run.recipe === 'table' && run.variant === 'detail' && runScope(run).kind === 'partial');

  const previous = (selectedId !== undefined ? selectedId : null) ?? runSelect.value;
  runSelect.replaceChildren(...options);
  if (options.some(option => option.value === previous)) runSelect.value = previous;

  const previousCandidate = (selectedId !== undefined ? selectedId : null) ?? continuationRunSelect.value;
  const candidateOptions = candidates.map(run => new Option(runLabel(run), run.id));
  continuationRunSelect.replaceChildren(...candidateOptions);
  if (candidateOptions.some(option => option.value === previousCandidate)) continuationRunSelect.value = previousCandidate;
  continuationForm.querySelector('button').disabled = candidateOptions.length === 0;
}

function showRows(rows) {
  trialResult.replaceChildren(listOf(rows));
}

function showPartialSnapshot(run) {
  trialResult.replaceChildren(
    textElement('h3', `${SEGMENT_LABELS[0]}已返回 ${run.rows.length} 条`),
    listOf(run.rows),
    textElement('p', `${SEGMENT_LABELS[1]}未取回：${run.error ?? '等待续办'}。前四条已登记，可按此签发范围明确的回执。`),
    textElement('p', `运行编号 ${run.id} · 浏览器传输 ${run.transferBytes} B`),
  );
}

async function submitTrial(event) {
  event.preventDefault();
  const fields = new FormData(trialForm);
  const recipe = fields.get('recipe');
  const variant = fields.get('variant');
  const button = trialForm.querySelector('button');
  if (!Object.hasOwn(recipes, recipe)) return;

  const segmented = recipe === 'table' && variant === 'detail';
  const run = createRun(recipe, variant);
  button.disabled = true;
  status.textContent = segmented ? '正在办理完整复核：先取第一段' : '正在办理试测';

  try {
    if (segmented) {
      const start = performance.now();
      let firstFinishedAt = null;
      const segments = await reportSegments(variant, (segment, all) => {
        // 第一段一到就落盘并显示，第二段即使仍在读取或失败也不会抹掉前四条。
        const resources = segment.index === 1
          ? resourceEntries(start)
          : resourceEntries(firstFinishedAt ?? start);
        if (segment.index === 1) firstFinishedAt = performance.now();
        recordSegment(run, { ...segment, resources });
        if (segment.index === 1) {
          run.rows = segment.rows;
          run.resources = resources;
          run.transferBytes = sumBytes(resources);
          run.status = 'partial';
          run.completedFirstAt = new Date().toISOString();
          saveRun(run);
          showPartialSnapshot(run);
          status.textContent = `${SEGMENT_LABELS[0]}已返回 ${run.rows.length} 条，${SEGMENT_LABELS[1]}继续读取`;
          refreshRuns(run.id);
        } else {
          status.textContent = `${SEGMENT_LABELS[1]}已返回 ${segment.rows.length} 条，正在登记完整复核`;
        }
      });
      run.rows = segments.flatMap(segment => segment.rows);
      run.resources = resourceEntries(start);
      run.transferBytes = sumBytes(run.resources);
      run.status = 'complete';
      run.completedAt = new Date().toISOString();
      run.error = null;
      saveRun(run);
      showRows(run.rows);
      status.textContent = `已完成 ${run.rows.length} 项，浏览器传输 ${run.transferBytes} B`;
    } else {
      const start = performance.now();
      run.rows = await recipes[recipe](variant);
      run.resources = resourceEntries(start);
      run.transferBytes = sumBytes(run.resources);
      run.status = 'complete';
      run.completedAt = new Date().toISOString();
      saveRun(run);
      showRows(run.rows);
      status.textContent = `已完成 ${run.rows.length} 项，浏览器传输 ${run.transferBytes} B`;
    }
  } catch (error) {
    const message = messageOf(error);
    const stored = readRun(run.id);
    if (segmented && stored?.rows.length) {
      stored.status = 'partial';
      stored.error = `${SEGMENT_LABELS[1]}未取回：${message}`;
      saveRun(stored);
      showPartialSnapshot(stored);
      status.textContent = `${SEGMENT_LABELS[0]}的 ${stored.rows.length} 条已保存并可签发回执；${SEGMENT_LABELS[1]}未取回，可稍后续办补取`;
    } else {
      const failed = readRun(run.id);
      if (failed) {
        failed.status = 'failed';
        failed.error = message;
        saveRun(failed);
      }
      status.textContent = `本次试测未完成：${message}。${segmented ? '第一段也未返回，没有可签发的条目。' : '可以重新进入页面再试。'}`;
    }
  } finally {
    button.disabled = false;
    refreshAll(run.id);
  }
}

async function submitContinuation(event) {
  event.preventDefault();
  const run = readRun(continuationRunSelect.value);
  if (!run) return;
  const button = continuationForm.querySelector('button');
  const requester = continuationRequester.value.trim() || '当班值班员';
  let continuationId = null;
  let attemptId = null;
  button.disabled = true;
  try {
    const originReceipt = receiptForRun(run.id, 'partial');
    if (!originReceipt) {
      throw new Error('请先按已返回的四条签发回执，再凭该回执办理续办');
    }
    const { continuation, attempt } = beginContinuation(run.id, {
      receiptId: originReceipt.id,
      requester,
    });
    continuationId = continuation.id;
    attemptId = attempt.id;
    refreshAll(run.id);
    continuationStatus.textContent = `续办 ${shortId(continuationId)} 已发出${SEGMENT_LABELS[1]}请求（${requester}），等待结果`;
    // 让“已发出请求、结果未到”的中间态至少渲染一帧。
    await sleep(0);

    const startedAt = performance.now();
    const second = await fetchSecondSegment();
    continuationStatus.textContent = `续办 ${shortId(continuationId)} 已收到${SEGMENT_LABELS[1]}，正在结算`;
    const settled = await settleContinuation(continuationId, attemptId, {
      ok: true,
      rows: second.rows,
      resources: resourceEntries(startedAt),
    });
    if (settled.adopted) {
      continuationStatus.textContent = `续办 ${shortId(continuationId)} 已取回并采用${SEGMENT_LABELS[1]}，完整复核可签发八条回执`;
    } else {
      continuationStatus.textContent = `续办 ${shortId(continuationId)} 已取回${SEGMENT_LABELS[1]}，但本轮已由另一笔补件用于完整复核；本次补件保留备查`;
    }
  } catch (error) {
    const message = messageOf(error);
    if (continuationId && attemptId) {
      try {
        await settleContinuation(continuationId, attemptId, { ok: false, error: message });
      } catch {
        // 结算失败时保留原始错误给值班员。
      }
      continuationStatus.textContent = `续办 ${shortId(continuationId)} 未取回${SEGMENT_LABELS[1]}：${message}。前四条回执仍可回查`;
    } else {
      continuationStatus.textContent = `未能登记续办：${message}`;
    }
  } finally {
    button.disabled = false;
    refreshAll(run.id);
  }
}

async function submitAcceptance(event) {
  event.preventDefault();
  const run = readRun(runSelect.value);
  if (!run) return;
  const limit = Number(acceptanceForm.elements.limit.value);
  try {
    const issued = await issueReceipt(run.id, limit, { kind: 'run' });
    receipt = issued;
    const kind = issued.kind === 'complete' ? '八条' : '四条';
    acceptanceStatus.textContent = `已签发${kind}回执 · ${issued.resultScope} · ${issued.verdict} · ${issued.transferBytes} / ${limit} B`;
    exportButton.disabled = false;
    refreshAll(issued.runId);
  } catch (error) {
    acceptanceStatus.textContent = messageOf(error);
  }
}

function issueFromContinuation(continuation, attempt) {
  issueReceipt(continuation.runId, Number(acceptanceForm.elements.limit.value), {
    kind: 'continuation',
    continuationId: continuation.id,
    attemptId: attempt.id,
  }).then(issued => {
    receipt = issued;
    acceptanceStatus.textContent = `已签发八条回执 · ${issued.resultScope} · ${issued.verdict} · ${issued.transferBytes} / ${issued.budgetBytes} B`;
    exportButton.disabled = false;
    refreshAll(issued.runId);
  }).catch(error => {
    acceptanceStatus.textContent = messageOf(error);
  });
}

function showReceiptDetail(runId) {
  const receipts = readReceipts().filter(item => item.runId === runId);
  const heading = textElement('p', `本轮回执 ${receipts.length} 份`);
  if (!receipts.length) {
    receiptList.replaceChildren(heading, textElement('p', '本轮还没有签发过回执'));
    receiptDetail.replaceChildren();
    return;
  }
  receiptList.replaceChildren(heading, ...receipts.map(item => {
    const row = textElement('div', `${item.resultScope} · ${item.resultCount} 条 · 传输 ${item.transferBytes} B · ${item.verdict} · 回执 ${shortId(item.id)}`);
    row.className = 'attempt-row';
    const inspect = textElement('button', '查看该回执明细');
    inspect.type = 'button';
    inspect.addEventListener('click', () => showStoredDetail(item.result, item.resources, `${item.resultScope} · 传输 ${item.transferBytes} B`));
    const use = textElement('button', '设为当前导出');
    use.type = 'button';
    use.addEventListener('click', () => {
      receipt = item;
      exportButton.disabled = false;
      acceptanceStatus.textContent = `当前导出：${item.resultScope} · ${item.resultCount} 条`;
    });
    row.append(inspect, use);
    return row;
  }));
}

function showStoredDetail(rows, resources, title, target = receiptDetail) {
  target.replaceChildren(
    textElement('h3', title),
    listOf(rows),
    textElement('h4', '传输记录'),
    listOf(transferRows(resources ?? [])),
  );
}

function refreshContinuations(runId) {
  const continuations = readContinuations(runId);
  if (!continuations.length) {
    continuationList.replaceChildren(textElement('p', '本轮还没有续办'));
    return;
  }
  const pending = pendingContinuations(runId);
  const header = pending.length > 1
    ? textElement('p', `本轮有 ${pending.length} 笔续办同时等待第二段；先到并完成结算的一笔用于完整复核，其余保留备查。`)
    : null;
  const cards = continuations.map(continuation => {
    const card = textElement('div', `${continuation.requester} · ${continuationScopeLine(continuation)} · ${formatContinuationState(continuation.status)}`);
    card.className = 'attempt-card';
    for (const [index, attempt] of continuation.attempts.entries()) {
      const row = textElement('div', `第 ${index + 1} 次补件 · ${formatAttemptState(attempt.state)} · ${attempt.transferBytes ?? 0} B`);
      row.className = 'attempt-row';
      if (attempt.state === 'unadopted' || attempt.state === 'failed') {
        row.append(textElement('p', `保留备查：${attempt.unadoptedReason ?? attempt.error ?? '无附加说明'}`));
      }
      if (attempt.state === 'requesting') {
        row.append(textElement('p', '请求已发出，结果未到；可继续等待，也可由另一人按原回执补办'));
      }
      const actions = document.createElement('div');
      const inspect = textElement('button', '查看该笔补件');
      inspect.type = 'button';
      inspect.disabled = !attempt.rows.length;
      inspect.addEventListener('click', () => showStoredDetail(
        attempt.rows,
        attempt.resources,
        `续办 ${shortId(continuation.id)} · 第 ${index + 1} 次补件 · ${formatAttemptState(attempt.state)}`,
        continuationDetail,
      ));
      actions.append(inspect);
      if (attempt.state === 'adopted') {
        const issueEight = textElement('button', '按这笔补件签发八条回执');
        issueEight.type = 'button';
        issueEight.addEventListener('click', () => issueFromContinuation(continuation, attempt));
        actions.append(issueEight);
      }
      row.append(actions, textElement('span', `补件编号 ${shortId(attempt.id)} · 续办 ${shortId(continuation.id)}`));
      card.append(row);
    }
    return card;
  });
  continuationList.replaceChildren(...(header ? [header, ...cards] : cards));
}

function continuationScopeLine(continuation) {
  const run = readRun(continuation.runId);
  if (run?.recipe === 'table' && run.variant === 'detail') {
    return `${SEGMENT_LABELS[0]} ${continuation.baseRows} 条已保留，本次只补取${SEGMENT_LABELS[1]}`;
  }
  return '本次续办范围';
}

function refreshAll(selectedRunId) {
  const run = readRun(selectedRunId);
  refreshRuns(run ? run.id : undefined);
  if (run) {
    const scope = runScope(run);
    if (scope.kind === 'complete') {
      showRows(run.rows);
      status.textContent = `完整复核已成立 ${run.rows.length} 条，浏览器传输 ${run.transferBytes} B`;
    } else if (scope.kind === 'partial') {
      showPartialSnapshot(run);
    } else {
      status.textContent = `${formatRunState(run.status)}：${run.error ?? '尚无结果'}`;
    }
    showReceiptDetail(run.id);
    refreshContinuations(run.id);
  }
}

exportButton.addEventListener('click', () => {
  if (!receipt) return;
  const link = document.createElement('a');
  link.href = URL.createObjectURL(new Blob([JSON.stringify(receipt, null, 2)], {
    type: 'application/json',
  }));
  link.download = `chunk-trial-${receipt.id}.json`;
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 1000);
});

trialForm.addEventListener('submit', submitTrial);
continuationForm.addEventListener('submit', submitContinuation);
acceptanceForm.addEventListener('submit', submitAcceptance);
runSelect.addEventListener('change', () => refreshAll(runSelect.value));
continuationRunSelect.addEventListener('change', () => {
  continuationDetail.replaceChildren();
  refreshContinuations(continuationRunSelect.value);
});

refreshRuns();
refreshAll(runSelect.value);
