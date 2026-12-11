// مصادر ترجمة إضافية (فكرة 25): SubDL و Jimaku — جنب المصدر الحالي (OpenSubtitles عبر Stremio).
//
// لماذا؟ المصدر الحالي ممتاز مع tt<imdb> لكن: (1) كتالوجات الأنمي تسلّم kitsu:<id> أو معرّف مال/أنيلست بدل IMDb،
// فيحصل صفر نتائج؛ (2) المصدر الواحد يغطي المسلسلات الغربية والأفلام غالبًا، وندرة في الفانساب.
// SubDL: قاعدة عامة ضخمة (مجاني: 2000 بحث و50 تنزيل في اليوم). Jimaku: أفضل متخصص بالترجمة اليابانية للأنمي،
// ويفهم معرّف AniList مباشرة. كل واحد بمفتاح المستخدم نفسه — بدون مفتاح يُتخطى صامتًا ولا يظهر أثره.
//
// الشكل المعاد { url, lang, movieReleaseName, subtitleFileName } متوافق مع rank() و حارس الحلقة الغلط في app.mjs.
// ملفات Jimaku تُنزَّل بترويسة التصريح (المفاتيح لا تُلصق في الروابط)، وروابط SubDL تحمل المفتاح نفسه لأنها
// داخل رابط الإضافة أصلًا — أي أن المفتاح لا يغادر عند من يملك الرابط، كما كل إعدادات المستخدم.

import { unzipSync } from 'fflate'
import { parseAnimeId, animeMeta } from './anime.mjs'
import { searchAnime } from './anilist.mjs'
import { parseVideoId } from './episode.mjs'
import { isPrivateHost, safeFetch, decodeSubtitle, readLimited, readTextLimited, readSubtitleLimited, MAX_SUBTITLE_BYTES, MAX_ZIP_BYTES, MAX_UNZIPPED_BYTES } from './config.mjs'

const AGENT = { 'user-agent': 'tarjuman-addon/0.8' }
export const SUBDL_HOST = 'api.subdl.com'
export const SUBDL_DL = 'dl.subdl.com'
export const JIMAKU_HOST = 'jimaku.cc'
// SubSource: أرشيف Subscene (صدرت 2024 بعد إغلاقه) — مفتاح مجاني 60/دقيقة و7200/يوم. المستندات لا تذكر أسماء الحقول،
// فالتنفيذ يقرأ المرشّحين المتوقعين (movieId/subtitleId/link) ويقبل البدائل الشائعة، مثل عميل a4k.
export const SUBSOURCE_HOST = 'api.subsource.net'
export const SUBSOURCE_CDN = 'subsource.net'
// Wyzie Subs: مجمّع 14 مصدرًا خلف مفتاح واحد — مجاني 1000 طلب يوميًا، والروابط تحمل مفتاح المستخدم نفسه
export const WYZIE_HOST = 'sub.wyzie.io'

// تحويل اسم/رمز اللغة من حروف مختلفة إلى رموز ISO 639-2 التي يستعملها الجدول
const LANG2 = {
  en: 'eng', fr: 'fre', es: 'spa', de: 'ger', it: 'ita', pt: 'por', 'pt-br': 'pob', ptbr: 'pob',
  ru: 'rus', tr: 'tur', nl: 'dut', pl: 'pol', ja: 'jpn', ko: 'kor', zh: 'chi', hi: 'hin',
  sv: 'swe', da: 'dan', no: 'nor', nb: 'nor', fi: 'fin', el: 'gre', he: 'heb', fa: 'per', id: 'ind',
  ar: 'ara', cs: 'cze', uk: 'ukr', vi: 'vie', th: 'tha', hu: 'hun', ro: 'rum', bg: 'bul', sr: 'srp',
  fra: 'fre', deu: 'ger', fra_t: 'fre', fas: 'per', ces: 'cze', ron: 'rum', ell: 'gre',
}
const LANG3 = new Set(['eng', 'fre', 'spa', 'ger', 'ita', 'por', 'pob', 'rus', 'tur', 'dut', 'pol', 'jpn', 'kor', 'chi', 'hin', 'swe', 'dan', 'nor', 'fin', 'gre', 'heb', 'per', 'ind', 'ara', 'cze', 'ukr', 'vie', 'tha', 'hun', 'rum', 'bul', 'srp'])
const LANGNAME = {
  english: 'eng', french: 'fre', spanish: 'spa', german: 'ger', italian: 'ita', portuguese: 'por',
  russian: 'rus', turkish: 'tur', dutch: 'dut', polish: 'pol', japanese: 'jpn', korean: 'kor', chinese: 'chi',
  hindi: 'hin', swedish: 'swe', danish: 'dan', norwegian: 'nor', finnish: 'fin', greek: 'gre', hebrew: 'heb',
  persian: 'per', farsi: 'per', indonesian: 'ind', arabic: 'ara', vietnamese: 'vie', czech: 'cze', ukrainian: 'ukr',
}
export const toLang3 = value => {
  const raw = String(value || '').trim().toLowerCase()
  if (!raw) return null
  if (LANG3.has(raw)) return raw
  const name = LANGNAME[raw.replace(/[\s_-]+$/, '').replace(/[\s_]/g, ' ')] || LANGNAME[raw]
  if (name) return name
  const short = raw.replace(/_/g, '-')
  return LANG2[short] || LANG2[short.split('-')[0]] || (/^[a-z]{3}$/.test(short) ? short : null)
}

