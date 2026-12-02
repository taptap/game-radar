const $ = (s, el = document) => el.querySelector(s);
const esc = (s) =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const AXIS_LABEL = {
  quirk: '谈资',
  reach: '外溢',
  window: '时机',
  craft: '可做',
  fit: '匹配',
  quality: '品质',
  category: '品类',
  business: '商业',
  momentum: '势能',
  landing: '落地',
};

function relTime(iso) {
  if (!iso) return '时间未知';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '时间未知';
  const min = Math.floor((Date.now() - d.getTime()) / 60000);
  if (min < 0) return d.toLocaleDateString('zh-CN');
  if (min < 60) return `${min} 分钟前`;
  const h = Math.floor(min / 60);
  if (h < 24) return `${h} 小时前`;
  const days = Math.floor(h / 24);
  return days < 30 ? `${days} 天前` : d.toLocaleDateString('zh-CN');
}

const DEFAULT_DAYS = { topic: 3, game: 14 };
const DAY_TEXT = { 1: '近 24 小时', 3: '近 3 天', 7: '近 7 天', 14: '近 14 天' };
const state = {
  view: 'topic', days: 3, all: false, cache: new Map(), static: false, mustknow: null,
  // 重点游戏的池子筛选（all / upcoming / launch / surge）
  pool: 'all',
  // 选题默认只放 15 条，展开才全量
  topicOpen: false,
  // 只看标星
  starOnly: false,
};

/**
 * 本地工作台状态：标星与隐藏都只存在这台浏览器里，不上传、不进库。
 * 键格式 `star:<item_id>` / `hide:<item_id>`，一个对象装两种，便于一次读写。
 */
const FLAG_KEY = 'radar.flags.v1';
function flagsAll() {
  try { return JSON.parse(localStorage.getItem(FLAG_KEY) || '{}'); } catch { return {}; }
}
function flagGet(kind, id) { return !!flagsAll()[`${kind}:${id}`]; }
function flagToggle(kind, id) {
  const f = flagsAll();
  const k = `${kind}:${id}`;
  if (f[k]) delete f[k]; else f[k] = 1;
  localStorage.setItem(FLAG_KEY, JSON.stringify(f));
  return !!f[k];
}
function flagsClear(kind) {
  const f = flagsAll();
  for (const k of Object.keys(f)) if (k.startsWith(`${kind}:`)) delete f[k];
  localStorage.setItem(FLAG_KEY, JSON.stringify(f));
}

async function api(path) {
  const r = await fetch(path, { cache: 'no-store' });
  if (!r.ok) throw new Error(`${r.status} ${path}`);
  return r.json();
}

/**
 * 两种运行方式：
 *  - 本地：有 node 服务，走 /api/*
 *  - 静态：部署在 GitHub Pages 之类的地方，走预先生成的 /data/*.json
 * 启动时探一下 /api/stats 就知道自己在哪种模式。
 */
async function detectMode() {
  try {
    await api('/api/stats');
    state.static = false;
  } catch {
    state.static = true;
  }
}

// 相对路径：本地服务在根目录、GitHub Pages 在 /game-radar/ 子路径，两种都能用
const DATA = (name) => `data/${name}.json`;

async function getStats() {
  return state.static ? api(DATA('stats')) : api('/api/stats');
}

async function getBoard(radar, days, all) {
  if (state.static) {
    const d = await api(DATA(`${radar}-${days}`));
    return all ? d : { ...d, entries: d.entries };
  }
  return api(`/api/board?radar=${radar}&days=${days}&limit=40&all=${all ? 1 : 0}`);
}

async function getGameFocus() {
  if (state.gfocus) return state.gfocus;
  try {
    const rows = state.static
      ? await api(DATA('game-focus'))
      : await api('/api/game-focus');
    if (Array.isArray(rows)) {
      state.gfocus = rows;
      return rows;
    }
  } catch {}
  return [];
}

async function getMustKnow() {
  if (state.mustknow) return state.mustknow;
  try {
    const rows = await api(DATA('mustknow'));
    if (Array.isArray(rows) && rows.length) {
      state.mustknow = rows;
      return rows;
    }
  } catch {}
  // 静态文件拿不到时退回热度榜，至少不会空着
  const hot = await getHot();
  return hot.filter((h) => h.sources >= 3).slice(0, 8);
}

async function getHot() {
  return state.static ? api(DATA('hot')) : api('/api/hot');
}

async function getDigests() {
  return state.static ? api(DATA('digests')) : api('/api/digests');
}

async function getDigest(date) {
  if (!state.static) return api(`/api/digest?date=${date}`);
  const history = await api(DATA('digest-history'));
  return history.find((h) => h.date === date) ?? history[0] ?? { date, markdown: '' };
}

async function getSources() {
  return state.static ? api(DATA('sources')) : api('/api/sources');
}

async function loadStats() {
  try {
    const s = await getStats();
    const when = s.generated_at
      ? new Date(s.generated_at).toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })
      : '';
    // 让人一眼知道「这页什么时候会变」，而不是靠猜。
    if (when) $('#statline').textContent = `每天 06:00 自动抓取与打分 · 本次数据 ${when}`;
  } catch {}
}

/** 重点游戏的状态标签：分数说「值不值得谈」，这个说「还来不来得及」。 */
function stageClass(label) {
  if (!label) return '';
  if (label === '尚未发售') return 'st-coming';
  if (label.indexOf('首发') === 0) return 'st-launch';
  if (label.indexOf('上线') === 0) return 'st-age';
  return 'st-miss';
}

/** 卡片配图：Steam 商店页的截图就是实机画面，优先用；
 *  没有 Steam 页的（国产自研、未上架）退回原文配图。
 *  两边都不用 capsule 封面——那是宣传物料，看不出游戏长什么样。 */
const cardImage = (e) => e.shot || e.image || null;

