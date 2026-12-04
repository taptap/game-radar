import { readFileSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

export const APP_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
export const DATA_DIR = process.env.RADAR_DATA_DIR || join(APP_ROOT, 'data');
export const DB_PATH = join(DATA_DIR, 'radar.db');
export const SOURCES_PATH = process.env.RADAR_SOURCES || join(APP_ROOT, 'sources.json');

/** 极简 .env 读取（不引依赖）。已存在的进程环境变量优先。 */
function loadDotEnv(): void {
  const p = join(APP_ROOT, '.env');
  if (!existsSync(p)) return;
  for (const line of readFileSync(p, 'utf8').split('\n')) {
    const t = line.trim();
    if (!t || t.startsWith('#')) continue;
    const eq = t.indexOf('=');
    if (eq < 0) continue;
    const k = t.slice(0, eq).trim();
    let v = t.slice(eq + 1).trim();
    if (
      (v.startsWith('"') && v.endsWith('"')) ||
      (v.startsWith("'") && v.endsWith("'"))
    ) {
      v = v.slice(1, -1);
    }
    if (process.env[k] === undefined) process.env[k] = v;
  }
}
loadDotEnv();

export interface LlmConfig {
  baseUrl: string;
  apiKey: string;
  model: string;
  /** 聚簇/复核可以单独换一家模型，留空则跟随主模型 */
  reviewModel: string;
  /** 打分用的小模型，可为空 */
  cheapModel: string;
  timeoutMs: number;
  /** 单次运行的调用预算，防跑飞 */
  maxCallsPerRun: number;
  concurrency: number;
}

export function llmConfig(): LlmConfig {
  return {
    baseUrl: (process.env.LLM_BASE_URL || 'https://api.deepseek.com/v1').replace(/\/$/, ''),
    apiKey: process.env.LLM_API_KEY || '',
    model: process.env.LLM_MODEL || 'deepseek-chat',
    reviewModel: process.env.LLM_REVIEW_MODEL || '',
    // 榜单前排归并专用模型：这一步要一次性看 80 个事件，
    // 推理型 flash 模型会把 token 全烧在思考里、正文直接为空（finish_reason=length），
    // 所以允许单独指定一个不爱「先想半天」的模型。
    mergeModel: process.env.LLM_MERGE_MODEL || '',
    cheapModel: process.env.LLM_CHEAP_MODEL || '',
    timeoutMs: Number(process.env.LLM_TIMEOUT_MS || 120000),
    maxCallsPerRun: Number(process.env.LLM_MAX_CALLS_PER_RUN || 950),
    concurrency: Number(process.env.LLM_CONCURRENCY || 4),
  };
}

export function hasLlm(): boolean {
  return Boolean(process.env.LLM_API_KEY);
}

export const PORT = Number(process.env.PORT || 7317);

/** 入选门槛：一手源放宽。AIHOT 的核心机制之一，这里按雷达各存一套。 */
export const THRESHOLDS = {
  topic: { 1: 72, 2: 66, 3: 60 },
  // 重点游戏不再用分数门槛卡：改为三池 + 每日固定名额（见 pools.ts）。
  // game 这组数字只保留给「历史数据/日报」兼容读，前端已按名额判定。
  game: { 1: 45, 2: 40, 3: 35 },
} as const;

/**
 * 重点游戏三池的每日名额。固定名额而不是分数门槛：
 * 门槛会随整体分数水位漂移（改一次权重全变），名额不会——
 * 每天六条抢跑、八条首发、六条黑马，编辑扫一眼就知道今天有没有货。
 */
export const GAME_POOLS = {
  upcomingTop: Number(process.env.GAME_UPCOMING_TOP || 6),
  launchTop: Number(process.env.GAME_LAUNCH_TOP || 8),
  surgeTop: Number(process.env.GAME_SURGE_TOP || 6),
  /** 创意新游：资讯雷达里刚冒头、还没进三池的独立新游。轻量池，不占前三池名额。 */
  freshTop: Number(process.env.GAME_FRESH_TOP || 6),
} as const;

/** 创意新游的分数下限：选题分不到 75 的，多半只是条新闻，不是一款值得看的新游。 */
export const FRESH_MIN_SCORE = Number(process.env.FRESH_MIN_SCORE || 75);

/** 三池的全局硬过滤：这几类根本不进入判断。 */
/** 大厂/大 IP 黑名单：这些不是「引进标的」，出现在重点游戏池里只会占名额。
    可以用 GAME_BLOCK_NAMES 环境变量覆盖（逗号分隔）。 */
/**
 * 年货换皮（每年一作、同一套玩法换名单）——这类作品对我们没有「发掘」价值：
 * 它不靠内容取胜，靠的是授权和渠道，也不需要我们去谈。
 *
 * 注意：这不是「屏蔽大厂」。大厂做出的新东西（新 IP、新玩法）照样该进池；
 * 我们只拦「年度序号 + 体育/竞速/舞蹈授权」这一种形态。名单随时可增删。
 */
export const ANNUAL_FRANCHISE_PATTERNS: RegExp[] = [
  /football manager|足球经理/i,
  /ea sports fc|\bfifa\b/i,
  /\bnba\s*2k/i,
  /\bwwe\s*2k/i,
  /\bmadden nfl/i,
  /\bmlb the show/i,
  /\bnhl\s*2\d/i,
  /\bf1\s*2\d/i,
  /just dance|舞力全开/i,
  /pro cycling manager/i,
];

export function isAnnualFranchise(text: string): boolean {
  return ANNUAL_FRANCHISE_PATTERNS.some((re) => re.test(text));
}

export const GAME_BLOCK_NAMES = String(
  process.env.GAME_BLOCK_NAMES ||
    // 中英双语都列：模型抽游戏名时经常给英文原名（Grand Theft Auto VI），只写中文会漏。
    'GTA,grand theft auto,侠盗猎车手,上古卷轴,elder scrolls,恋与深空,王者荣耀,原神,genshin,崩坏,honkai,三角洲行动,使命召唤,call of duty,战地,刺客信条,生化危机,resident evil,最终幻想,final fantasy,塞尔达,zelda,马力欧,mario,宝可梦,pokemon,星之卡比,kirby,勇者斗恶龙,dragon quest,光环,极限竞速,命运,destiny,elden ring,艾尔登法环,diablo,暗黑破坏神,minecraft,我的世界,splatoon,斯普拉遁,死亡搁浅,death stranding,潜龙谍影,metal gear'
)
  .split(',')
  .map((x) => x.trim())
  .filter(Boolean);

/**
 * 发行商分档。为什么不按「大厂/小厂」一刀切：像《潜水员戴夫》是 Nexon 旗下、但正是
 * 该去谈的优质中小作品——所以只对「国内必定自发、不可能外放」的极少数做硬拦截，
 * 海外大型发行商与主机第一方只做轻度降权（池内分 ×0.8），让常规大作退居后排，
 * 真正的破圈作依然能挤进池子。
 */
/**
 * 创意新游的额外一票否决：大牌制作人的新项目。
 * 这类作品标题里通常只有制作人名字、没有发行商字段（《OD》就是小岛秀夫 + Xbox），
 * 靠 publishers 拦不住，所以在这一池里按人名兜一层。
 * 只影响「创意新游」——选题雷达与三池都不看这份名单。
 */
export const FRESH_BLOCK_CREATORS = String(
  process.env.FRESH_BLOCK_CREATORS ||
    '小岛秀夫,hideo kojima,宫崎英高,hidetaka miyazaki,横尾太郎,yoko taro,樱井政博,masahiro sakurai,三上真司,shinji mikami,神谷英树,hideki kamiya,陈星汉,jenova chen'
)
  .split(',')
  .map((x) => x.trim())
  .filter(Boolean);

export const GAME_BLOCK_PUBLISHERS = String(
  process.env.GAME_BLOCK_PUBLISHERS || 'Tencent,NetEase,HoYoverse,miHoYo'
)
  .split(',')
  .map((x) => x.trim())
  .filter(Boolean);

export const GAME_MAJOR_PUBLISHERS = String(
  process.env.GAME_MAJOR_PUBLISHERS ||
    [
      'SEGA',
      'CAPCOM',
      'Square Enix',
      'Bandai Namco',
      'Konami',
      'Electronic Arts',
      'Ubisoft',
      'Activision',
      'Blizzard',
      'Bethesda',
      'Rockstar',
      '2K',
      'Warner Bros',
      'PlayStation',
      'Sony Interactive',
      'Xbox Game Studios',
      'Microsoft',
      'Nintendo',
      'Level-5',
      'FromSoftware',
      'Nexon',
      // 2026-12 补：Metro 2039（Deep Silver）、Soulframe（Digital Extremes，
      // 腾讯全资但自研自发）这类欧美中大型发行商，按「大厂」降权而不是拉黑。
      'Deep Silver',
      'Plaion',
      'Embracer',
      'Prime Matter',
      'Digital Extremes',
      // 2026-12 补：Kojima Productions 自研自发（《OD》《死亡搁浅》），
      // 与第一方同级——这类「大牌制作人的新项目」不该占用创意新游的名额。
      'Kojima Productions',
    ].join(',')
)
  .split(',')
  .map((x) => x.trim())
  .filter(Boolean);

/**
 * 只留字母数字，用来抹平写法差异：「CAPCOM Co., Ltd.」→`capcomcoltd`、
 * 「LEVEL5 Inc.」→`level5inc`、「SQUARE ENIX CO., LTD.」→`squareenixcoltd`。
 */
function publisherKey(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, '');
}

