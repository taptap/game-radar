import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { APP_ROOT } from './config.ts';

import { board } from './pipeline.ts';
import { buildPools } from './pools.ts';
import { rising } from './snapshots.ts';
import { thresholdFor } from './score.ts';
import { computeHeat } from './cluster.ts';
import { getDigest, listDigests } from './digest.ts';
import { allSources } from './sources.ts';
import { exec, q } from './db.ts';
import type { Radar } from './types.ts';

const OUT = join(APP_ROOT, 'public', 'data');

/** 24 小时、3 天、7 天…这些时间单位在选题里不是「标签」，是价值本身。 */
const HOUR = 3_600_000;

/**
 * 选题的时间衰减。
 *
 * 编辑部早上翻选题，和「这条新闻写过没有」一样重要的是「它还新不新」：
 * 一条 5 天前的 90 分，实际价值不如今天早上 78 分——因为读者已经刷到过了。
 * 但库里的 total 是「这条内容值不值得做」的纯判断，不该被时间污染（重算会串），
 * 所以衰减只发生在导出排序这一层：写一个 display_score，库里分数一动不动。
 *
 * 曲线（用户定的）：
 *   ≤1 天     不扣
 *   1–3 天    每天 −2
 *   >3 天     先累计 −4，之后每天再 −4（4 天 = −4，5 天 = −8，6 天 = −12 …）
 */
function decayPenalty(publishedAt: string | null, now = Date.now()): number {
  if (!publishedAt) return 0;
  const t = Date.parse(publishedAt);
  if (!Number.isFinite(t)) return 0;
  const days = Math.max(0, (now - t) / 86_400_000);
  if (days <= 1) return 0;
  if (days <= 3) return (days - 1) * 2;
  return 4 + (days - 3) * 4;
}

/** 选题榜排序分：原始分减去时间衰减，别掉到 0 以下。 */
function displayScore(e: { total: number; published_at?: string | null }, now = Date.now()): number {
  return Math.max(0, Math.round((Number(e.total) - decayPenalty(e.published_at ?? null, now)) * 10) / 10);
}