const TIMEOUT = 4_000
const cache = new Map()   // مفتاح الاستعلام → النتيجة، حتى لا يتكرر النداء مع كل فتح للقائمة
const CACHE_TTL = 10 * 60_000
const cached = async (key, make) => {
  const kept = cache.get(key)
  if (kept && Date.now() - kept.at < CACHE_TTL) return kept.value
  const value = await make()
  if (cache.size > 200) cache.delete(cache.keys().next().value)
  cache.set(key, { at: Date.now(), value })
  return value
}

// cinemeta يعطي اسم العمل وسنته وأنواعه — لأعمال IMDb اللي ما نعرف أنو أنمي إلا منها (نوعها Animation)
const metaForImdb = async (type, imdb, urls = {}) => cached(`meta:${type}:${imdb}`, async () => {
  const metaBase = (urls.meta || 'https://v3-cinemeta.strem.io').replace(/\/+$/, '')
  const body = await getJson(`${metaBase}/meta/${type}/${imdb}.json`, {})
  const meta = body?.meta || {}
  const name = String(meta.name || '').trim()
  if (!name) return null
  const year = Number(String(meta.releaseInfo || meta.year || '').match(/\d{4}/)?.[0]) || 0
  const genres = (meta.genres || meta.genre || []).map(g => String(g).toLowerCase())
  return { name, year, genres }
})

// أنيلست يبحث باسم العمل — لازم لأنمd IMDb (Jimaku يفهم أرقام anilist فقط)
const anilistByName = async (name, year, urls = {}) => cached(`anilist-search:${name}:${year}`, async () => {
  const media = await searchAnime({ name, year }, urls.anilist || '').catch(() => null)
  return media?.id || null
})

const getJson = async (url, headers) => {
  const response = await fetch(url, { headers: { ...AGENT, ...headers }, signal: AbortSignal.timeout(TIMEOUT) })
  if (!response.ok) throw new Error(`${response.status} from ${new URL(url).host}`)
  return JSON.parse(await readTextLimited(response))
}

// ── SubDL ──
const subdlSearch = async ({ id, type, title, year, episode }, apiKey, urls = {}) => cached(`subdl:${id}:${type}:${episode ?? ''}:${title ? `n:${title}` : 'imdb'}:${apiKey.slice(-8)}`, async () => {
  const apiBase = (urls.subdl || `https://${SUBDL_HOST}`).replace(/\/+$/, '')
  const dlBase = (urls.subdlDl || urls.subdl || `https://${SUBDL_DL}`).replace(/\/+$/, '')
  const params = new URLSearchParams({ api_key: apiKey, type: type === 'series' ? 'tv' : 'movie' })
  const plainImdb = /^tt\d{5,10}(?::\d{1,4}:\d{1,4})?$/.test(id) ? String(id).split(':')[0] : null
  if (title) { params.set('film_name', title); if (year) params.set('year', String(year)) }   // التدوير الثاني: بالاسم والسنة
  else if (plainImdb) params.set('imdb_id', plainImdb)
  else return []
  if (episode) params.set('episode_number', String(episode))
  const body = await getJson(`${apiBase}/api/v1/subtitles?${params}`, {})
  const rows = Array.isArray(body?.subtitles) ? body.subtitles : Array.isArray(body?.results) ? body.results : []
  const out = []
  for (const row of rows) {
    const lang = toLang3(row?.lang || row?.language || row?.lang_code)
    let url = String(row?.url || row?.download_url || row?.link || '')
    if (!lang || !url) continue
    if (url.startsWith('/')) url = `${dlBase}${url}`
    else if (!/^https:/i.test(url)) continue
    // رابط التنزيل: SubDL يخدم ملف مضغوط (zip) يحمل api_key بداخله وقت الفتح
    const dl = new URL(url)
    if (!dl.searchParams.has('api_key')) dl.searchParams.set('api_key', apiKey)
    const release = String(row?.release_name || row?.name || row?.file || '').slice(0, 200)
    out.push({ url: dl.toString(), lang, movieReleaseName: release, subtitleFileName: String(row?.file || row?.name || '') })
  }
  return out
})

