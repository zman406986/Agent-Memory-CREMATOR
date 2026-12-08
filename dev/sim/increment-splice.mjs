/**
 * ISSUE-805 S1c. The splice of `docs/plans/2026-11-29-dsh-stored-rebuild/increment-chain.md`
 * section 4, as a pure function on stored log rows. No dsh, no I/O, no write: the chain
 * driver hands the returned rows to the host's `session.append`, one at a time, and the
 * host sets `seq` and `time`.
 *
 * Input. `logRows` is the stored log after a removal block: the vanilla rows through the
 * cut, then `blockRows`. `shift` is the number of rows the block added (the session length
 * after the block minus the rows through the cut). `suffixRows` is the vanilla log after the
 * cut and up to the next cut, with its own seqs.
 *
 * Per suffix row:
 * - a native compaction row (`compaction/start`, `compaction/summary`, `compaction/end`) and
 *   the checkpoint `user/message` replace right after it are never appended; counted;
 * - a host trim (one `compaction/prune` and the `tool/result` replace after it) is appended as
 *   a pair when its node is still on the surface, and dropped and counted when a block hid it;
 * - every other row is appended as recorded.
 *
 * Rewritten, never: the seqs a landed row names — `sourceEventSeqs`, a replace's
 * `surfaceOp.startSeq` and `endSeq`, a prune's `shadowedRange` and `shadowedSeqs` — by the map
 * below. Never rewritten: message ids, call ids, content, stream, turn and step, and the rows
 * of the block. One exception (ISSUE-813): the `usage` of an appended `assistant/message` row
 * is a stand-in (`standInUsage` below), since the vanilla count is the depth of a session the
 * chain is no longer in.
 *
 * ISSUE-805 S1d-2. Which seqs move. The chain log never renumbers a row, and it is the host
 * that numbers an appended row: a row lands at the log's length. So the map from a vanilla seq
 * to its chain seq is read, not guessed, in three parts.
 * - A row through a cut keeps the seq it had when that cut's suffix landed. At the first
 *   splice that is its own seq (it was never moved). At a later splice the rows of an earlier
 *   suffix have already moved by that cut's shift, so `earlier` names each cut before this one
 *   (`{ cutSeq, shift }`, in cut order); the current cut's seq is read off the inputs, never
 *   passed: it is the log's length minus the shift.
 * - A suffix row lands at its own seq plus `shift`, minus the suffix rows dropped before it
 *   (a dropped trim takes no place).
 * - The surface is folded the host's way (see `surfaceOf`): a replace is positional.
 * The three real sessions each hold host trims that name a node before the cut (v1: 12 of
 * 19), so the one-number rule of plan section 4 holds for a suffix row's own seq only while
 * nothing before it was dropped, and fails for what a row names; this module maps each seq
 * by its own segment.
 *
 * The nodes the removal hid: every seq a `compaction/prune` row or a single-node replace row
 * among `blockRows` took off the surface. A suffix row that names one is counted in
 * `citesRemoved`, never thrown away.
 */

const isReplace = row => row.surfaceOp !== null && typeof row.surfaceOp === 'object';
const isNativeCompaction = row => row.type.startsWith('compaction/') && row.type !== 'compaction/prune';

/**
 * The surface as the log left it, as a list of seqs in surface order — the host's own fold
 * (installed dsh-session, `replacementRange` and `applySurfacePlan`). A replace is POSITIONAL:
 * it takes out every node standing from the start node's place to the end node's place,
 * whatever those nodes' seqs are, and takes the first one's place. The surface's order is not
 * the seqs' order: a replacement row lands where the node it replaced stood, so a row with a
 * later seq can stand before one with an earlier seq. (S1d-2 found the seq-range reading
 * wrong on a real log: after one stub-judge cut, three tool-result replacement rows with seqs
 * past the block's range stood before its boundary and stayed on the surface.) A replace
 * whose start or end node is not on the surface is a log the host refuses; it throws here.
 */
export function surfaceOf(logRows) {
  const surface = [];
  for (const row of logRows) {
    if (typeof row.seq !== 'number') continue;
    if (isReplace(row)) {
      const { startSeq, endSeq } = row.surfaceOp;
      const from = surface.indexOf(startSeq);
      if (from === -1) throw new Error(`surface replace: start seq ${startSeq} not found in surface (row ${row.type} at seq ${row.seq})`);
      const to = surface.indexOf(endSeq);
      if (to === -1) throw new Error(`surface replace: end seq ${endSeq} not found in surface (row ${row.type} at seq ${row.seq})`);
      if (from > to) throw new Error(`surface replace: start seq ${startSeq} is after end seq ${endSeq} (row ${row.type} at seq ${row.seq})`);
      surface.splice(from, to - from + 1, row.seq);
    } else if (row.surfaceOp === 'append') surface.push(row.seq);
  }
  return surface;
}