// 老版本提示词会把「为什么值得看一眼：」这类引语抄进结论，新分数已剥掉，
// 这里再兜一层，保证旧数据也不会把引语当前缀印出来。
const cleanVerdict = (v) => {
  const cleaned = String(v || '').replace(/^(为什么值得看一眼|值得看一眼的事实|值得看一眼|结论|一句话结论|事实|本条事实)\s*[：:]\s*/, '');
  // 零值和缺失不占位数：评价 0 条 / 暂无 X / 无开发组信息 / 未披露 …
  const drop = /评价\s*0\s*条|暂无|无[\u4e00-\u9fa5]{0,6}(信息|数据|履历|评测|评价)|未披露|未标注|未公布|未知|0\s*万播放|0\s*播放|几乎没人拍/;
  const parts = cleaned.split(/[；;]/).map((x) => x.trim()).filter((x) => x && !drop.test(x));
  return parts.join('；') || cleaned;
};

function card(e, passing, lead, prevSrc, radar, ctx = {}) {
  // 重点游戏是封面卡片网格，和选题的横向条目不是同一种东西，分开写。
  if (radar === 'game') return gameCard(e, ctx);
  const isGame = false;
  const starred = flagGet('star', e.item_id);
  const hidden = flagGet('hide', e.item_id);
  // ≥80 分的选题给一条极细的深色竖线：一屏里最值得写的三五条要能被眼睛直接抓到
  const high = radar === 'topic' && (e.total ?? 0) >= 80;
  const cls = [passing ? 'pass' : 'fail', lead ? 'lead' : '', isGame ? 'game' : '', isGame && cardImage(e) ? '' : 'nocover',
    starred ? 'starred' : '', hidden ? 'ishidden' : '', high ? 'high' : '']
    .join(' ').replace(/\s+/g, ' ').trim();
  const tierBadge = e.tier === 3 ? '<span class="tier3">一手</span>' : '';
  const heat = e.event_sources > 1 ? `<span>${e.event_sources} 源在说</span>` : '';
  const alsoN = (e.also ?? 1) - 1;
  const also = alsoN > 0 ? `<span class="also">${radar === 'game' ? '同作品另有' : '同事件另有'} ${alsoN} ${radar === 'game' ? '条' : '篇'}</span>` : '';
  // 「Steam 查不到」是我们的检索结果，不是作品的状态——别挂在卡片上让人以为是游戏的问题
  const stage = isGame && e.stage_label && e.stage_label !== 'Steam 查不到'
    ? `<span class="stage ${stageClass(e.stage_label)}">${esc(e.stage_label)}</span>` : '';
  // 编辑部在 Slack 里圈过的标的：分数不够也保留，标出来免得被当成漏掉的
  const watchTag = e.watch ? '<span class="watchtag">编辑部圈过</span>' : '';
  // 今日焦点不再单独占一个大框——它和抢跑池说的是同一批游戏。
  // 改成卡片上的一枚角标，既省版面，也不会让人以为上面和下面是两批东西。
  const focusTag = ctx.focus ? '<span class="focustag">★ 今日焦点</span>' : '';

  const headline = isGame ? (e.games && e.games[0]) || e.title : e.title;
  // 重点游戏把游戏名当标题、原文章标题退成一行出处；选题则相反。
  // 「出处文章标题」这一行不再显示：结论已经把它的事实讲完了，source_name 也在 meta 行里，
  // 再印一遍只是噪音。选题本来就把文章标题当标题，所以这里只对重点游戏生效。
  const sub = '';

  // 封面列永远占位，保证所有行的正文宽度一致；图挂了就把这一格留空。
  const img = isGame ? cardImage(e) : null;
  // 没有图就不占位：空盒子比没图更难看（留白会让整行像缺了一块）。
  const cover = isGame && img
    ? `<div class="cover"><img src="${esc(img)}" alt="" loading="lazy"
         onerror="this.closest('.row').classList.add('nocover');this.remove()" /></div>`
    : '';

  // 进池的作品按「池内分数」排（抢跑看 B站+背书、首发看口碑+日增、黑马看涨速），
  // 和证据分不是同一把尺子，所以数字要跟排序对齐，否则左边 55、顺序按 81 排，看着像 bug。
  const num = isGame && e.stage_score != null ? e.stage_score : e.total;
  // 池内优先显示排名：分数是「证据够不够」，排名才是「今天先看哪个」。
  // 黑马池分数天然偏低（涨速还没快照），只写分数会让人误以为作品差。
  const rankText = ctx.rank != null ? `#${ctx.rank}` : String(Math.round(num));

  return `
  <article class="row ${cls}" data-id="${e.item_id}">
    <div class="acts">
      <button class="act star${starred ? ' on' : ''}" data-act="star" data-id="${e.item_id}" title="${starred ? '取消标星' : '标星，待跟进'}">${starred ? '★' : '☆'}</button>
      <button class="act hide" data-act="hide" data-id="${e.item_id}" title="忽略，本地隐藏">×</button>
    </div>
    <div class="s${ctx.rank != null ? ' rank' : ''}">${rankText}</div>
    <div class="b">
      <h3><a href="${esc(e.url)}" target="_blank" rel="noopener">${esc(headline)}</a></h3>
      ${cleanVerdict(e.verdict) ? `<p class="v">${esc(cleanVerdict(e.verdict))}</p>` : ''}
      <div class="m">
        ${focusTag}${watchTag}${stage}
        ${e.source_name && e.source_name !== prevSrc ? `<span class="src">${esc(e.source_name)}${tierBadge}</span>` : ''}
        <span>${e.published_at ? relTime(e.published_at) : e.rank ? `榜 #${e.rank}` : '时间未知'}</span>
        ${ctx.rank != null ? `<span class="pts">${Math.round(num)} 分</span>` : ''}${heat}${also}
      </div>
      ${sub}
      ${lead && e.angle && radar === 'topic' ? `<p class="a">${esc(e.angle)}</p>` : ''}
    </div>
    ${cover}
  </article>`;
}

/** 三池的中文名：抽屉里要有个和卡片上读得出来的标签 */
const POOL_LABEL = { upcoming: '抢跑', launch: '首发', surge: '黑马' };
/** item_id → 条目。抽屉按 id 回取数据，不用把整条 JSON 塞进 DOM 属性里 */
const GAME_ENTRIES = new Map();

/**
 * 抽屉内容分四段：是什么 → 事实摘要 → 还缺什么 → 原始外部数据。
 * 卡片只有三行摘要，这里才是「这款到底什么情况」的完整版。
 */
function drawerHtml(e, rank) {
  const img = cardImage(e);
  const name = (e.games && e.games[0]) || e.title || '';
  const sum = cleanVerdict(e.verdict);
  const angle = String(e.angle || '').trim();
  const facts = String(e.facts || '').trim();
  const score = e.stage_score != null ? `${Math.round(e.stage_score)} 分` : '';
  const rankTxt = rank != null ? `池内 #${rank}` : '';
  const chips = [
    POOL_LABEL[e.stage] ? `<span class="dchip pool">${esc(POOL_LABEL[e.stage])}池</span>` : '',
    rankTxt ? `<span class="dchip rank">${esc(rankTxt)}</span>` : '',
    score ? `<span class="dchip">${esc(score)}</span>` : '',
    e.stage_label && e.stage_label !== 'Steam 查不到' ? `<span class="dchip">${esc(e.stage_label)}</span>` : '',
  ]
    .filter(Boolean)
    .join('');
  // facts 是「｜」拼起来的几段外部事实，拆成条目比一整段好读
  const factLines = facts.split('｜').map((x) => x.trim()).filter(Boolean);

  return {
    body:
      `<div class="dcover${img ? '' : ' nocover'}">` +
      (img ? `<img src="${esc(img)}" alt="" onerror="this.parentNode.classList.add('nocover');this.remove()" />` : '') +
      `<span class="dph">${esc(name)}</span></div>` +
      `<div class="dhead"><h2>${esc(name)}</h2><div class="dmeta">${chips}</div></div>` +
      (sum ? `<div class="dsec"><h4>事实摘要</h4><p>${esc(sum)}</p></div>` : '') +
      (angle ? `<div class="dsec angle"><h4>待核查 / 缺失项</h4><p>${esc(angle)}</p></div>` : '') +
      (factLines.length
        ? `<div class="dsec"><h4>原始外部数据</h4><div class="dfacts"><ul>${factLines
            .map((l) => `<li>${esc(l)}</li>`)
            .join('')}</ul></div></div>`
        : '') +
      `<div class="dsec" style="padding-bottom:22px"></div>`,
    foot: [
      e.url ? `<a class="dbtn primary" href="${esc(e.url)}" target="_blank" rel="noopener">打开原文</a>` : '',
      e.appid
        ? `<a class="dbtn" href="https://store.steampowered.com/app/${esc(String(e.appid))}/" target="_blank" rel="noopener">Steam 商店页</a>`
        : '',
    ]
      .filter(Boolean)
      .join(''),
  };
}