// ── Jimaku ── (دليل الترجمات اليابانية للأنمي؛ مفتاح مجاني من jimaku.cc/account)
const jimakuSearch = async ({ id, episode, anilistId: knownAnilistId }, apiKey, urls = {}) => cached(`jimaku:${id ?? knownAnilistId}:${episode ?? ''}`, async () => {
  const parsed = id ? parseAnimeId(id) : null
  const anilistId = knownAnilistId ?? (parsed?.family === 'anilist' ? parsed.id : null)
  let target = null
  if (anilistId) target = anilistId
  else if (parsed?.family === 'mal') {
    // مال غائب من أوامر Jimaku؛ نمر على أنيلست بوسيط MAL→AniList (مجاني)
    const meta = await animeMeta(`mal:${parsed.id}`, urls)
    target = meta?.anilistId || null
  } else if (parsed?.family === 'kitsu') {
    const meta = await animeMeta(`kitsu:${parsed.id}`, urls)
    target = meta?.anilistId || null
  }
  if (!target) return []
  const headers = { authorization: apiKey }
  const jimakuBase = (urls.jimaku || `https://${JIMAKU_HOST}`).replace(/\/+$/, '')
  const found = await getJson(`${jimakuBase}/api/entries/search?anime=true&anilist_id=${target}`, headers)
  const entries = Array.isArray(found) ? found : found?.entries || found?.results || []
  const entry = entries.find(e => Number(e?.anilist_id) === target) || entries[0]
  if (!entry?.id) return []
  const filesUrl = `${jimakuBase}/api/entries/${entry.id}/files${episode ? `?episode=${encodeURIComponent(episode)}` : ''}`
  const files = await getJson(filesUrl, headers)
  const list = Array.isArray(files) ? files : files?.files || files?.results || []
  const out = []
  for (const file of list) {
    let url = String(file?.url || '')
    if (!url) continue
    if (url.startsWith('/')) url = `${jimakuBase}${url}`
    else if (!/^https:/i.test(url)) continue
    const name = String(file?.name || '').slice(0, 200)
    if (!/\.(srt|vtt|ass|ssa|sub)$/i.test(name) && !/\.(srt|vtt|ass|ssa|sub)(\?|$)/i.test(url)) continue
    out.push({ url, lang: 'eng', movieReleaseName: name, subtitleFileName: name })   // فانساب: غالبًا إنجليزية
  }
  return out
})

// ── Popcorn Notes / Subtitles: Extended ── (16 مصدر، أفضل توافق أولًا — مفتاح غير مطلوب)
// الرابط الافتراضي: https://popcorn-notes.lsoares.workers.dev
const popcornNotesSearch = async ({ id, type, title, year, episode }, baseUrl, urls = {}) => cached(`pn:${id}:${type}:${episode ?? ''}:${title ? `n:${title}` : 'imdb'}`, async () => {
  const apiBase = (baseUrl || urls.popcorn || `https://popcorn-notes.lsoares.workers.dev`).replace(/\/+$/, '')
  const plainImdb = /^tt\d{5,10}(?::\d{1,4}:\d{1,4})?$/.test(id) ? String(id).split(':')[0] : null
  if (!plainImdb) return []
  const params = new URLSearchParams({ type: type === 'series' ? 'tv' : 'movie' })
  if (title) { params.set('film_name', title); if (year) params.set('year', String(year)) }
  else params.set('imdb_id', plainImdb)
  if (episode) params.set('episode_number', String(episode))
  const body = await getJson(`${apiBase}/subtitles/${type}/${plainImdb}.json?${params}`, {})
  const rows = Array.isArray(body?.subtitles) ? body.subtitles : []
  const out = []
  for (const row of rows) {
    const lang = toLang3(row?.lang || row?.language || row?.lang_code)
    let url = String(row?.url || '')
    if (!lang || !url) continue
    if (!/^https:/i.test(url)) continue
    const release = String(row?.release_name || row?.name || row?.file || '').slice(0, 200)
    out.push({ url, lang, movieReleaseName: release, subtitleFileName: String(row?.file || row?.name || '') })
  }
  return out
})

// ── SubSource ── (أرشيف Subscene؛ مفتاح مجاني من subsource.net/dashboard/api)
// البحث باسم العمل وسنته، ثم قائمة ترجمات العمل، ثم رابط تنزيل لكل ترجمة. المستندات الرسمية تُسمّي المسارات فقط
// ولا تُسمّي الحقول، فالقارئ يقبل الأسماء الشائعة (movieId/id، subtitleId/id، releaseInfo/release_info).
const subsourceApi = urls => {
  const base = (urls.subsource || `https://${SUBSOURCE_HOST}`).replace(/\/+$/, '')
  return /\/api\/v\d+$/.test(base) ? base : `${base}/api/v1`   // a bare address (a stand-in) gets the documented path
}