/** Every seq a row names outside its own data: the sources and the span it replaces. */
function namedSeqs(row) {
  const seqs = Array.isArray(row.sourceEventSeqs) ? [...row.sourceEventSeqs] : [];
  if (isReplace(row)) seqs.push(row.surfaceOp.startSeq, row.surfaceOp.endSeq);
  return seqs;
}

function shifted(row, chainSeqOf) {
  const out = { ...row };
  delete out.seq;
  delete out.time;
  if (Array.isArray(row.sourceEventSeqs)) {
    out.sourceEventSeqs = row.sourceEventSeqs.map(chainSeqOf);
  }
  if (isReplace(row)) {
    out.surfaceOp = { ...row.surfaceOp, startSeq: chainSeqOf(row.surfaceOp.startSeq), endSeq: chainSeqOf(row.surfaceOp.endSeq) };
  }
  if (row.type === 'compaction/prune' && row.data !== null && typeof row.data === 'object') {
    out.data = {
      ...row.data,
      shadowedRange: { start: chainSeqOf(row.data.shadowedRange.start), end: chainSeqOf(row.data.shadowedRange.end) },
      shadowedSeqs: Array.isArray(row.data.shadowedSeqs) ? row.data.shadowedSeqs.map(chainSeqOf) : row.data.shadowedSeqs,
    };
  }
  return out;
}

/**
 * The `usage` a spliced reply row carries (ISSUE-813): a STAND-IN for what the provider
 * would have reported on the reduced session, not the vanilla row's own count. Why it is
 * needed: the product's pass trigger reads the usage of the last `assistant/message` row it
 * saw (src/plugin.ts about :5732-5743), and the rule sums `inputTokens + cacheReadTokens +
 * cacheWriteTokens` as the billed prompt (src/usage.ts about :103-107). Kept as recorded, a
 * reply row says the vanilla depth (about 300,000 tokens at c2 and c3), so the rule met its
 * stop line (75% of the window then, 70% since the owner ruling of 2026-11-30) or took the
 * first reading after a pass as a baseline — at every cut.
 *
 * `billed` is this row's vanilla billed prompt minus `removedTokens`: the surface tokens the
 * cuts so far took off the chain, the baseline's `surfaceTokens` minus the chain's at the last
 * cut, both read with the host's meter. The fixed system-and-tools prefix is in both readings
 * and cancels. The host meter's `totalTokens` is never read for this: it is anchored to a
 * usage row, so it would turn in a circle.
 *
 * The split stays in PROPORTION. A provider bills the same share of the prefix to its cache
 * on a smaller prompt, and the product's meter refuses a cached count above the prompt
 * (`packages/core/src/meter/meter.ts`, `inconsistent-usage`), so the two cache counters are
 * scaled down (floor) and the uncached input takes what is left: the three always add to
 * `billed` exactly. `outputTokens` is the model's own answer and is kept. `totalTokens`, when
 * the vanilla row made it prompt plus output, is that sum again — a stale total would be a
 * row the host never writes. Every other field is kept. A row with no usage, or with a count
 * the product's reader refuses, is appended as recorded: it has no reading to stand for.
 */
export function standInUsage(usage, removedTokens) {
  const isCount = (value) => Number.isSafeInteger(value) && value >= 0;
  if (usage === null || typeof usage !== 'object' || Array.isArray(usage)) return usage;
  const input = usage.inputTokens;
  const output = usage.outputTokens;
  const cacheRead = usage.cacheReadTokens ?? null;
  const cacheWrite = usage.cacheWriteTokens ?? null;
  if (!isCount(input) || !isCount(output)
    || (cacheRead !== null && !isCount(cacheRead)) || (cacheWrite !== null && !isCount(cacheWrite))) return usage;
  const vanillaBilled = input + cacheRead + cacheWrite;
  const billed = vanillaBilled - removedTokens;
  if (!isCount(billed)) {
    throw new Error(`increment-splice: the stand-in billed prompt is ${String(billed)} (vanilla ${String(vanillaBilled)}, removed ${String(removedTokens)})`);
  }
  // Integer arithmetic: the product of two counts is exact, so the floor is the floor.
  const scaled = (value) => {
    if (value === null) return null;
    return vanillaBilled === 0 ? 0 : Math.floor((value * billed) / vanillaBilled);
  };
  const out = { ...usage, inputTokens: billed - scaled(cacheRead) - scaled(cacheWrite) };
  if (cacheRead !== null) out.cacheReadTokens = scaled(cacheRead);
  if (cacheWrite !== null) out.cacheWriteTokens = scaled(cacheWrite);
  if (isCount(usage.totalTokens) && usage.totalTokens === vanillaBilled + output) {
    out.totalTokens = billed + output;
  }
  return out;
}