function openDrawer(id, rank) {
  const e = GAME_ENTRIES.get(String(id));
  if (!e) return;
  const { body, foot } = drawerHtml(e, rank);
  $('#dscroll').innerHTML = body;
  $('#dfoot').innerHTML = foot;
  $('#dfoot').style.display = foot ? '' : 'none';
  $('#dscroll').scrollTop = 0;
  $('#mask').classList.add('on');
  const d = $('#drawer');
  d.classList.add('on');
  d.setAttribute('aria-hidden', 'false');
  document.body.classList.add('drawer-open');
  $('#dclose').focus({ preventScroll: true });
}

function closeDrawer() {
  $('#mask').classList.remove('on');
  const d = $('#drawer');
  d.classList.remove('on');
  d.setAttribute('aria-hidden', 'true');
  document.body.classList.remove('drawer-open');
}

const MK_KEY = 'radar.mkOpen';
function mkIsOpen() {
  try {
    return localStorage.getItem(MK_KEY) === '1';
  } catch {
    return false;
  }
}

function mustKnowStrip(rows) {
  if (!rows.length) return '';
  const open = mkIsOpen();
  const top = rows.filter((h) => h.sources >= 3).slice(0, 8);
  const usedIds = new Set(top.map((h) => h.event_id));
  const more = rows.filter((h) => !usedIds.has(h.event_id)).slice(0, 24);
  const PREVIEW = 4;
  const rowOf = (h, showSources) => {
    const days = Math.max(1, Math.round((new Date(h.last_at) - new Date(h.first_at)) / 86400000));
    const names = String(h.source_names || '').split(' / ').slice(0, 3).join(' / ');
    const lead = showSources ? h.sources : h.heat.toFixed(0);
    // 每家来源数不单独占一列：焦点区靠标题本身排序，数字反而是噪音。
    return `<a class="mk-row"${h.url ? ` href="${esc(h.url)}" target="_blank" rel="noopener"` : ''}>
        <span class="mk-t">${esc(h.title)}</span>
        <span class="mk-m">${esc(names)}${days > 1 ? ` · 已持续 ${days} 天` : ''}</span>
      </a>`;
  };
  // 收起时只露前 PREVIEW 条，展开露全部；单一来源那批只在展开后出现。
  const shown = top.slice(0, open ? top.length : PREVIEW);
  const hidden = top.length - shown.length;
  return `
  <section class="mk${open ? '' : ' mk-collapsed'}" id="mk">
    <div class="mk-grid">
      <div class="mk-left">
        <span class="mk-title">今日共识焦点</span>
        <span class="mk-meta">${top.length} 条</span>
        <button class="mk-toggle" type="button" id="mk-toggle" aria-expanded="${open}">
          <span class="mk-chev">${open ? '收起 ▴' : '展开 ▾'}</span>
        </button>
      </div>
      <div class="mk-body">
        ${shown.map((h) => rowOf(h, true)).join('')}
        ${open && more.length ? `<div class="mk-div">单一来源，但热度在涨</div>${more.map((h) => rowOf(h, false)).join('')}` : ''}
      </div>
    </div>
  </section>`;
}

