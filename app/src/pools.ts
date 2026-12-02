/**
 * 重点游戏的分池。
 *
 * 为什么要分池：以前是一张榜、按一个分数排，结果「还没发售的抢跑标的」和
 * 「上线两个月正在起量的黑马」在同一个池子里比大小——这两件事压根不是同一种判断。
 * 编辑部早上要做的事有三类：
 *
 *   1. 抢跑（upcoming）：还没上线/只有 Demo。价值不在评价数（还没有），而在
 *      「国内有没有人在聊」「有没有策展/垂媒背书」。窗口最早，动作是去要 build。
 *   2. 首发（launch）：上线 1–30 天。看首周口碑与日增评价——卖得动没动，数据会说话。
 *   3. 黑马（surge）：上线 31–180 天、评价还没爆。看 7 天涨速与 B 站有没有新视频——
 *      这是「已经验证过、但国内还没大规模发现」的窗口，最值钱。
 *
 * 名额是固定的（每天各取 Top N，见 config.GAME_POOLS），不按分数门槛卡。
 * 门槛会随分数整体水位漂移，名额不会：每天六条抢跑、八条首发、六条黑马，
 * 编辑扫一眼就知道今天有没有货，不用猜「为什么今天一条都没有」。
 */

import { GAME_HARD, GAME_POOLS, isAnnualFranchise } from './config.ts';
import { parseEvidence } from './evidence.ts';
import type { BoardEntry } from './pipeline.ts';

export type PoolStage = 'upcoming' | 'launch' | 'surge';

export interface PooledEntry extends BoardEntry {
  /** 三池之一。 */
  stage?: PoolStage;
  /** 池内名次分（0–100），和榜上的 total 不是一回事。 */
  stage_score?: number;
  /** 一句话说明它凭什么进这个池。 */
  pool_why?: string;
}

const clamp = (v: number, lo = 0, hi = 1): number => (v < lo ? lo : v > hi ? hi : v);

/** 对数刻度：把 0.1 万–100 万播放压到 0–1。 */
function logNorm(value: number, lo: number, hi: number): number {
  const v = Math.max(value, 0);
  if (v <= lo) return 0;
  return clamp((Math.log10(v) - Math.log10(lo)) / (Math.log10(hi) - Math.log10(lo)));
}

/** 从 facts 里读 B 站相关视频条数（新旧两种写法都认）。 */
function biliVids(facts: string): number {
  const a = /近\s*\d+\s*天\s*(\d+)\s*条相关视频/.exec(facts);
  if (a) return Number(a[1]);
  const b = /B站站内搜索：头部\s*(\d+)\s*条视频合计/.exec(facts);
  if (b) return Number(b[1]);
  return 0;
}

/** 策展/垂媒背书：光有商店页不算。 */
function hasBacking(e: BoardEntry): boolean {
  return /策展|IGF|Wholesome|入围|获奖/i.test(e.source_name || '');
}

function ageOf(e: BoardEntry): number | null {
  const label = e.stage_label || '';
  const m = /(?:上线|首发)\s*(\d+)\s*天/.exec(label);
  if (m) return Number(m[1]);
  if (/尚未发售/.test(label)) return null;
  const ev = parseEvidence(e.facts);
  return ev.ageDays ?? null;
}

/**
 * 缺项归一化：只把「这次真有数据的指标」按权重重算，回到 100 分制。
 * 否则涨速没快照时黑马池每条都凭空少 50 分，看起来像「这游戏很差」——
 * 其实是我们没数据。cap 1.6 是为了防止只剩一项指标时被放大成满分。
 */
function poolScore(parts: { w: number; v: number; has: boolean }[], cap = 1.6): number {
  const avail = parts.filter((p) => p.has).reduce((a, p) => a + p.w, 0) || 100;
  const sum = parts.reduce((a, p) => a + (p.has ? p.w * p.v : 0), 0);
  return sum * Math.min(cap, 100 / avail);
}