const subsourceSearch = async ({ id, type, title, year, episode, season: wantedSeason, lang }, apiKey, urls = {}) => {
  const apiBase = subsourceApi(urls)
  const key = `ss:${id}:${type}:${episode ?? ''}:${title ? `n:${title}` : 'imdb'}:${apiKey.slice(-8)}`
  return cached(key, async () => {
    const headers = { 'x-api-key': apiKey }
    // الاسم والسنة: من الطلب إن وُجدا، وإلا من cinemeta (المصدر الوحيد الذي يعرف الاسم من معرّف IMDb)
    let name = String(title || '').trim()
    let releaseYear = Number(year) || 0
    const plainImdb = /^tt\d{5,10}/.exec(id)?.[0] || null
    if (!name) {
      const meta = plainImdb ? await metaForImdb(type, plainImdb, urls).catch(() => null) : null
      if (!meta?.name) return []
      name = meta.name
      releaseYear = releaseYear || meta.year
    }
    const found = await getJson(`${apiBase}/movies/search?${new URLSearchParams({
      searchType: 'text', q: [name, releaseYear || ''].filter(Boolean).join(' '), limit: '10',
    })}`, headers)
    const rows = Array.isArray(found) ? found : found?.results || found?.data || []
    const wantType = type === 'series' ? 'tvseries' : 'movie'
    const norm = value => String(value || '').toLowerCase().replace(/[^a-z0-9]/g, '')
    const candidates = rows.filter(row => {
      const rowType = String(row?.type || 'movie').toLowerCase()
      if (wantType === 'movie' ? rowType !== 'movie' : rowType === 'movie') return false
      const rowYear = Number(String(row?.releaseYear || row?.year || '').match(/\d{4}/)?.[0]) || 0
      if (releaseYear && rowYear && Math.abs(rowYear - releaseYear) > 1) return false
      return norm(row?.title).includes(norm(name).slice(0, 12)) || norm(name).includes(norm(row?.title).slice(0, 12))
    })
    const movie = candidates[0] || rows[0]
    if (!movie) return []
    // للمسلسلات: الموسم له رابط/معرّف خاص في قائمة المواسم، كما يفعل عميل a4k
    let movieId = movie?.movieId ?? movie?.id ?? null
    const seasons = Array.isArray(movie?.seasons) ? movie.seasons : []
    if (type === 'series' && seasons.length && wantedSeason != null) {
      const chosen = seasons.find(entry => Number(entry?.season) === Number(wantedSeason)) || seasons[0]
      movieId = chosen?.movieId ?? chosen?.id ?? movieId
    }
    if (movieId == null) return []
    // اللغة المطلوبة: المصدر يستخدم الأسماء الكاملة بحروف صغيرة (english/french/…)
    const langNames = { eng: 'english', fre: 'french', spa: 'spanish', ger: 'german', ita: 'italian', por: 'portuguese', pob: 'portuguese', rus: 'russian', tur: 'turkish', dut: 'dutch', pol: 'polish', jpn: 'japanese', kor: 'korean', chi: 'chinese', hin: 'hindi', ara: 'arabic' }
    const params = new URLSearchParams({ movieId: String(movieId), limit: '50' })
    const wantedLang = langNames[toLang3(lang)]
    if (wantedLang) params.set('language', wantedLang)
    const list = await getJson(`${apiBase}/subtitles?${params}`, headers)
    const subs = Array.isArray(list) ? list : list?.subtitles || list?.results || []
    const out = []
    for (const sub of subs) {
      const subId = sub?.subtitleId ?? sub?.id ?? sub?.subId
      const lang = toLang3(sub?.language || sub?.lang)
      if (subId == null || !lang) continue
      const release = String(sub?.releaseInfo || sub?.release_info || sub?.release || sub?.name || '').slice(0, 200)
      out.push({
        url: `${apiBase}/subtitles/${encodeURIComponent(String(subId))}/download`,
        lang, movieReleaseName: release, subtitleFileName: release,
      })
    }
    return out
  })
}

// ── Wyzie Subs ── (مجمّع: 14 مصدرًا بمفتاح واحد؛ مجاني 1000 طلب يوميًا — مفتاح من sub.wyzie.io/redeem)
// يبحث بمعرّف IMDb مباشرة، ويقبل اسم ملف الفيديو ليقرّب النتيجة من نسخة المشاهد (ورتبته score تُستخدم للترتيب).
const WYZIE_LANG1 = { eng: 'en', fre: 'fr', spa: 'es', ger: 'de', ita: 'it', por: 'pt', pob: 'pt-BR', rus: 'ru', tur: 'tr', dut: 'nl', pol: 'pl', jpn: 'ja', kor: 'ko', chi: 'zh', hin: 'hi', swe: 'sv', dan: 'da', nor: 'no', fin: 'fi', gre: 'el', heb: 'he', per: 'fa', ind: 'id', ara: 'ar', cze: 'cs', ukr: 'uk', vie: 'vi', tha: 'th', hun: 'hu', rum: 'ro', bul: 'bg', srp: 'sr' }