/** 重点游戏的今日焦点：今天新抓到的标的，不看分数看新鲜度。 */
function gameFocusStrip(rows) {
  if (!rows || !rows.length) return '';
  const open = mkIsOpen();
  const PREVIEW = 4;
  const shown = rows.slice(0, open ? rows.length : PREVIEW);
  const rowOf = (e) => {
    const name = (e.games && e.games[0]) || e.title;
    const stage = e.stage_label || '';
    // 由头里已经说了「未发售／首发 N 天」时，别再重复一遍阶段标签。
    const stageOrNull = /未发售|首发/.test(e.why || '') ? null : stage;
    const meta = [e.total + ' 分', stageOrNull, e.source_name].filter(Boolean).join(' · ');
    const why = e.why ? `<span class="mk-why">${esc(e.why)}</span>` : '';
    return `<a class="mk-row"${e.url ? ` href="${esc(e.url)}" target="_blank" rel="noopener"` : ''}>
        <span class="mk-t">${esc(name)}${e.fresh ? '<span class="mk-new">新</span>' : ''}</span>
        <span class="mk-v">${esc(cleanVerdict(e.verdict))}</span>
        <span class="mk-m">${why}${esc(meta)}</span>
      </a>`;
  };
  return `
  <section class="mk${open ? '' : ' mk-collapsed'}" id="mk">
    <div class="mk-grid">
      <div class="mk-left">
        <span class="mk-title">今日焦点</span>
        <span class="mk-meta">${rows.length} 条</span>
        <button class="mk-toggle" type="button" id="mk-toggle" aria-expanded="${open}">
          <span class="mk-chev">${open ? '收起 ▴' : '展开 ▾'}</span>
        </button>
      </div>
      <div class="mk-body">${shown.map(rowOf).join('')}</div>
    </div>
  </section>`;
}

/** 涨幅榜：绝对值榜被 3A 占满，评价数涨幅才是「刚起来」的信号。 */
async function getRising() {
  try {
    if (state.static) return await api(DATA('rising'));
    return await api('/api/rising');
  } catch {
    return [];
  }
}

function risingStrip(rows) {
  if (!rows || !rows.length) return '';
  const rowOf = (r) => `<a class="ris-row" href="https://store.steampowered.com/app/${r.appid}/" target="_blank" rel="noopener">
      <span class="ris-p">+${Math.round((r.ratio || 0) * 100)}%</span>
      <span class="ris-n">${esc(r.name || '')}</span>
      <span class="ris-m">评价 ${r.reviewsFrom} → ${r.reviewsTo}</span>
    </a>`;
  return `
  <section class="ris">
    <div class="ris-head"><span class="ris-title">上升最快</span></div>
    ${rows.slice(0, 6).map(rowOf).join('')}
  </section>`;
}

function gameCard(e, ctx = {}) {
  const starred = flagGet('star', e.item_id);
  const hidden = flagGet('hide', e.item_id);
  const img = cardImage(e);
  const name = (e.games && e.games[0]) || e.title;
  const sum = cleanVerdict(e.verdict);
  const scoreTxt = e.stage_score != null ? `${Math.round(e.stage_score)}分` : null;
  // 排名和分数合成一个角标，分数就不再挤在标签堆里了
  const badge = ctx.rank != null ? `#${ctx.rank}${scoreTxt ? ` · ${scoreTxt}` : ''}` : scoreTxt;

  // 身份标签最多两个、绝不换行：只留「它是什么」，不留「什么时候抓的」。
  const tags = [];
  if (ctx.focus) tags.push('<span class="focustag">★ 今日焦点</span>');
  const verdictText = String(sum || '') + ' ' + String(e.title || '');
  let identity = null;
  if (/尚未发售|未发售/.test(String(e.stage_label || ''))) identity = '尚未发售';
  else if (/IGF/i.test(String(e.source_name || ''))) identity = 'IGF 入围';
  else if (/带\s*Demo|有\s*Demo|Demo\s*版|试玩版/i.test(verdictText)) identity = '有 Demo';
  else if (/未发售|尚未发售/.test(verdictText)) identity = '尚未发售';
  else if (e.stage_label && e.stage_label !== 'Steam 查不到') identity = e.stage_label;
  if (identity) tags.push(`<span class="stage">${esc(identity)}</span>`);

  // 底栏：左边来源·时间，右边分数，纯文字不套胶囊
  const timeTxt = e.published_at ? relTime(e.published_at) : '';
  const footL = [e.source_name, timeTxt].filter(Boolean).join(' · ');

  return `
  <article class="gc${starred ? ' starred' : ''}${hidden ? ' ishidden' : ''}" data-id="${e.item_id}"${ctx.rank != null ? ` data-rank="${ctx.rank}"` : ''}>
    <div class="gcover${img ? '' : ' nocover'}">
      ${img ? `<img src="${esc(img)}" alt="" loading="lazy"
          onerror="this.parentNode.classList.add('nocover');this.remove()" />` : ''}
      <span class="gph">${esc(name)}</span>
      ${!img ? '<span class="gnc">NO COVER</span>' : ''}
      ${badge ? `<span class="grank">${esc(badge)}</span>` : ''}
      <a class="gcink" href="${esc(e.url)}" target="_blank" rel="noopener" aria-label="打开原文"></a>
      <div class="gacts">
        <button class="act star${starred ? ' on' : ''}" data-act="star" data-id="${e.item_id}" title="${starred ? '取消标星' : '标星，待跟进'}">${starred ? '★' : '☆'}</button>
        <button class="act hide" data-act="hide" data-id="${e.item_id}" title="忽略，本地隐藏">×</button>
      </div>
    </div>
    <div class="gbody">
      <h3><a href="${esc(e.url)}" target="_blank" rel="noopener">${esc(name)}</a></h3>
      ${sum ? `<p class="gsum" title="${esc(sum)}">${esc(sum)}</p>` : ''}
      ${tags.length ? `<div class="gtags">${tags.slice(0, 2).join('')}</div>` : ''}
      <div class="gfoot">
        <span class="gf-l">${esc(footL)}</span>
      </div>
    </div>
  </article>`;
}

