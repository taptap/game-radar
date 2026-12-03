/**
 * 只重刷「外部事实」（Steam + B 站），不重新打分、不调模型。
 *
 * 为什么需要：facts 是打分那一刻写进库的字符串，池子（pools.ts）读的就是它。
 * 所以「Steam 当时没查到」这个结论会跟着这条分数一直走下去——
 * 后来 games 表补上了 appid，池子也不会自己变。要让它变，只能把 facts 重写一遍。
 *
 * 用法：
 *   node scripts/refresh-game-facts.mjs --dry            # 预览：改多少条
 *   node scripts/refresh-game-facts.mjs --min=40         # 只刷近 14 天、总分 >= 40 的
 *   node scripts/refresh-game-facts.mjs --days=30 --min=0
 */
import { q } from '../src/db.ts';
import { factsLine, lookupGame } from '../src/steam.ts';
import { biliHeatFor, biliLine } from '../src/heat.ts';

const arg = (k, d) => {
  const hit = process.argv.find((x) => x.startsWith(`--${k}=`));
  return hit ? hit.split('=')[1] : d;
};
const dry = process.argv.includes('--dry');
const days = Number(arg('days', '14'));
const min = Number(arg('min', '40'));
const APP_RE = /store\.steampowered\.com\/app\/(\d+)/i;

const rows = q(
  `SELECT s.item_id, s.total, s.facts, p.game_name, p.game_name_alt, i.url, i.summary, g.steam_appid
   FROM scores s
   JOIN items i ON i.id = s.item_id
   LEFT JOIN prescreen p ON p.item_id = s.item_id AND p.radar = 'game'
   LEFT JOIN games g ON g.name = p.game_name
   WHERE s.radar = 'game'
     AND COALESCE(i.published_at, i.fetched_at) >= datetime('now', ?)
     AND s.total >= ?`,
  `-${days} days`,
  min
);

/** 只处理「没有 Steam 事实」的那批，已经是好事实的不要重复烧请求。 */
const need = rows.filter((r) => {
  const f = r.facts || '';
  return !f.includes('Steam 页面为《') || /未检索到/.test(f);
});

/** 按游戏名归并：同一款有多条新闻时，一次查询写回多条。 */
const byName = new Map();
for (const r of need) {
  const name = (r.game_name || r.game_name_alt || '').trim();
  if (!name) continue;
  if (!byName.has(name)) byName.set(name, { appid: null, ids: [] });
  const g = byName.get(name);
  g.ids.push(r.item_id);
  if (!g.appid) g.appid = APP_RE.exec(`${r.url} ${r.summary ?? ''}`)?.[1] ?? (r.steam_appid || null);
  if (!g.appid) {
    // 预筛给的名字常比 games 表短（「世界虚幻管理联盟」vs「世界虚幻管理联盟：WPCA」，
    // 或者反过来带副标题），精确 join 因此漏掉。用前缀兜一层。
    const hit = q(
      `SELECT steam_appid FROM games
       WHERE steam_appid IS NOT NULL AND (name = ? OR ? LIKE name || '%' OR name LIKE ? || '%')
       ORDER BY length(name) DESC LIMIT 1`,
      name,
      name,
      name
    )[0];
    if (hit?.steam_appid) g.appid = hit.steam_appid;
  }
}

console.log(`候选 ${rows.length} 条（近 ${days} 天、总分 >= ${min}），其中缺 Steam 事实 ${need.length} 条 / ${byName.size} 款`);
if (dry) {
  for (const [name, g] of [...byName].slice(0, 25)) console.log(`  ${name} × ${g.ids.length}${g.appid ? `（appid ${g.appid}）` : ''}`);
  console.log('--dry：未联网、未写库。');
  process.exit(0);
}

let ok = 0;
let changed = 0;
let skipped = 0;
for (const [name, g] of byName) {
  // 没有 appid 的一律跳过：这类名字只能靠模型猜别名（GTA6 / 上古卷轴6 都没上架），
  // 本脚本按约定不产生任何 LLM 调用。它们的旧 facts 原样留着。
  if (!g.appid) {
    skipped++;
    continue;
  }
  let steam = '';
  try {
    const f = await lookupGame(name, { appid: g.appid });
    steam = factsLine(f);
  } catch (e) {
    console.log(`[steam] ${name}：${e instanceof Error ? e.message : String(e)}`);
  }
  let bili = '';
  try {
    const h = await biliHeatFor(name);
    if (h && h.top.length) bili = biliLine(h, name);
  } catch {
    /* B 站查不到就不写这一段 */
  }
  const facts = [steam, bili].filter(Boolean).join('｜');
  if (!facts) continue;
  ok++;
  for (const id of g.ids) {
    const old = q('SELECT facts FROM scores WHERE item_id = ? AND radar = ?', id, 'game')[0]?.facts;
    q('UPDATE scores SET facts = ? WHERE item_id = ? AND radar = ?', facts, id, 'game');
    if (old !== facts) changed++;
  }
}
console.log(`完成：${ok}/${byName.size} 款查到事实，改写 ${changed} 条分数，跳过无 appid ${skipped} 款。接着跑 node src/cli.ts export`);