export interface PoolInput {
  /** appid → 7 天评价增幅倍数（1.3 = 涨 30%）。没有快照时为空。 */
  growth?: Map<number, number>;
}

/**
 * 分类 + 打分。硬过滤先行（不合格直接返回 null），再按池算分。
 * 返回 null 的条目仍会留在「全部候选」里，只是不进三池。
 */
export function poolOf(e: PooledEntry, input: PoolInput = {}): PooledEntry | null {
  const labelText = `${e.game_key || ''} ${e.games?.[0] || ''} ${e.title || ''}`;
  // 年货换皮：每年一作的体育/竞速/舞蹈授权作，不是「发掘」对象。
  // 不按发行商拦——大厂的全新 IP 仍然要进来。
  if (isAnnualFranchise(labelText)) return null;

  const ev = parseEvidence(e.facts);
  const facts = String(e.facts ?? '');
  const reviewsKnown = ev.reviews != null;
  const reviews = ev.reviews ?? 0;
  const rate = ev.rate ?? null;
  const median = ev.plays ?? 0;
  const vids = biliVids(facts);
  const sources = e.event_sources ?? 0;
  const age = ageOf(e);
  const upcoming = age == null;

  // --- 全局硬过滤：这三类不进入任何池 ---
  if (!upcoming && age !== null && age > GAME_HARD.maxAgeDays) return null;
  if (reviews > GAME_HARD.maxReviews) return null;
  if (rate !== null && reviews >= GAME_HARD.minReviewsForRate && rate < GAME_HARD.minRate) return null;

  const bili = logNorm(median, 0.5, 100);
  const media = clamp(sources / 3);
  const rateNorm = rate == null ? 0.5 : clamp((rate - 60) / 35);

  if (upcoming) {
    // 抢跑：还没有评价，只能看「国内有没有人在聊」和「有没有背书」。
    // 光有「B 站有 N 条」不算——搜索只取前 5 条，条数很容易撞满，得看中位数。
    // 只有「国内有人在聊」还不够——热度能靠大 IP 自带，必须还有一家垂媒/策展背书，
    // 或者至少两家在说。否则大厂手游的量产预热会把这一池占满。
    if (median < 1 || !(sources >= 2 || hasBacking(e))) return null;
    // 但国内热度已经上百万的，是 GTA6 这种不需要我们的东西（大厂自发行/第一方独占），
    // 抢跑池要的是「还没人发现、我们有机会去谈」的作品。
    if (median >= 100) return null;
    const backing = hasBacking(e) ? 1 : media;
    const score = poolScore([
      { w: 50, v: bili, has: median != null },
      { w: 50, v: backing, has: true },
    ]);
    const bits: string[] = [];
    if (median >= 0.5) bits.push(`B站中位数 ${median} 万播放`);
    else if (vids > 0) bits.push(`B站 ${vids} 条相关`);
    if (hasBacking(e)) bits.push('策展/垂媒背书');
    else if (sources > 0) bits.push(`${sources} 家媒体在说`);
    return { ...e, stage: 'upcoming', stage_score: Math.round(score), pool_why: bits.join('；') || '未发售' };
  }

  const a = age ?? 0;
  if (a >= 1 && a <= 30) {
    // 没有评价数就没法判断卖得动不动，别用 0 假装「零评价」。
    if (!reviewsKnown) return null;
    // 首发：卖得动没动看日增评价。
    const daily = reviews / Math.max(a, 1);
    const dailyNorm = logNorm(daily, 0.5, 50);
    const score = poolScore([
      { w: 30, v: rateNorm, has: rate != null },
      { w: 35, v: dailyNorm, has: reviewsKnown },
      { w: 20, v: bili, has: ev.plays != null },
      { w: 15, v: media, has: true },
    ]);
    const bits = [`首发 ${a} 天`, `评价 ${reviewsKnown ? reviews : '未知'}`];
    if (rate !== null) bits.push(`好评 ${rate}%`);
    bits.push(`日增 ${daily.toFixed(0)}`);
    return { ...e, stage: 'launch', stage_score: Math.round(score), pool_why: bits.join('；') };
  }

  if (a >= 31 && a <= 180 && reviews <= GAME_HARD.surgeMaxReviews) {
    const g = e.appid ? input.growth?.get(e.appid) ?? null : null;
    const growNorm = g == null ? 0 : clamp((g - 1) / 0.5);
    // 没有快照时不能把涨速当 0 分算——那是「我们没数据」，不是「它没涨」。
    // 缺项直接不计入分母，剩下的指标按比例撑满 100。
    const score = poolScore([
      { w: 50, v: growNorm, has: g != null },
      { w: 20, v: rateNorm, has: rate != null },
      { w: 20, v: bili, has: ev.plays != null },
      { w: 10, v: media, has: true },
    ]);
    // 没有快照时靠 B 站判断「国内刚起量」：中位数要有量、条数也要够，
    // 单看 vids 没意义（搜索只取前 5 条，容易刚好等于 5）。
    const admitted = (g != null && g >= 1.15) || (median >= 1 && vids >= 3);
    const bits = [`上线 ${a} 天`, `评价 ${reviewsKnown ? reviews : '未知'}`];
    if (g != null) bits.push(`7 天涨 ${Math.round((g - 1) * 100)}%`);
    if (vids > 0) bits.push(`B站近 14 天 ${vids} 条`);
    if (!admitted) return null;
    return { ...e, stage: 'surge', stage_score: Math.round(score), pool_why: bits.join('；') };
  }

  return null;
}