/** 作品名归一化：`《GTA 6》`、`GTA6`、`GTA 6` 是同一款，别让同一款屠榜。 */
function normGame(raw: string): string {
  return raw
    .split(/[（(【\[]/)[0]
    .replace(/[《》「」『』()（）【】\s·・._—-]/g, '')
    .toLowerCase();
}

/**
 * 多样性限流：同一款游戏的选题最多占这么多席位。
 *
 * 为什么要分两段：一款热度游戏同时在吵三件事（发售日、口碑、退款），
 * 三条都是好选题，全塞进前 15 会把别的题材挤没；
 * 但直接删又太狠——它们确实值得做，只是不该都在第一屏。所以超额的部分顺延到后面。
 *
 *   整榜同游戏 ≤ MAX_ALL（5）
 *   前 15 名同游戏 ≤ MAX_TOP（2）
 */
const MAX_ALL = 5;
const MAX_TOP = 2;

function diversify<T extends { games?: string[]; game_key?: string | null; title: string }>(
  sorted: T[],
  topN = 15
): T[] {
  const head: T[] = [];
  const deferred: T[] = [];
  const all = new Map<string, number>();
  const top = new Map<string, number>();

  for (const e of sorted) {
    // 一条内容可能带多个别名（`GTA 6` / `侠盗猎车手6` / `Grand Theft Auto VI`），
    // 而另一条只带其中一个。按「任意别名撞上限就算同一款」计数，
    // 中文名和英文名才不会各算一票——《GTA 6》和《侠盗猎车手6》就是这样漏过去的。
    const names = Array.from(
      new Set(
        (e.games?.length ? e.games : [e.game_key || ''])
          .map((n) => normGame(String(n ?? '')))
          .filter(Boolean)
      )
    );
    const maxOf = (m: Map<string, number>) => (names.length ? Math.max(...names.map((n) => m.get(n) ?? 0)) : 0);
    if (names.length && maxOf(all) >= MAX_ALL) continue;
    const inTop = head.length < topN;
    if (names.length && inTop && maxOf(top) >= MAX_TOP) {
      deferred.push(e);
      continue;
    }
    if (names.length) {
      for (const n of names) {
        all.set(n, (all.get(n) ?? 0) + 1);
        if (inTop) top.set(n, (top.get(n) ?? 0) + 1);
      }
    }
    head.push(e);
  }
  return [...head, ...deferred];
}

function stampAssets(): void {
  const build = String(Date.now());
  const file = join(APP_ROOT, 'public', 'index.html');
  const html = readFileSync(file, 'utf8');
  const next = html
    .replace(/href="style\.css(\?v=\d+)?"/, `href="style.css?v=${build}"`)
    .replace(/src="app\.js(\?v=\d+)?"/, `src="app.js?v=${build}"`);
  if (next !== html) writeFileSync(file, next);
}

function write(name: string, data: unknown): void {
  writeFileSync(join(OUT, name), JSON.stringify(data));
}

/**
 * 导出静态数据。给「没有常开机器」的用法：GitHub Actions 定时跑完，
 * 把结果写成 JSON 一起提交，看板就变成纯静态页，任何静态托管都能放。
 */
/** 编辑部在 Slack 里圈过的作品（appid）。这些标的不该因为分数低就从看板上消失。 */
function watchAppids(): Set<string> {
  try {
    const p = join(APP_ROOT, 'slack-appids.txt');
    return new Set(
      readFileSync(p, 'utf8')
        .split(/\n/)
        .map((x) => x.trim())
        .filter((x) => /^\d+$/.test(x))
    );
  } catch {
    return new Set();
  }
}

/**
 * 重点游戏的「今日焦点」：不看分数，按「今天新抓到」排。
 * 编辑部要的是「今天冒出来什么新标的」，而不是「历史上分最高的是谁」——
 * 后者已经由下面的榜单负责了。
 */
export function buildGameFocus(limit = 4) {
  // 「今日焦点」= 三池里今天最该先看的那几条。
  // 以前它是另一套由头系统（今天抓到 / 几家在说 / B站播放），和榜单两套逻辑互相打架：
  // 同一个作品可能进焦点却不进池，或者反过来。现在只留一条路径。
  const all = board('game', { days: 14, limit: 400, onlyPassing: false });
  const pools = buildPools(all, { growth: growthMap() }, watchAppids());
  const picked = [...pools.upcoming, ...pools.launch, ...pools.surge].slice(0, limit);
  return picked.map((e) => ({ ...e, why: e.pool_why, total: e.stage_score ?? e.total, pass: true }));
}

/** 7 天评价数增幅（appid → ratio）。没有足够快照时是空 Map。 */
function growthMap(): Map<number, number> {
  const map = new Map<number, number>();
  for (const r of rising({ days: 7, minReviews: 1, limit: 2000 })) {
    if (r.appid && Number.isFinite(r.ratio)) map.set(Number(r.appid), Number(r.ratio));
  }
  return map;
}

export function exportStatic(): Record<string, number> {
  mkdirSync(OUT, { recursive: true });

  const counts: Record<string, number> = {};

  // 涨速：7 天评价数增幅。没有足够快照时是空 Map，池 C 会降级用 B 站补位。
  const growth = growthMap();
  const watch = watchAppids();

  for (const days of [1, 3, 7, 14]) {
    for (const radar of ['topic', 'game'] as Radar[]) {
      // 导出时把「没过门槛」的也带上，并算好 pass，让网页自己决定收不收。
      // 否则作品队列常常只有两三条，看着像坏了。
      const all = board(radar, { days, limit: 400, onlyPassing: false });
      const isWatch = (e: { appid?: number | null }) => !!e.appid && watch.has(String(e.appid));

      let entries: Array<Record<string, unknown>>;
      if (radar === 'game') {
        // 重点游戏不再「一张榜按分数排」：分三池，每天各取固定名额（见 src/pools.ts）。
        const pools = buildPools(all, { growth }, watch);
        const seen = new Set<number>();
        entries = [...pools.all, ...pools.watch]
          .filter((e) => (seen.has(e.item_id) ? false : (seen.add(e.item_id), true)))
          .map((e) => ({
            ...e,
            watch: isWatch(e) || undefined,
            // 进池就是「今天该看的」；watch 里的是编辑部圈过但今天不进池的，标成未过。
            pass: !!e.stage,
          }));
      } else {
        // 选题仍按五轴分 + 门槛，只是把没过门槛的一并带出来给「含未过门槛」开关用。
        // 时间衰减只写进 display_score（排序与展示都看它），库里的 total 不动。
        // 前端卡片仍显示原始选题分——界面保持干净，排序由发布时间自己解释。
        const now = Date.now();
        const scored = all
          .filter((e) => e.total >= 55)
          .map((e) => ({ ...e, display_score: displayScore(e, now) }));
        // 先按衰减分排，再做多样性限流（同游戏前 15 名 ≤2、整榜 ≤5，超额顺延）。
        scored.sort((a, b) => b.display_score - a.display_score || b.total - a.total);
        entries = diversify(scored)
          .slice(0, 150)
          .map((e) => ({
            ...e,
            pass: e.total >= thresholdFor(radar, e.tier),
          }));
      }

      // 重点游戏按池顺序输出（抢跑 → 首发 → 黑马 → watch），这样前端不用再排一遍；
      // 选题仍按分数。
      if (radar === 'game') {
        const order: Record<string, number> = { upcoming: 0, launch: 1, surge: 2 };
        entries.sort(
          (a, b) =>
            (order[String(a.stage ?? '')] ?? 3) - (order[String(b.stage ?? '')] ?? 3) ||
            Number(b.stage_score ?? 0) - Number(a.stage_score ?? 0)
        );
      } else {
        // 上面已经按 display_score 排好并限流，这里不再重排——重排会把限流结果打回去。
        entries.sort((a, b) => Number(b.display_score ?? 0) - Number(a.display_score ?? 0));
      }
      write(`${radar}-${days}.json`, { radar, days, entries });
      if (days === (radar === 'game' ? 14 : 3)) counts[radar] = entries.filter((e) => e.pass).length;
    }
  }

  const allHeat = computeHeat();
  const hot = allHeat.slice(0, 40);
  write('hot.json', hot);
  counts.hot = hot.length;

  // 今日必知：不看分数，也不按热度排——按「有几个人在说」排。
  // 热度会随 48 小时半衰掉下去，但「五家媒体都在写」这件事本身不会一夜蒸发。
  // 「今日必知」= 真有多家在说，而且至少有两家游戏垂类媒体在说。
  // 一道闸门（≥1 家）不够：游民星空/3DM 会转发娱乐社会新闻，一条皮草抵制也能凑 1 家；
  // 两道（≥2 家）才说明游戏圈内部真的在传，而不是热搜顺带被抄了一条。
  const mustKnow = allHeat
    .filter((e) => e.sources >= 3 && e.media >= 2)
    .sort((a, b) => b.sources - a.sources || b.heat - a.heat)
    .slice(0, 8);
  write('mustknow.json', mustKnow);
  counts.mustknow = mustKnow.length;

  // 涨幅榜：绝对值榜被 3A 占满，涨幅才是「刚起来」的信号。
  // 需要几天快照才有数据，所以空数组是正常状态，前端据此隐藏整块。
  const risingRows = rising({ days: 7, minReviews: 10, limit: 12 });
  write('rising.json', risingRows);
  counts.rising = risingRows.length;

  // 重点游戏的「今日焦点」：不看分数，按「今天新抓到」排。
  // 编辑部要的是「今天冒出来什么新标的」，而不是「历史上分最高的是谁」——
  // 后者已经由下面的榜单负责了。
    const gameFocus = buildGameFocus();
  write('game-focus.json', gameFocus);
  counts.gameFocus = gameFocus.length;

  const digests = listDigests(60);
  write('digests.json', digests);
  counts.digests = digests.length;

  stampAssets();

  if (digests.length) {
    const latest = digests[0];
    write('digest-latest.json', { date: latest.date, markdown: getDigest(latest.date) });
    // 日报历史，供静态页切换
    const history = digests.slice(0, 14).map((d) => ({ date: d.date, markdown: getDigest(d.date) }));
    write('digest-history.json', history);
  }

  const stats = {
    items: q<{ n: number }>('SELECT COUNT(*) AS n FROM items')[0]?.n ?? 0,
    events: q<{ n: number }>('SELECT COUNT(*) AS n FROM events')[0]?.n ?? 0,
    sources: q<{ n: number }>('SELECT COUNT(*) AS n FROM sources WHERE enabled = 1')[0]?.n ?? 0,
    scored: q<{ n: number }>('SELECT COUNT(*) AS n FROM scores')[0]?.n ?? 0,
    // 只认已经发生的时刻：Steam 未发售作品的发售日会混进来，让「最新」显示成未来
    latest_item:
      q<{ ts: string }>(
        `SELECT COALESCE(published_at, fetched_at) AS ts FROM items
         WHERE COALESCE(published_at, fetched_at) <= ?
         ORDER BY COALESCE(published_at, fetched_at) DESC LIMIT 1`,
        new Date().toISOString()
      )[0]?.ts ?? null,
    generated_at: new Date().toISOString(),
  };
  write('stats.json', stats);
  write('sources.json', allSources());

  return counts;
}

/**
 * 只保留最近 N 天的条目。GitHub 上要靠这个把仓库体积压住。
 *
 * 除了条目本身，还有三张「只增不减」的表要顺手收一下：
 * - `snapshots` 是涨速的唯一数据源，留半年足够算 7 天/30 天涨幅；
 * - `runs` 只是运行日志，90 天前的没有回看价值；
 * - `alias_cache` 有 TTL（命中 30 天 / 确认查不到 7 天），过期行永远读不到，纯占地方。
 */
export function prune(days = 45): {
  items: number;
  events: number;
  snapshots: number;
  runs: number;
  alias: number;
} {
  const now = Date.now();
  const cutoff = new Date(now - days * 86_400_000).toISOString();
  const before = q<{ n: number }>('SELECT COUNT(*) AS n FROM items')[0]?.n ?? 0;

  exec('DELETE FROM items WHERE COALESCE(published_at, fetched_at) < ?', cutoff);
  exec('DELETE FROM scores WHERE item_id NOT IN (SELECT id FROM items)');
  exec('DELETE FROM prescreen WHERE item_id NOT IN (SELECT id FROM items)');
  // 没有任何条目的事件也一起清掉
  exec('DELETE FROM events WHERE id NOT IN (SELECT DISTINCT event_id FROM items WHERE event_id IS NOT NULL)');

  // snapshots.day 是 'YYYY-MM-DD' 字符串，按字典序和日期边界比较
  const snapshotCutoff = new Date(now - 180 * 86_400_000).toISOString().slice(0, 10);
  const snaps = q<{ n: number }>('SELECT COUNT(*) AS n FROM snapshots')[0]?.n ?? 0;
  exec('DELETE FROM snapshots WHERE day < ?', snapshotCutoff);
  const snapsAfter = q<{ n: number }>('SELECT COUNT(*) AS n FROM snapshots')[0]?.n ?? 0;

  const runsCutoff = new Date(now - 90 * 86_400_000).toISOString();
  const runsBefore = q<{ n: number }>('SELECT COUNT(*) AS n FROM runs')[0]?.n ?? 0;
  exec('DELETE FROM runs WHERE started_at < ?', runsCutoff);
  const runsAfter = q<{ n: number }>('SELECT COUNT(*) AS n FROM runs')[0]?.n ?? 0;

  // 和 steam.ts 里 readAlias() 的 TTL 保持一致：命中 30 天、确认查不到 7 天
  const hitCutoff = new Date(now - 30 * 86_400_000).toISOString();
  const missCutoff = new Date(now - 7 * 86_400_000).toISOString();
  const aliasBefore = q<{ n: number }>('SELECT COUNT(*) AS n FROM alias_cache')[0]?.n ?? 0;
  exec(
    'DELETE FROM alias_cache WHERE (appid IS NOT NULL AND at < ?) OR (appid IS NULL AND at < ?)',
    hitCutoff,
    missCutoff
  );
  const aliasAfter = q<{ n: number }>('SELECT COUNT(*) AS n FROM alias_cache')[0]?.n ?? 0;

  const after = q<{ n: number }>('SELECT COUNT(*) AS n FROM items')[0]?.n ?? 0;
  const events = q<{ n: number }>('SELECT COUNT(*) AS n FROM events')[0]?.n ?? 0;
  return {
    items: before - after,
    events,
    snapshots: snaps - snapsAfter,
    runs: runsBefore - runsAfter,
    alias: aliasBefore - aliasAfter,
  };
}