async function renderBoard(radar) {
  const el = $(`#view-${radar}`);
  el.innerHTML = '<div class="empty">载入中…</div>';
  const key = `${radar}-${state.days}-${state.all}`;
  let data = state.cache.get(key);
  if (!data) {
    data = await getBoard(radar, state.days, state.all);
    state.cache.set(key, data);
  }
  if (!data.entries.filter((e) => state.all || e.pass !== false).length) {
    const st = await getStats().catch(() => null);
    const noModel = st && typeof st.scored === 'number' && st.scored === 0;
    const mk0 = radar === 'topic' ? mustKnowStrip(await getMustKnow()) : radar === 'game' ? gameFocusStrip(await getGameFocus()) : '';
    el.innerHTML = noModel
      ? mk0 + `<div class="empty">
          <strong>打分层还没跑起来。</strong><br /><br />
          抓取是正常的（已经存了 ${st.items} 条资讯、归并成 ${st.events} 个事件），但还没有任何一条被模型打过分。<br /><br />
          原因通常只有一个：<b>没配模型 key</b>。在 <code>app/.env</code> 里填 <code>LLM_API_KEY</code>，然后跑一次
          <code>npm run run</code>，这一栏就会有内容了。
        </div>`
      : mk0 + `<div class="empty">
          ${state.all ? '还没有任何打分结果。' : '没有过门槛的条目。'}<br /><br />
          先跑一次 <code>npm run run</code>，或者勾上右上角的「显示未过门槛」降低标准看全量。
        </div>`;
    return;
  }
  const focusRows = radar === 'game' ? await getGameFocus() : [];
  const focusIds = new Set(focusRows.map((r) => r.item_id));
  let list = (state.all ? data.entries : data.entries.filter((e) => e.pass !== false))
    // 选题页：焦点里出现的事，下面不再重复一遍。
    // 重点游戏页不这么做——焦点只是「今天先看这几条」，三池仍然是完整清单，
    // 否则焦点吃掉的东西会让「抢跑 0 款」这种假空缺出现。
    .filter((e) => radar !== 'topic' || !focusIds.has(e.item_id))
    .filter((e) => !flagGet('hide', e.item_id))
    .filter((e) => !state.starOnly || flagGet('star', e.item_id));

  // 上面的「今日焦点」是今天的事，下面是按天数筛的榜单——给它一个固定名字，
  // 时间窗口的开关就放在它旁边，读者不用抬头去右上角找。
  // 选题页和重点游戏页是两种判断，标题得分开说：
  //   选题＝进攻型（找蓝海，按选题价值排）；重点游戏＝防御+进攻混合（分三池）。
  // 重点游戏页没有「标题行」这一说了（工具条自己一行），这套文案只服务选题页；
  // 标题后面不再挂「按选题价值排序 · 找蓝海」这种解释性小字。
  const label = { t: '差异化选题池' };
  // 时间选择器在这里重新渲染一份，而不是把工具栏里那个 #days 挪过来：
  // 挪过来的节点活在 innerHTML 里，下一次重绘（点胶囊、标星、切 tab）就跟着没了。
  const daysSel = `<select class="bl-days" data-days>${[1, 3, 7, 14]
    .map((v) => `<option value="${v}"${state.days === v ? ' selected' : ''}>${DAY_TEXT[v]}</option>`)
    .join('')}</select>`;
  const head =
    radar === 'game'
      ? ''
      : `<div class="boardlabel"><span class="bl-t">${label.t}</span><span class="bl-right">${daysSel}</span></div>`;
  // 重点游戏不再单独渲染「今日焦点」大框：它和抢跑池是同一批游戏，
  // 上面摆一遍、下面再摆一遍，只会让人怀疑是不是两份数据。
  const mk = radar === 'topic' ? mustKnowStrip(await getMustKnow()) : '';
  const ris = radar === 'game' ? risingStrip(await getRising()) : '';
  const poolHeads = {
    upcoming: { t: '抢跑' },
    launch: { t: '首发' },
    surge: { t: '黑马' },
  };
  let bodyHtml;
  if (radar === 'game') {
    // 抽屉按 id 回取，先把这一屏的条目登记好（切池/换窗口都会重登）
    for (const e of list) GAME_ENTRIES.set(String(e.item_id), e);
    const byStage = { upcoming: [], launch: [], surge: [] };
    for (const e of list) if (e.stage && byStage[e.stage]) byStage[e.stage].push(e);
    const counts = {
      all: byStage.upcoming.length + byStage.launch.length + byStage.surge.length,
      upcoming: byStage.upcoming.length,
      launch: byStage.launch.length,
      surge: byStage.surge.length,
    };
    // 一屏只能看一个阶段时，胶囊比滚动条有用：点一下就知道今天哪一池有货。
    const pills = [
      ['all', '全部'],
      ['upcoming', '抢跑'],
      ['launch', '首发'],
      ['surge', '黑马'],
    ]
      .map(([k, t]) => `<button class="pill${state.pool === k ? ' on' : ''}" data-pool="${k}">${t} <span class="pn">${counts[k]}</span></button>`)
      .join('');
    const stages = state.pool === 'all' ? Object.keys(poolHeads) : [state.pool];
    // 胶囊靠左、时间选择靠右，同一行；网格与它们共用 wrap 的左右边界，
    // 所以这里不再包白色容器，卡片直接铺在 #F4F5F7 上。
    bodyHtml =
      `<div class="gametool"><div class="pills">${pills}</div>${daysSel}</div>` +
      stages
        .map((stage) => {
          const rows = byStage[stage] || [];
          const h = poolHeads[stage];
          const headHtml = `<div class="poolhead"><span class="ph-t">${h.t}</span><span class="ph-c">${rows.length} 款</span></div>`;
          if (!rows.length) return `${headHtml}<div class="poolempty">今天这一池没有新标的</div>`;
          return (
            headHtml +
            `<div class="grid">` +
            // 焦点标只在每池最靠前的 1–2 款上挂：全员挂等于没标
            (() => { let fc = 0; return rows.map((e, i) => gameCard(e, { focus: focusIds.has(e.item_id) && fc++ < 2, rank: i + 1 })).join(''); })() +
            `</div>`
          );
        })
        .join('');
  } else {
    // 首屏只放 15 条：再往下就是「今天第三条以后的事」，不该让人先滚屏再思考。
    const TOP = 15;
    const shown = state.topicOpen ? list : list.slice(0, TOP);
    bodyHtml = shown
      .map((e, i) => card(e, e.pass !== false, i === 0, i ? shown[i - 1].source_name : null, radar))
      .join('');
    const rest = list.length - shown.length;
    if (rest > 0) {
      bodyHtml += `<button class="expand" data-act="expand">展开剩余 ${rest} 条</button>`;
    }
  }

  // 选题页是「一张白纸上的一条清单」，装进白卡片；重点游戏页是一堆白卡片本身，
  // 再套一层白框就是白框套白卡，所以那边直接铺在冷灰底上。
  el.innerHTML =
    radar === 'game'
      ? mk + ris + bodyHtml
      : mk + ris + head + `<div class="panel">${bodyHtml}</div>`;

}

