import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { APP_ROOT } from './config.ts';
import { board } from './pipeline.ts';
import { rising } from './snapshots.ts';
import { thresholdFor } from './score.ts';
import { computeHeat } from './cluster.ts';
import { getDigest, listDigests } from './digest.ts';
import { allSources } from './sources.ts';
import { exec, q } from './db.ts';
import type { Radar } from './types.ts';

const OUT = join(APP_ROOT, 'public', 'data');

// 每次都换一个版本号，网页上 app.js/style.css 带 ?v=BUILD，
// 这样浏览器不会拿着上一版脚本去读新版数据（用户看到的「页面没变」就是这个问题）。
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
export function buildGameFocus(limit = 8) {
  const gameAll = board('game', { days: 14, limit: 400, onlyPassing: false });
  const todayStart = new Date();
  todayStart.setHours(0, 0, 0, 0);
  const isToday = (e: { fetched_at?: string | null }) =>
    !!e.fetched_at && new Date(e.fetched_at).getTime() >= todayStart.getTime();
  const fresh = gameAll.filter(isToday).sort((a, b) => b.total - a.total);
  const freshIds = new Set(fresh.map((e) => e.item_id));
  // 今天没有新标的时不留空块：退回最近三天抓到的，仍按时间排。
  const recent = gameAll
    .filter((e) => !freshIds.has(e.item_id))
    .filter((e) => e.fetched_at && new Date(e.fetched_at).getTime() >= Date.now() - 3 * 86_400_000)
    .sort((a, b) => String(b.fetched_at).localeCompare(String(a.fetched_at)) || b.total - a.total);
  // 「今天抓到」本身不是理由。它得有个由头：还没发售（接触窗口）、刚首发、
  // 今天不止一家在说、或者国内刚起量（B站播放）。说不上由头的，留在下面的榜单里，不占焦点位。
  // 光有「它刚上架」不算新动向——Steam 每天新上架几百个没人知道的小透明。
  // 必须有人真的在关注它，才配进焦点：评价数、B站讨论、或多家来源在说。
  // 事实里能读出的「有人在关注」的三个硬信号。播放量先过掉模型自己标注的假匹配。
  const signals = (e: (typeof gameAll)[number]): { sources: number; reviews: number; plays: number } => {
    const facts = e.facts || '';
    const junk = /无关|不相关|误匹配|同名|非本作|不是本作/.test(facts);
    const rv = /累计评价数[：:]\s*(\d+)/.exec(facts);
    const bm = /B站站内搜索：头部\s*\d+\s*条视频合计\s*([\d.]+)\s*万播放/.exec(facts);
    return {
      sources: e.event_sources ?? 0,
      reviews: rv ? Number(rv[1]) : 0,
      plays: bm && !junk ? Number(bm[1]) : 0,
    };
  };
  const attention = (e: (typeof gameAll)[number]): boolean => {
    const s = signals(e);
    // 「有人在看」必须配「有人在玩」：几十万播放但零评价，多半是视频蹭到了别的热门内容。
    return s.sources >= 2 || s.reviews >= 20 || (s.plays >= 20 && s.reviews > 0);
  };
  const reasonOf = (e: (typeof gameAll)[number]): string | null => {
    const label = e.stage_label || '';
    const facts = e.facts || '';
    const junk = /无关|不相关/.test(facts);
    const s = signals(e);
    const ageM = /上线\s*(\d+)\s*天/.exec(label);
    const age = ageM ? Number(ageM[1]) : null;
    const storeOnly = e.source_name === 'Steam 商店' || e.source_name === 'B站 UP 主发现';
    const strong = s.sources >= 2 || s.reviews >= 20 || (s.plays >= 20 && s.reviews > 0);
    // 策展名单是「质量背书」，不是「新鲜度」——IGF 入围名单里两年前的游戏一大把。
    // 所以它只能给「刚发售不到 90 天」的作品当由头，老游戏请走下面的常规判据。
    const curated = /策展|IGF|Wholesome|入围|获奖/i.test(e.source_name || '')
      && age !== null && age <= 90;

    // Steam 每天新上架几百个没人知道的小透明。只有商店页、没人评、国内也没人看，
    // 就不该占焦点位——它留在下面的榜单里，想翻能翻到。
    if (storeOnly && !strong) return null;
    // 品质没有外部证据（评价/评测/实机）就不进焦点：焦点是「今天值得看一眼」，
    // 不是「今天有个新东西上架了」。它们留在下面的榜单里。
    if ((e.quality ?? 0) < 3) return null;
    if (curated) return '策展名单';

    if (s.sources >= 2) {
      // 上线半年的老游戏今天被几篇文章提到，不叫「新发现」。
      if (age !== null && age > 180) return null;
      return `${s.sources} 家在说`;
    }
    // 下面这些是「时间型由头」：还得有人关注才算数
    if (/尚未发售/.test(label)) return strong ? '未发售' : null;
    const m = /首发\s*(\d+)\s*天/.exec(label);
    if (m && Number(m[1]) <= 14) return strong ? `首发 ${m[1]} 天` : null;
    // B站播放量只对小体量成立：GTA6、火焰纹章这种老牌大作，站内几百万播放是历史积累，
    // 不是「国内刚发现它」。所以要求：有 Steam 页面，且评价数在 5000 条以内（真小体量）。
    const small = e.appid && s.reviews > 0 && s.reviews < 5000;
    if (s.plays >= 10 && !junk && small) return `B站 ${s.plays} 万播放`;
    if (/定档|发售日|跳票|开测|试玩|Demo|上架|更新/i.test(e.title)) return strong ? '新动向' : null;
    return null;
  };
  const withReason = [...fresh, ...recent]
    .map((e) => ({ ...e, why: reasonOf(e) }))
    .filter((e) => e.why)
    .sort((a, b) => b.total - a.total); // 有由头之后，仍然按分数排——由头只决定谁进来，不决定顺序
  // 由头不够三条时，允许补「今天首次进库」，但要明说，而不是假装它很新鲜。
  const picked = [...withReason];
  // 凑数只能拿「真的刚上/还没上」的来凑，不能把两年前的游戏塞回来充数——
  // 焦点区空着，比放一条「今天首次进库」的老游戏诚实。
  const isNewish = (e: (typeof gameAll)[number]) =>
    /尚未发售/.test(e.stage_label || '') ||
    (() => {
      const m = /首发\s*(\d+)\s*天/.exec(e.stage_label || '');
      return !!m && Number(m[1]) <= 14;
    })();
  for (const e of [...fresh, ...recent]) {
    if (picked.length >= Math.min(limit, 3)) break;
    if (picked.some((p) => p.item_id === e.item_id)) continue;
    if ((e.quality ?? 0) < 3 || !isNewish(e)) continue;
    const st = e.stage_label || '';
    const nm = /首发\s*(\d+)\s*天/.exec(st);
    picked.push({ ...e, why: /尚未发售/.test(st) ? '未发售' : nm ? `首发 ${nm[1]} 天` : '今天首次进库' });
  }
  return picked.slice(0, limit).map((e) => ({
    ...e,
    fresh: isToday(e) || undefined,
    pass: e.total >= thresholdFor('game', e.tier),
  }));
}