const wyzieSearch = async ({ id, type, episode, season, filename, lang }, apiKey, urls = {}) => {
  const base = (urls.wyzie || `https://${WYZIE_HOST}`).replace(/\/+$/, '')
  const key = `wy:${id}:${type}:${season ?? ''}:${episode ?? ''}:${lang}:${filename || ''}:${apiKey.slice(-8)}`
  return cached(key, async () => {
    const plainImdb = /^tt\d{5,10}/.exec(id)?.[0]
    if (!plainImdb) return []   // Wyzie يعرف IMDb/TMDB وأنمي فقط؛ لا نُخمّن باسم العمل
    const params = new URLSearchParams({ id: plainImdb, key: apiKey, format: 'srt,ass,ssa,vtt' })
    const language = WYZIE_LANG1[lang]
    if (language) params.set('language', language)
    if (episode != null) { params.set('season', String(season ?? 1)); params.set('episode', String(episode)) }
    if (filename) params.set('video', filename)   // الاسم يرفع درجة الملف المطابق لنسخة المشاهد
    const body = await getJson(`${base}/search?${params}`, {})
    const rows = Array.isArray(body) ? body : body?.subtitles || body?.results || []
    const out = []
    for (const row of rows) {
      const url = String(row?.url || row?.download || '')
      const code = toLang3(row?.language || row?.lang || '')
      // An address that is not https is dropped at download time anyway (the allowed hosts); a stand-in in tests is http
      if (!/^https?:/i.test(url) || !code) continue
      // عنوان Wyzie يحمل المفتاح والمخزن المؤقت؛ نتركه كما هو (يعمل مرة واحدة لكل طلب)
      out.push({
        url, lang: code,
        movieReleaseName: String(row?.release || row?.fileName || '').slice(0, 200),
        subtitleFileName: String(row?.fileName || '').slice(0, 200),
        score: Number(row?.rank?.score) || 0,
        hash: Boolean(row?.matchedRelease && filename && String(row.matchedRelease).includes(filename.replace(/\.[^.]+$/, ''))),
      })
    }
    return out
  })
}

// ── مصدر واحد يُجرَّب من صفحة الإعدادات: مفتاحه صالح؟ وهل يرد؟ ──
// Every result is one of: ok (the provider answered), empty (it answered with nothing for this title),
// bad-key (it refused the key), unreachable (no answer at all), off (not configured).
// A probe never throws: what went wrong is the answer.
const probeOne = async (what, run) => {
  const started = Date.now()
  const seconds = () => +((Date.now() - started) / 1000).toFixed(1)
  try {
    const value = await run()
    const count = Array.isArray(value) ? value.length : 0
    return { source: what, ok: true, status: count ? 'ok' : 'empty', count, seconds: seconds() }
  } catch (error) {
    const message = String(error?.message || error)
    const code = Number((message.match(/^(\d{3}) /) || [])[1]) || 0
    if (error?.name === 'TimeoutError' || error?.name === 'AbortError') {
      return { source: what, ok: false, status: 'unreachable', error: `لم يرد خلال ${TIMEOUT / 1000} ثانية`, seconds: seconds() }
    }
    if ([401, 403, 407].includes(code)) return { source: what, ok: false, status: 'bad-key', error: `${code} — المفتاح مرفوض`, seconds: seconds() }
    if (code) return { source: what, ok: false, status: 'unreachable', error: `${code} — الخدمة ردّت بخطأ`, seconds: seconds() }
    return { source: what, ok: false, status: 'unreachable', error: message.slice(0, 160), seconds: seconds() }
  }
}

// SubDL: one real search by a known title. It is cheap and it says everything the settings page needs to say.
export const probeSubdl = (apiKey, urls = {}) => probeOne('subdl', async () => {
  const apiBase = (urls.subdl || `https://${SUBDL_HOST}`).replace(/\/+$/, '')
  const params = new URLSearchParams({ api_key: apiKey, type: 'movie', imdb_id: 'tt0111161' })   // The Shawshank Redemption
  const body = await getJson(`${apiBase}/api/v1/subtitles?${params}`, {})
  if (body?.status === false || body?.success === false) throw new Error(String(body?.error || body?.message || 'رفض المفتاح'))
  return Array.isArray(body?.subtitles) ? body.subtitles : []
})