/** 归一化作品名：去掉书名号/括号补注（「足球经理27（Football Manager 27」和「足球经理27」是同一款）。 */
function normName(e: PooledEntry): string {
  const raw = e.game_key || e.games?.[0] || '';
  return raw
    .split(/[（(【\[]/)[0]
    .replace(/[《》「」『』()（）\s]/g, '')
    .replace(/[。．.！!？?、,，~～：:·—-]+$/g, '')
    .toLowerCase();
}

export interface Pools {
  upcoming: PooledEntry[];
  launch: PooledEntry[];
  surge: PooledEntry[];
  /** 落选但有编辑部 watch 标记的，单独留着。 */
  watch: PooledEntry[];
  all: PooledEntry[];
}

/** 分池 + 每池取固定名额。 */
export function buildPools(entries: PooledEntry[], input: PoolInput = {}, watch?: Set<string>): Pools {
  const buckets: Record<PoolStage, PooledEntry[]> = { upcoming: [], launch: [], surge: [] };
  const watchList: PooledEntry[] = [];

  // 同一款游戏只留一条：不同媒体写同一款、名字带不带副标题，会占掉两个名额。
  const best = new Map<string, PooledEntry>();
  for (const e of entries) {
    const pooled = poolOf(e, input);
    if (!pooled?.stage) {
      if (watch && e.appid && watch.has(String(e.appid))) watchList.push(e);
      continue;
    }
    const key = `${pooled.stage}|${normName(pooled)}`;
    const prev = best.get(key);
    if (!prev || (pooled.stage_score ?? 0) > (prev.stage_score ?? 0)) best.set(key, pooled);
    else prev.also = (prev.also ?? 1) + 1;
  }
  for (const e of best.values()) buckets[e.stage as PoolStage].push(e);

  const quotas: Record<PoolStage, number> = {
    upcoming: GAME_POOLS.upcomingTop,
    launch: GAME_POOLS.launchTop,
    surge: GAME_POOLS.surgeTop,
  };
  for (const key of Object.keys(buckets) as PoolStage[]) {
    buckets[key].sort((a, b) => (b.stage_score ?? 0) - (a.stage_score ?? 0) || b.total - a.total);
    buckets[key] = buckets[key].slice(0, quotas[key]);
  }

  return {
    upcoming: buckets.upcoming,
    launch: buckets.launch,
    surge: buckets.surge,
    watch: watchList,
    all: [...buckets.upcoming, ...buckets.launch, ...buckets.surge],
  };
}