export function exportStatic(): Record<string, number> {
  mkdirSync(OUT, { recursive: true });

  const counts: Record<string, number> = {};

  for (const days of [1, 3, 7, 14]) {
    for (const radar of ['topic', 'game'] as Radar[]) {
      // 导出时把「没过门槛」的也带上，并算好 pass，让网页自己决定收不收。
      // 否则作品队列常常只有两三条，看着像坏了。
      const all = board(radar, { days, limit: 400, onlyPassing: false });
      const watch = radar === 'game' ? watchAppids() : new Set<string>();
      const isWatch = (e: { appid?: number | null }) => !!e.appid && watch.has(String(e.appid));
      // 编辑部圈过的标的一律保留（哪怕分数不够），其余按分数取前 150。
      const picked = all.filter(isWatch);
      // 作品雷达用「证据分」（见 src/evidence.ts），量纲和选题不一样：
      // 分数普遍低、分布窄，所以保留线放到 25；选题仍是五轴分，保留线 55。
      const floor = radar === 'game' ? 25 : 55;
      const rest = all.filter((e) => !isWatch(e)).filter((e) => e.total >= floor).slice(0, Math.max(0, 150 - picked.length));
      const entries = [...picked, ...rest]
        .sort((a, b) => b.total - a.total)
        .map((e) => ({
          ...e,
          watch: isWatch(e) || undefined,
          pass: e.total >= thresholdFor(radar, e.tier),
        }));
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

/** 只保留最近 N 天的条目。GitHub 上要靠这个把仓库体积压住。 */
export function prune(days = 45): { items: number; events: number } {
  const cutoff = new Date(Date.now() - days * 86_400_000).toISOString();
  const before = q<{ n: number }>('SELECT COUNT(*) AS n FROM items')[0]?.n ?? 0;

  exec('DELETE FROM items WHERE COALESCE(published_at, fetched_at) < ?', cutoff);
  exec('DELETE FROM scores WHERE item_id NOT IN (SELECT id FROM items)');
  exec('DELETE FROM prescreen WHERE item_id NOT IN (SELECT id FROM items)');
  // 没有任何条目的事件也一起清掉
  exec('DELETE FROM events WHERE id NOT IN (SELECT DISTINCT event_id FROM items WHERE event_id IS NOT NULL)');

  const after = q<{ n: number }>('SELECT COUNT(*) AS n FROM items')[0]?.n ?? 0;
  const events = q<{ n: number }>('SELECT COUNT(*) AS n FROM events')[0]?.n ?? 0;
  return { items: before - after, events };
}