// Jimaku: one small search that proves the key without needing a title of the viewer's
export const probeJimaku = (apiKey, urls = {}) => probeOne('jimaku', async () => {
  const base = (urls.jimaku || `https://${JIMAKU_HOST}`).replace(/\/+$/, '')
  const body = await getJson(`${base}/api/entries/search?anime=true&anilist_id=1`, { authorization: apiKey })
  if (body?.error || body?.success === false) throw new Error(String(body?.error || 'رفض المفتاح'))
  return Array.isArray(body) ? body : body?.entries || []
})

// SubSource: one real search by name — it says whether the key is taken (a refused key is 401/403)
export const probeSubsource = (apiKey, urls = {}) => probeOne('subsource', async () => {
  const apiBase = subsourceApi(urls)
  const body = await getJson(`${apiBase}/movies/search?${new URLSearchParams({ searchType: 'text', q: 'The Shawshank Redemption 1994', limit: '3' })}`, { 'x-api-key': apiKey })
  return Array.isArray(body) ? body : body?.results || body?.data || []
})

// Wyzie: the same question — one search that the key must be accepted for
export const probeWyzie = (apiKey, urls = {}) => probeOne('wyzie', async () => {
  const base = (urls.wyzie || `https://${WYZIE_HOST}`).replace(/\/+$/, '')
  const body = await getJson(`${base}/search?${new URLSearchParams({ id: 'tt0111161', language: 'en', key: apiKey })}`, {})
  return Array.isArray(body) ? body : body?.subtitles || body?.results || []
})

// Popcorn Notes / Extended: a plain list request for a known film
export const probePopcorn = (baseUrl, urls = {}) => probeOne('popcorn', async () => {
  const base = (baseUrl || urls.popcorn || 'https://popcorn-notes.lsoares.workers.dev').replace(/\/+$/, '')
  const body = await getJson(`${base}/subtitles/movie/tt0111161.json`, {})
  return Array.isArray(body?.subtitles) ? body.subtitles : []
})

// The main source (OpenSubtitles v3 through the configured address), asked the way a player asks it
export const probeSourceAddress = source => probeOne('source', async () => {
  const response = await fetch(`${source.replace(/\/+$/, '')}/subtitles/movie/tt0111161.json`, { headers: AGENT, signal: AbortSignal.timeout(TIMEOUT) })
  if (!response.ok) throw new Error(`${response.status} from ${new URL(source).host}`)
  const body = JSON.parse(await readTextLimited(response))
  return Array.isArray(body?.subtitles) ? body.subtitles : []
})

// كل مصادر الترجمة مرة واحدة: الرئيسي والإضافية (التي لها مفتاح أو رابط)
export const probeSources = async (cfg, urls = {}) => {
  const jobs = [probeSourceAddress(urls.source || 'https://opensubtitles-v3.strem.io')]
  const sd = String(cfg?.sd || '').trim()
  const jm = String(cfg?.jm || '').trim()
  const ss = String(cfg?.ss || '').trim()
  const wy = String(cfg?.wy || '').trim()
  const ex = String(cfg?.ex || '').trim()
  if (sd) jobs.push(probeSubdl(sd, urls))
  if (jm) jobs.push(probeJimaku(jm, urls))
  if (ss) jobs.push(probeSubsource(ss, urls))
  if (wy) jobs.push(probeWyzie(wy, urls))
  jobs.push(probePopcorn(ex, urls))   // بلا رابط يُجرَّب المضيف الرسمي، كما يجري في البحث فعلًا
  return Promise.all(jobs)
}