/** 极简 markdown：够渲染我们自己生成的日报就行。 */
function md(src) {
  const lines = src.split('\n');
  const out = [];
  let inList = false;
  let mdH3 = 0;
  const inline = (s) =>
    esc(s)
      .replace(/\[([^\]]+)\]\(([^)]+)\)/g, '<a href="$2" target="_blank" rel="noopener">$1</a>')
      .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
      .replace(/`([^`]+)`/g, '<code>$1</code>');
  for (const raw of lines) {
    const l = raw.replace(/\s+$/, '');
    if (/^- /.test(l)) {
      if (!inList) {
        out.push('<ul>');
        inList = true;
      }
      out.push(`<li>${inline(l.slice(2))}</li>`);
      continue;
    }
    if (inList) {
      out.push('</ul>');
      inList = false;
    }
    if (!l.trim()) continue;
    if (l.startsWith('### ')) { mdH3 += 1; out.push(`<h3 id="s${mdH3}">${inline(l.slice(4))}</h3>`); }
    else if (l.startsWith('## ')) out.push(`<h2>${inline(l.slice(3))}</h2>`);
    else if (l.startsWith('# ')) out.push(`<h1>${inline(l.slice(2))}</h1>`);
    else if (l.startsWith('> ')) out.push(`<blockquote>${inline(l.slice(2))}</blockquote>`);
    else if (l === '---') out.push('<hr />');
    // `<sub>` 是我们自己生成的小字注脚（来源、凭什么进池），
    // 不能让 esc() 把它转义成字面量，所以在这里脱壳后再转义内文。
    else if (/^  <sub>/.test(l)) out.push(`<div class="dsub">${inline(l.trim().replace(/^<sub>/, '').replace(/<\/sub>$/, ''))}</div>`);
    else out.push(`<p>${inline(l)}</p>`);
  }
  if (inList) out.push('</ul>');
  return out.join('');
}

function poolName(k) {
  return { upcoming: '抢跑', launch: '首发', surge: '黑马' }[k] || k;
}

/**
 * 存档 = 按周复盘，不是按天翻流水账。
 *
 * 按天平铺的根本问题：一款游戏、一个话题会连着几天各占一条，
 * 一周看下来全是「GTA6 补丁 / GTA6 原声 / GTA6 销量」。
 * 所以后端（src/archive.ts）按自然周把同类条目并成一组、把三池去重，
 * 这里只负责把「一周里真正有几件事」摊开给人看。
 */
async function renderArchive() {
  const el = $('#view-archive');
  el.innerHTML = '<div class="empty">载入中…</div>';
  try {
    const weeks = await api(DATA('archive-weekly'));
    if (!Array.isArray(weeks) || !weeks.length) {
      el.innerHTML = '<div class="empty">还没有可复盘的存档。云端每天跑一次后这里就会有数据。</div>';
      return;
    }
    const cur = weeks.find((w) => w.key === state.week) ?? weeks[0];
    const chips = weeks
      .map(
        (w) =>
          `<button class="wchip${w.key === cur.key ? ' on' : ''}" data-week="${esc(w.key)}">${esc(w.label)}</button>`
      )
      .join('');

    const groups = cur.topics
      .map((g, i) => {
        const rel = g.related.length
          ? `<button class="wg-more" data-more="${i}" data-n="${g.related.length}">还有 ${g.related.length} 条同类</button>
             <div class="wg-rel" id="wrel${i}" hidden>${g.related
               .map(
                 (r) =>
                   `<a class="wg-ri" href="${esc(r.url)}" target="_blank" rel="noopener"><span>${esc(r.title)}</span><em>${esc(r.source)}</em></a>`
               )
               .join('')}</div>`
          : '';
        return `<article class="wg">
          <div class="wg-rank">${i + 1}</div>
          <div class="wg-body">
            <a class="wg-t" href="${esc(g.url)}" target="_blank" rel="noopener">${esc(g.title)}</a>
            <div class="wg-meta"><b>${g.total}</b> 分 · ${esc(g.source)} · ${esc(relTime(g.published_at))}${
              g.by === 'game' && g.game ? ` · ${esc(g.game)}` : ''
            }</div>
            ${rel}
          </div>
        </article>`;
      })
      .join('');

    const poolBlock = (k) => {
      const list = cur.games[k] ?? [];
      if (!list.length) return ''; // 本周这一池没出货就整块不渲染，别留空标题占地方
      return `<div class="wp">
        <div class="wp-h">${poolName(k)}<span>${list.length}</span></div>
        ${list
          .map((g, i) => {
            const img = g.cover || g.shot || g.image;
            const id = `arc:${cur.key}:${k}:${i}`;
            // 抽屉读的是 BoardEntry，这里拼一个同形的壳，点开就是同一套详情。
            GAME_ENTRIES.set(id, {
              item_id: id,
              title: g.name,
              games: [g.name],
              stage: g.pool,
              stage_score: g.score,
              stage_label: g.stage_label || null,
              verdict: g.verdict,
              angle: g.angle || null,
              facts: g.facts,
              url: g.url,
              image: g.cover || g.image || null,
              shot: g.cover || g.shot || null,
              appid: g.appid ?? null,
              source_name: g.source,
            });
            const pills = (g.pills || []).map((p) => `<i class="wpill">${esc(p)}</i>`).join('');
            return `<div class="wgi" data-id="${esc(id)}" data-rank="${i + 1}" role="button" tabindex="0">
              ${img ? `<img src="${esc(img)}" alt="" loading="lazy" />` : '<i class="wgi-ph"></i>'}
              <span class="wgi-b">
                <b>${esc(g.name)}</b>
                <span class="wgi-pills">${pills}${
                  g.days > 1 ? `<i class="wpill dim">上榜 ${g.days} 天</i>` : ''
                }</span>
              </span>
              <span class="wgi-s">${g.score}</span>
            </div>`;
          })
          .join('')}
      </div>`;
    };

    // 底部入口：原始 Markdown 日报，按天列出来，方便整段复制发群。
    const days = [];
    for (let t = Date.parse(`${cur.from}T12:00:00+08:00`); ; t += 86400000) {
      const d = new Date(t + 8 * 3600000).toISOString().slice(0, 10);
      if (d > cur.to) break;
      days.push(d);
    }
    // 本周还在进行中时，未来几天没有日报；本地 `/api/digest` 对不存在的日期直接 404，
    // 所以逐天兜住——一天拿不到不该让整块存档变错误页。
    const raws = await Promise.all(
      days.map(async (d) => {
        try {
          const g = await getDigest(d);
          // 静态模式下拿不到某天会回退成「最新一篇」，绝不能把 12-03 的框里塞 12-01 的正文。
          return { date: d, md: g && g.date === d ? (g.markdown ?? '') : '' };
        } catch {
          return { date: d, md: '' };
        }
      })
    );
    const rawRows = raws
      .filter((r) => r.md)
      .map(
        (r) => `<div class="wraw-row">
          <div class="wraw-h"><b>${esc(r.date)}</b><button class="mini" data-copy="${esc(r.date)}">复制 Markdown</button></div>
          <pre class="wraw-md" id="wmd-${esc(r.date)}">${esc(r.md)}</pre>
        </div>`
      )
      .join('');

    el.innerHTML = `
      <div class="wbar">${chips}</div>
      <div class="wk">
        <section class="wk-col">
          <div class="wk-head">选题复盘<span>${cur.counts.groups} 组 / ${cur.counts.topics} 条</span></div>
          ${groups || '<div class="empty">这一周没有过线的选题</div>'}
        </section>
        <aside class="wk-col wk-side">
          <div class="wk-head">重点游戏<span>${cur.counts.games} 款</span></div>
          ${['upcoming', 'launch', 'surge'].map(poolBlock).join('') || '<div class="empty">这一周三池没出货</div>'}
        </aside>
      </div>
      <details class="wraw">
        <summary>本周原始日报（${rawRows ? '按天，可复制发群' : '暂无'}）</summary>
        ${rawRows || '<div class="empty">这一周的日报还没生成</div>'}
      </details>`;

    el.querySelectorAll('.wchip').forEach((b) =>
      b.addEventListener('click', () => {
        state.week = b.dataset.week;
        renderArchive();
      })
    );
    el.querySelectorAll('.wg-more').forEach((b) =>
      b.addEventListener('click', () => {
        const box = $(`#wrel${b.dataset.more}`);
        if (!box) return;
        box.hidden = !box.hidden;
        b.textContent = box.hidden ? `还有 ${b.dataset.n} 条同类` : '收起同类';
      })
    );
    el.querySelectorAll('[data-copy]').forEach((b) =>
      b.addEventListener('click', async () => {
        const pre = $(`#wmd-${b.dataset.copy}`);
        if (!pre) return;
        try {
          await navigator.clipboard.writeText(pre.textContent ?? '');
          b.textContent = '已复制';
        } catch {
          // 非 https / 无权限时退回选中文本，让人自己按 ⌘C
          const r = document.createRange();
          r.selectNodeContents(pre);
          const sel = getSelection();
          sel.removeAllRanges();
          sel.addRange(r);
          b.textContent = '已选中，按 ⌘C';
        }
        setTimeout(() => (b.textContent = '复制 Markdown'), 1600);
      })
    );
  } catch (e) {
    el.innerHTML = `<div class="empty">${esc(e.message)}</div>`;
  }
}

