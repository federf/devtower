// Time suggestions from the user's own Claude prompts. Activity becomes blocks per ticket (or thread);
// the pauses between two stretches of activity are offered as possible meetings. Pure: nothing is saved here.

const MIN = 60_000;
const IDLE = 15 * MIN; // a longer silence ends a stretch of activity
const SWITCH = 15 * MIN; // shorter detours to another task stay in the current block
const MIN_BLOCK = 10 * MIN;
const MIN_GAP = 20 * MIN;
const MAX_GAP = 180 * MIN; // longer than this is time away, not a meeting
const RESEARCH = /investig|revis|analiz|diagnos|debug|logs?\b|error|por qu[eé]/i;

const stretches = (prompts) => {
  const out = [];
  for (const p of [...prompts].sort((a, b) => a.at - b.at)) {
    const last = out[out.length - 1];
    if (last && p.at - last.end <= IDLE) { last.prompts.push(p); last.end = p.at; }
    else out.push({ start: p.at, end: p.at, prompts: [p] });
  }
  return out;
};

const blocksOf = (stretch) => {
  const runs = [];
  for (const p of stretch.prompts) {
    const last = runs[runs.length - 1];
    if (last?.task.key !== p.key) {
      if (last) last.end = p.at;
      runs.push({ start: p.at, end: p.at, task: p });
    } else last.end = p.at;
  }
  const blocks = [];
  for (const run of runs) {
    const last = blocks[blocks.length - 1];
    if (last && (last.task.key === run.task.key || run.end - run.start < SWITCH)) last.end = run.end;
    else if (last && last.end - last.start < SWITCH) Object.assign(last, { end: run.end, task: run.task });
    else blocks.push({ ...run });
  }
  return blocks;
};

const describe = ({ ticket, title }) => (ticket && !title.includes(ticket) ? `[${ticket}]: ${title}` : title);

// removes the busy ranges from a block; what is left may be several pieces
const subtract = (block, busy) => busy.reduce((pieces, b) => pieces.flatMap((p) => {
  if (b.end <= p.start || b.start >= p.end) return [p];
  return [{ ...p, end: b.start }, { ...p, start: b.end }].filter((x) => x.end > x.start);
}), [block]);

export const buildSuggestions = ({ prompts = [], busy = [] }) => {
  const active = stretches(prompts);
  const work = active.flatMap(blocksOf).map(({ start, end, task }) => ({ start, end, kind: 'session',
    label: RESEARCH.test(task.title) ? 'investigacion' : 'desarrollo', description: describe(task) }));
  const gaps = active.slice(1).map((next, i) => ({ start: active[i].end, end: next.start, kind: 'gap', label: 'meeting', description: 'Reunión' }))
    .filter((g) => g.end - g.start >= MIN_GAP && g.end - g.start <= MAX_GAP && new Date(g.start).toDateString() === new Date(g.end).toDateString());
  const taken = busy.map((b) => ({ start: Date.parse(b.start), end: Date.parse(b.end) }));
  return [...work, ...gaps].flatMap((block) => subtract(block, taken))
    .filter((b) => b.end - b.start >= (b.kind === 'gap' ? MIN_GAP : MIN_BLOCK))
    .sort((a, b) => b.start - a.start)
    .map((b) => ({ ...b, start: new Date(b.start).toISOString(), end: new Date(b.end).toISOString() }));
};