// القائمة من المصادر الإضافية؛ ترجع [] عند غياب المفتاح أو أي فشل — فشل مصدر إضافي يجب ألا يُسقط الرئيسي
// urls: { kitsu, anilist, subdl, subdlDl, jimaku, meta, popcorn } لبيئات الاختبار والنشر الذاتي
// empty: المصدر الرئيسي رجع فاضي (ما فيه أي ترجمة مطابقة) — إشارة لتجربة الاسم والسنة والأنمي/أنيلست، فقط وقتها
export const extraSubtitles = async ({ type, id, title, year, episode, filename = '', empty = false }, cfg, urls = {}) => {
  const sd = String(cfg?.sd || '').trim()
  const jm = String(cfg?.jm || '').trim()
  const ss = String(cfg?.ss || '').trim()
  const wy = String(cfg?.wy || '').trim()
  const pn = String(cfg?.ex || '').trim()   // رابط source إضافي (اكستندد/بوب كورن نوتس) — اختياري، افتراضيًا المضيف الرسمي
  if (!sd && !jm && !ss && !wy && !pn) return []
  const anime = parseAnimeId(id)
  const imdb = parseVideoId(id)   // { season, episode } لأعمال IMDb أو null
  const season = imdb?.season ?? null
  // اللغة المصدر التي يطلبها المشاهد — SubSource وWyzie يرشّحان بها بدل أن يعيدا كل اللغات
  const lang = cfg.src || 'eng'
  let resolved = { title, year, episode: episode ?? imdb?.episode ?? null }
  if (anime) {
    const meta = await animeMeta(id, urls).catch(() => null)
    resolved = {
      title: resolved.title ?? meta?.title ?? '',
      year: resolved.year ?? meta?.year ?? 0,
      episode: resolved.episode ?? meta?.episode ?? null,
    }
  }
  const jobs = []
  if (sd) {
    jobs.push((async () => {
      const first = await subdlSearch({ id, type, ...resolved }, sd, urls)
      if (first.length) return first
      // SubDL ما يعرف imdb لكل أنمي — جرّب بالاسم والسنة من cinemeta (فقط هذي الحالة)
      if (!empty) return first
      const imdbOnly = /^tt\d{5,10}/.exec(id)?.[0]
      const meta = imdbOnly ? await metaForImdb(type, imdbOnly, urls).catch(() => null) : null
      if (!meta?.name) return first
      return subdlSearch({ id, type, title: meta.name, year: meta.year, episode: resolved.episode }, sd, urls)
    })())
  }
  if (jm) {
    jobs.push((async () => {
      if (anime) return jimakuSearch({ id, episode: resolved.episode }, jm, urls)
      // أنمي بمعرّف IMDb (مثل Anik/AniList Pro في Nuvio): Jimaku يفهم anilist فقط — نبحث بالاسم عبر cinemeta→أنيلست
      if (!imdb || type !== 'series' || resolved.episode == null || !empty) return []
      const imdbOnly = /^tt\d{5,10}/.exec(id)?.[0]
      const meta = imdbOnly ? await metaForImdb(type, imdbOnly, urls).catch(() => null) : null
      if (!meta?.name || !meta.genres.includes('animation')) return []   // أنمي فقط (نوع Animation)
      const anilistId = await anilistByName(meta.name, meta.year, urls)
      if (!anilistId) return []
      return jimakuSearch({ episode: resolved.episode, anilistId }, jm, urls)
    })())
  }
  if (ss) {
    jobs.push(subsourceSearch({ id, type, ...resolved, season, filename, lang }, ss, urls))
  }
  if (wy) {
    jobs.push(wyzieSearch({ id, type, episode: resolved.episode, season, filename, lang }, wy, urls))
  }
  // اكستندد/بوب كورن نوتس — دائمًا يُضاف، إن لم يدخل المستخدم رابطًا يُستخدم الرابط الرسمي
  let popcornBase = pn || `https://popcorn-notes.lsoares.workers.dev`
  if (!isPopcornUrlAllowed(popcornBase)) popcornBase = `https://popcorn-notes.lsoares.workers.dev`
  jobs.push((async () => {
    return popcornNotesSearch({ id, type, title: resolved.title, year: resolved.year, episode: resolved.episode }, popcornBase, urls)
  })())
  if (!jobs.length) return []
  const deadline = Math.max(100, Number(urls.extraMs) || EXTRA_DEADLINE_MS)
  const values = await settleWithin(jobs, deadline)
  return values.flatMap(value => Array.isArray(value) ? value : [])
}

const POP_IPV4 = /^\d{1,3}(\.\d{1,3}){3}$/
export const isPopcornUrlAllowed = base => {
  let url
  try { url = new URL(base) } catch { return false }
  if (url.protocol !== 'https:') return false
  const host = url.hostname.replace(/^\[|\]$/g, '')
  return !isPrivateHost(host)
}

const SUB_EXT = /\.(srt|vtt|ass|ssa|sub)$/i
// A player asks for the subtitle list and gives up after ~10 s. Optional providers must never
// hold that request: take whatever has arrived by the deadline and drop the rest.
export const EXTRA_DEADLINE_MS = 3_000
export const settleWithin = (jobs, ms) => new Promise(resolve => {
  const values = []
  let left = jobs.length
  if (!left) return resolve(values)
  const timer = setTimeout(() => resolve(values.slice()), ms)
  for (const job of jobs) {
    Promise.resolve(job).then(value => { values.push(value) }, () => {}).finally(() => {
      left -= 1
      if (left === 0) { clearTimeout(timer); resolve(values.slice()) }
    })
  }
})

const PICK = ['.srt', '.ass', '.ssa', '.vtt', '.sub']