async function renderSources() {
  const el = $('#view-sources');
  el.innerHTML = '<div class="empty">载入中…</div>';
  const rows = await getSources();
  el.innerHTML = `
    <table>
      <thead><tr><th>信源</th><th>角色</th><th>分级</th><th>产出</th><th>最近成功</th><th>状态</th></tr></thead>
      <tbody>
        ${rows
          .map(
            (s) => `
          <tr>
            <td>${esc(s.name)}<br /><span style="color:var(--dim);font-size:11px;font-family:var(--mono)">${esc(s.type)} · ${esc(s.id)}</span></td>
            <td><span class="pill">${esc(s.role)}</span></td>
            <td><span class="pill ${s.tier === 3 ? 't3' : ''}">${s.tier === 3 ? '一手' : s.tier === 2 ? '准一手' : '二手'}</span></td>
            <td class="num">${s.yield_count}</td>
            <td class="num">${s.last_ok_at ? relTime(s.last_ok_at) : '—'}</td>
            <td>${
              !s.enabled
                ? '<span class="pill">已停用</span>'
                : s.fail_streak > 0
                  ? `<span class="pill bad">连败 ${s.fail_streak}</span>`
                  : '<span class="pill ok">正常</span>'
            }</td>
          </tr>`
          )
          .join('')}
      </tbody>
    </table>`;
}