/** The billed prompt a usage row names, the sum the product's rule reads; null when it names none. */
export function billedPromptOf(usage) {
  if (usage === null || typeof usage !== 'object' || Array.isArray(usage)) return null;
  const parts = [usage.inputTokens, usage.cacheReadTokens ?? 0, usage.cacheWriteTokens ?? 0];
  return parts.every((value) => Number.isSafeInteger(value) && value >= 0)
    ? parts[0] + parts[1] + parts[2] : null;
}

/**
 * Plan the suffix rows to append, in two passes. The first pass decides which rows land and
 * simulates the surface as they would; the second numbers the rows that land. A dropped row
 * takes no place in the chain log, so every later suffix row lands earlier than its own seq
 * plus the shift: a row's chain seq is its seq plus the shift minus the rows dropped before
 * it. The first pass reads the surface with provisional seqs (own seq plus the shift); the
 * decisions compare membership only, so the numbering of the second pass cannot move them.
 *
 * `earlier` (optional) names the cuts before this one, `{ cutSeq, shift }` each, in cut
 * order: the first splice passes none.
 *
 * `removedSurfaceTokens` (default 0) is the surface tokens the cuts so far took off the
 * chain (ISSUE-813): every appended `assistant/message` row gets its stand-in `usage`
 * (`standInUsage` above). At 0 the stand-in is the recorded count, field for field.
 *
 * @returns {{ rows: object[], report: object }} `rows` in append order, without `seq` and
 * `time`. `report` holds raw counts: `shift`, `cutSeq`, `appended`, `trimsAppended`,
 * `trimsDropped`, `nativeCompactionRows`, `replacesDropped`, `suffixRows`, `citesRemoved`,
 * `usageStandIns` (the appended reply rows that got a stand-in).
 */