/** 商店页写的发行商里有没有命中名单（大小写、标点、公司后缀都不影响）。 */
export function publisherHits(publishers: string[] | null | undefined, list: string[]): boolean {
  if (!publishers || !publishers.length) return false;
  const have = publishers.map(publisherKey).filter(Boolean);
  if (!have.length) return false;
  return list.some((name) => {
    const want = publisherKey(name);
    if (!want) return false;
    // 「2K」这类两字符的名字只认前缀，免得在别的词里误伤；三个字母以上一律包含匹配。
    return want.length <= 2 ? have.some((h) => h.startsWith(want)) : have.some((h) => h.includes(want));
  });
}

/** 国内巨头自研自发，不进任何池。 */
export function isBlockedPublisher(publishers: string[] | null | undefined): boolean {
  return publisherHits(publishers, GAME_BLOCK_PUBLISHERS);
}

/** 海外大厂：不拦，只在抢跑池里降权。 */
export function isMajorPublisher(publishers: string[] | null | undefined): boolean {
  return publisherHits(publishers, GAME_MAJOR_PUBLISHERS);
}

export const GAME_HARD = {
  /** 上线超过这个天数、又没有近期异动的，不进池（老作品被重新提起不算发现）。 */
  maxAgeDays: Number(process.env.GAME_MAX_AGE_DAYS || 180),
  /** 评价数超过这个数：已经是主流大作，引进窗口过了。 */
  maxReviews: Number(process.env.GAME_MAX_REVIEWS || 50000),
  /** 黑马池的评价上限：真正「还没爆」的才有意义。 */
  surgeMaxReviews: Number(process.env.GAME_SURGE_MAX_REVIEWS || 20000),
  /** 好评率低于这个值直接淘汰。 */
  minRate: Number(process.env.GAME_MIN_RATE || 70),
  /** 评价数太少时好评率没有统计意义，不参与淘汰。 */
  minReviewsForRate: Number(process.env.GAME_MIN_REVIEWS_FOR_RATE || 20),
} as const;

/** B站热度只看近 N 天的新视频：老牌大作的站内历史累积（GTA6 1700 万播放）不算「今天有人在讨论」。 */
export const BILI_RECENT_DAYS = Number(process.env.BILI_RECENT_DAYS || 14);

/** Steam 名字匹配兜底的模型调用上限（每次 2 次调用，超了就停，防止把预算吃光）。 */
export const STEAM_FALLBACK_MAX = Number(process.env.STEAM_FALLBACK_MAX || 60);

/** 抓取礼貌间隔（毫秒），同域名串行。 */
export const FETCH_DELAY_MS = Number(process.env.FETCH_DELAY_MS || 1200);
export const FETCH_TIMEOUT_MS = Number(process.env.FETCH_TIMEOUT_MS || 20000);

export const UA =
  process.env.FETCH_UA ||
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