const RENDER = { topic: () => renderBoard('topic'), game: () => renderBoard('game'), archive: renderArchive, sources: renderSources };

function switchView(v) {
  if (!RENDER[v]) v = 'topic';
  state.view = v;
  // 榜单页自带一个时间选择器（标签行里），右上角那个就藏起来，避免出现两个。
  const topSel = $('#days');
  if (topSel) {
    // 榜单页有自己的内联选择器；存档/信源页没有时间窗口这回事，
    // 顶着「近 3 天」只会让人以为切了会影响存档内容。
    topSel.classList.add('hidden');
    topSel.value = String(state.days);
  }
  // 两个雷达的「新鲜」标准不一样：选题按天看，重点游戏按两周看
  // （游戏从被发现到下决定要不要谈，本来就不是一天的事）
  if (DEFAULT_DAYS[v]) {
    state.days = DEFAULT_DAYS[v];
    const sel = $('#days');
    if (sel) sel.value = String(state.days);
  }
  if (location.hash !== `#${v}`) history.replaceState(null, '', `#${v}`);
  document.querySelectorAll('.tabs button').forEach((b) => b.classList.toggle('on', b.dataset.view === v));
  document.querySelectorAll('.view').forEach((s) => s.classList.toggle('hidden', s.id !== `view-${v}`));
  RENDER[v]();
}

window.addEventListener('hashchange', () => switchView(location.hash.slice(1) || 'topic'));

$('#tabs').addEventListener('click', (e) => {
  const b = e.target.closest('button[data-view]');
  if (b) switchView(b.dataset.view);
});

$('#days').addEventListener('change', (e) => {
  state.days = Number(e.target.value);
  state.cache.clear();
  if (state.view === 'topic' || state.view === 'game') RENDER[state.view]();
});
// 榜单标签行里的时间选择器（每次重绘都是新节点，用委托）
document.addEventListener('change', (e) => {
  const s = e.target.closest && e.target.closest('select[data-days]');
  if (!s) return;
  state.days = Number(s.value);
  state.cache.clear();
  const top = $('#days');
  if (top) top.value = String(state.days);
  if (state.view === 'topic' || state.view === 'game') RENDER[state.view]();
});

$('#all').addEventListener('change', (e) => {
  state.all = e.target.checked;
  state.cache.clear();
  if (state.view === 'topic' || state.view === 'game') RENDER[state.view]();
});
$('#starOnly').addEventListener('change', (e) => {
  state.starOnly = e.target.checked;
  RENDER[state.view]();
});
$('#unhide').addEventListener('click', () => {
  flagsClear('hide');
  RENDER[state.view]();
});

document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && $('#drawer').classList.contains('on')) {
    closeDrawer();
    return;
  }
  if (e.target.matches('input, select, textarea')) return;
  const map = { 1: 'topic', 2: 'game', 3: 'archive', 4: 'sources' };
  if (map[e.key]) switchView(map[e.key]);
});

document.addEventListener('click', (e) => {
  const t = e.target.closest('#mk-toggle');
  if (!t) return;
  // 收起时只渲染前 4 条（HTML 里就没有其余条目），所以展开必须重绘，不能靠 CSS 显隐。
  const open = !mkIsOpen();
  try {
    localStorage.setItem(MK_KEY, open ? '1' : '0');
  } catch {}
  if (state.view === 'topic' || state.view === 'game') RENDER[state.view]();
});

document.addEventListener('click', async (e) => {
  // 卡片右上角的两个小动作：标星 / 本地隐藏。都只动 localStorage。
  const act = e.target.closest('[data-act]');
  if (act) {
    const kind = act.dataset.act;
    if (kind === 'star' || kind === 'hide') {
      const id = Number(act.dataset.id);
      flagToggle(kind, id);
      RENDER[state.view]();
      return;
    }
    if (kind === 'expand') {
      state.topicOpen = true;
      RENDER[state.view]();
      return;
    }
  }
  // 点卡片空白处（不是右上角 ☆/×，也不是封面和标题上的链接）→ 滑出详情抽屉
  const wgi = e.target.closest('.wgi');
  if (wgi && wgi.dataset.id) {
    openDrawer(wgi.dataset.id, Number(wgi.dataset.rank));
    return;
  }
  const gc = e.target.closest('.gc');
  if (gc && !e.target.closest('a') && gc.dataset.id) {
    openDrawer(gc.dataset.id, gc.dataset.rank ? Number(gc.dataset.rank) : null);
    return;
  }
  // 遮罩和关闭按钮
  if (e.target.id === 'mask' || e.target.id === 'dclose') {
    closeDrawer();
    return;
  }
  // 池子胶囊：一键只看单个阶段
  const pill = e.target.closest('[data-pool]');
  if (pill) {
    state.pool = pill.dataset.pool;
    RENDER[state.view]();
    return;
  }
  if (e.target.closest('[data-act="unhide"]')) {
    flagsClear('hide');
    RENDER[state.view]();
    return;
  }
  const b = e.target.closest('[data-copy]');
  if (!b) return;
  try {
    await navigator.clipboard.writeText(b.dataset.copy);
    const old = b.textContent;
    b.textContent = '已复制';
    setTimeout(() => (b.textContent = old), 1200);
  } catch {}
});

detectMode().then(() => {
  loadStats();
  switchView(location.hash.slice(1) || 'topic');
});