// فتح حزمة SubDL: نختار ملف الترجمة الأنسب (الأولوية: srt ثم ass ثم vtt…) — الحزمة قد تحمل ملفًا لكل لغة
export const unzipSubtitle = (buffer, preferLang3 = '') => {
  const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer)
  // fflate يستدعي filter قبل فك أي ملف، فنرفض الملفات التي تُعلن حجماً خادعاً ولا نضخّها في الذاكرة
  const entries = unzipSync(bytes, {
    filter: info => info.originalSize <= MAX_UNZIPPED_BYTES && info.size <= MAX_ZIP_BYTES
  })
  const inflated = Object.values(entries).reduce((sum, data) => sum + data.byteLength, 0)
  if (inflated > MAX_UNZIPPED_BYTES) throw new Error('حزمة الترجمة أكبر من الحد المسموح')
  const best = Object.entries(entries)
    .filter(([name]) => SUB_EXT.test(name))
    .sort(([a], [b]) => {
      const extA = PICK.findIndex(ext => a.toLowerCase().endsWith(ext)), extB = PICK.findIndex(ext => b.toLowerCase().endsWith(ext))
      const rankA = extA < 0 ? 99 : extA, rankB = extB < 0 ? 99 : extB
      const langA = preferLang3 && new RegExp(`(^|[^a-z])${preferLang3.slice(0, 2)}([^a-z]|$)`, 'i').test(a) ? 0 : 1
      const langB = preferLang3 && new RegExp(`(^|[^a-z])${preferLang3.slice(0, 2)}([^a-z]|$)`, 'i').test(b) ? 0 : 1
      return langA - langB || rankA - rankB || a.localeCompare(b)
    })[0]
  if (!best) throw new Error('الحزمة ما تحتوي ملف ترجمة مدعوم')
  return decodeSubtitle(best[1])
}

// تنزيل محتوى الترجمة لرابط إضافي؛ يعطي نصًا جاهزًا لـ parseSubtitle
// urls: { subdl, subdlDl, jimaku } — عميل الاختبار/النشر الذاتي؛ وبدونها تُطابق المضيفون الرسميون بالاسم
export const fetchExtraSubtitle = async (url, cfg, settings, urls = {}) => {
  if (!settings.allow.test(url)) throw new Error('subtitle address not allowed')
  const host = new URL(url).hostname
  const subdlBase = urls.subdlDl || urls.subdl
  const jimakuBase = urls.jimaku
  if ((subdlBase && url.startsWith(subdlBase.replace(/\/+$/, ''))) || host === SUBDL_DL || /(^|\.)subdl\.com$/.test(host)) {
    const response = await safeFetch(url, { headers: AGENT, signal: AbortSignal.timeout(25_000) })
    if (!response.ok) throw new Error(`${response.status} from ${host}`)
    const buffer = await readLimited(response, MAX_ZIP_BYTES)
    const text = unzipSubtitle(buffer)
    if (text.length > 3_000_000) throw new Error('subtitle file too large')
    return text
  }
  if ((jimakuBase && url.startsWith(jimakuBase.replace(/\/+$/, ''))) || host === JIMAKU_HOST || host.endsWith(`.${JIMAKU_HOST}`)) {
    const headers = String(cfg?.jm || '').trim() ? { authorization: String(cfg.jm).trim() } : {}
    const response = await safeFetch(url, { headers: { ...AGENT, ...headers }, signal: AbortSignal.timeout(20_000) })
    if (!response.ok) throw new Error(`${response.status} from ${host}`)
    const text = await readSubtitleLimited(response)
    if (text.length > 3_000_000) throw new Error('subtitle file too large')
    return text
  }
  // SubSource: التنزيل قد يكون zip أو ملفًا مباشرًا — نتحقق من السحر (PK) بدل الوثوق بالترويسة
  if ((urls.subsource && url.startsWith(urls.subsource.replace(/\/+$/, ''))) || host === SUBSOURCE_HOST || /(^|\.)subsource\.net$/.test(host)) {
    const headers = String(cfg?.ss || '').trim() ? { 'x-api-key': String(cfg.ss).trim() } : {}
    const response = await safeFetch(url, { headers: { ...AGENT, ...headers }, signal: AbortSignal.timeout(20_000) })
    if (!response.ok) throw new Error(`${response.status} from ${host}`)
    const buffer = await readLimited(response, MAX_ZIP_BYTES)
    const text = buffer[0] === 0x50 && buffer[1] === 0x4b ? unzipSubtitle(buffer) : decodeSubtitle(buffer)
    if (text.length > 3_000_000) throw new Error('subtitle file too large')
    return text
  }
  // عنوان آخر: نعامله كأي ملف نصي (نفس سلوك المصدر الرئيسي)
  const response = await safeFetch(url, { headers: AGENT, signal: AbortSignal.timeout(20_000) })
  if (!response.ok) throw new Error(`${response.status} from ${host}`)
  const text = await readSubtitleLimited(response)
  if (text.length > 3_000_000) throw new Error('subtitle file too large')
  return text
}