export function planSplice({ logRows, blockRows, shift, suffixRows, earlier = [], removedSurfaceTokens = 0 }) {
  if (!Number.isSafeInteger(shift) || shift < 0) throw new Error(`increment-splice: bad shift ${String(shift)}`);
  // The seq of the last vanilla row through the cut, read off the shift's own definition.
  const cutSeq = logRows.length - shift - 1;
  // One step per cut, in cut order. The rows a cut's own suffix holds moved by the shift of
  // the cut before it (none, for the first cut: those rows were never moved).
  const cuts = [...earlier, { cutSeq, shift }];
  const steps = cuts.map((cut, index) => ({ through: cut.cutSeq, shift: index === 0 ? 0 : cuts[index - 1].shift }));
  /** The chain seq of a vanilla row through the cut: which segment it sits in says how far it moved. */
  const chainSeqThroughCut = (seq) => steps.find((step) => seq <= step.through).shift + seq;
  // The provisional chain seq of a suffix row: own seq plus the shift, before any drop is counted.
  const provisional = (seq) => (seq <= cutSeq ? chainSeqThroughCut(seq) : seq + shift);
  const surface = surfaceOf(logRows);
  const onSurface = (seq) => surface.includes(provisional(seq));
  /** A landed replace takes the place of the first node it covers; the rest of its span leaves. */
  const applyReplace = (startSeq, endSeq, newSeq) => {
    const from = surface.indexOf(startSeq);
    const to = surface.indexOf(endSeq);
    if (from !== -1 && to !== -1) surface.splice(from, to - from + 1, newSeq);
  };

  // The nodes the removal took off the surface, in the chain log's own seqs. A prune row
  // names them: its `shadowedSeqs` is the host's own list of the nodes it took out. A replace
  // row alone is read only when it takes out one node (a tool-result replacement): a span
  // named by two seqs says nothing about the nodes between them, since the surface's order is
  // not the seqs' order — its prune row, if it had one, already named them.
  const removed = new Set();
  for (const row of blockRows) {
    if (row.type === 'compaction/prune' && row.data !== null && typeof row.data === 'object') {
      if (Array.isArray(row.data.shadowedSeqs) && row.data.shadowedSeqs.length > 0) {
        for (const seq of row.data.shadowedSeqs) removed.add(seq);
        continue;
      }
      const { start, end } = row.data.shadowedRange ?? {};
      if (Number.isSafeInteger(start) && Number.isSafeInteger(end)) {
        for (let seq = start; seq <= end; seq++) removed.add(seq);
      }
    }
    if (isReplace(row) && row.surfaceOp.startSeq === row.surfaceOp.endSeq) removed.add(row.surfaceOp.startSeq);
  }

  // ---- pass 1: which suffix rows land
  const report = {
    shift, cutSeq, appended: 0, trimsAppended: 0, trimsDropped: 0,
    nativeCompactionRows: 0, replacesDropped: 0, suffixRows: suffixRows.length, citesRemoved: 0,
    usageStandIns: 0,
  };
  const landed = [];
  const dropped = new Array(suffixRows.length).fill(false);

  let afterNative = false;
  for (let i = 0; i < suffixRows.length; i++) {
    const row = suffixRows[i];
    if (isNativeCompaction(row)) { report.nativeCompactionRows++; dropped[i] = true; afterNative = true; continue; }
    if (afterNative) {
      afterNative = false;
      if (row.type === 'user/message' && isReplace(row)) { report.nativeCompactionRows++; dropped[i] = true; continue; }
    }

    if (row.type === 'compaction/prune') {
      const next = suffixRows[i + 1];
      const pair = next !== undefined && next.type === 'tool/result' && isReplace(next)
        && next.surfaceOp.startSeq === row.data.shadowedRange.start
        && next.surfaceOp.endSeq === row.data.shadowedRange.end;
      const span = pair ? namedSeqs(next) : [row.data.shadowedRange.start, row.data.shadowedRange.end];
      if (span.some(seq => !onSurface(seq))) {
        report.trimsDropped++; dropped[i] = true;
        if (pair) { dropped[i + 1] = true; i++; }
        continue;
      }
      landed.push(i);
      if (pair) {
        landed.push(i + 1);
        applyReplace(provisional(next.surfaceOp.startSeq), provisional(next.surfaceOp.endSeq), provisional(next.seq));
        report.trimsAppended++;
        // The replacement landed here; the loop must not read it again as a lone replace.
        i++;
      }
      continue;
    }

    if (isReplace(row)) {
      if (!onSurface(row.surfaceOp.startSeq) || !onSurface(row.surfaceOp.endSeq)) {
        report.replacesDropped++; dropped[i] = true;
        continue;
      }
      landed.push(i);
      applyReplace(provisional(row.surfaceOp.startSeq), provisional(row.surfaceOp.endSeq), provisional(row.seq));
      continue;
    }

    landed.push(i);
    if (row.surfaceOp === 'append' && typeof row.seq === 'number') surface.push(provisional(row.seq));
  }

  // ---- pass 2: the rows that land, numbered. `dropsBefore[index]` counts the suffix rows
  // dropped before the suffix row at that index.
  const dropsBefore = new Array(suffixRows.length).fill(0);
  for (let i = 1; i < suffixRows.length; i++) dropsBefore[i] = dropsBefore[i - 1] + (dropped[i - 1] ? 1 : 0);
  const firstSuffixSeq = cutSeq + 1;
  const chainSeqOf = (seq) => {
    if (seq <= cutSeq) return chainSeqThroughCut(seq);
    const index = seq - firstSuffixSeq;
    return seq + shift - (index >= 0 && index < suffixRows.length ? dropsBefore[index] : 0);
  };
  const rows = [];
  for (const index of landed) {
    const source = suffixRows[index];
    let row = shifted(source, chainSeqOf);
    // ISSUE-813: a reply row's usage stands for the reduced session, not the vanilla one.
    if (row.type === 'assistant/message' && row.data !== null && typeof row.data === 'object') {
      const standIn = standInUsage(row.data.usage, removedSurfaceTokens);
      if (standIn !== row.data.usage) {
        row = { ...row, data: { ...row.data, usage: standIn } };
        report.usageStandIns++;
      }
    }
    rows.push(row);
    report.appended++;
    if (namedSeqs(source).some(seq => removed.has(chainSeqOf(seq)))) report.citesRemoved++;
  }
  return { rows, report };
}
