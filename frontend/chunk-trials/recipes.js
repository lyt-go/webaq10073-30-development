export const recipeLabels = {
  trace: '依赖路径核对',
  compare: '产物差异核对',
  explain: '双语办理交接',
  table: '分段体积报告',
  digest: '校验制品摘要',
};

const eligibleEdges = [
  ['工作台', '监测概览'], ['监测概览', '运行样本'], ['工作台', '签发回执'],
  ['签发回执', '运行样本'], ['运行样本', '归属表'], ['归属表', '公开样本'],
];

async function trace(variant) {
  const { canonicalPaths } = await import('./trace-paths.js');
  const routes = canonicalPaths(eligibleEdges, '工作台', '运行样本');
  if (variant === 'detail') {
    const { default: ownership } = await import('./owner-annotations.json');
    return routes.map(route => `${route.join(' → ')} · ${ownership[route[1]]}`);
  }
  return routes.map(route => route.join(' → '));
}

async function compare(variant) {
  const { default: previous } = await import('./comparison-previous.json');
  const { default: proposed } = await import('./comparison-proposed.json');
  return Object.keys(proposed).flatMap(name => {
    const delta = proposed[name] - (previous[name] ?? 0);
    return delta || variant === 'detail' ? [`${name} · ${delta} B`] : [];
  });
}

async function explain(variant) {
  const { default: chinese } = await import('./handover-zh.json');
  if (variant === 'interactive') return Object.values(chinese);
  const { default: english } = await import('./handover-en.json');
  return Object.entries(chinese).map(([key, message]) => `${message} / ${english[key]}`);
}

// 「分段体积报告 · 完整复核」由两段组成：第一段登记表先到，第二段登记表随后取回。
// 两段各自返回；第一段返回后即可单独签发四条范围明确的回执。
export const SEGMENT_LABELS = ['第一段登记表', '第二段登记表'];

function segmentRows(segment) {
  return segment.map(({ name, bytes }) => `${name} · ${bytes} B`);
}

export async function reportSegments(variant, onSegment) {
  const { default: first } = await import('./register-first.json');
  const firstSegment = { index: 1, rows: segmentRows(first) };
  onSegment?.(firstSegment, [firstSegment]);
  if (variant !== 'detail') return [firstSegment];
  const { default: second } = await import('./register-second.json');
  const secondSegment = { index: 2, rows: segmentRows(second) };
  onSegment?.(secondSegment, [firstSegment, secondSegment]);
  return [firstSegment, secondSegment];
}

async function table(variant) {
  const segments = await reportSegments(variant);
  return segments.flatMap(segment => segment.rows);
}

// 续办只补取第二段；第一段的条目与传输记录保持原样。
export async function fetchSecondSegment() {
  const { default: second } = await import('./register-second.json');
  return { index: 2, rows: segmentRows(second) };
}

async function digest(variant) {
  const { checksumRows } = await import('./checksum.js');
  const { default: first } = await import('./register-first.json');
  if (variant === 'interactive') return checksumRows(first);
  const { default: second } = await import('./register-second.json');
  return checksumRows([...first, ...second]);
}

export const recipes = { trace, compare, explain, table, digest };
