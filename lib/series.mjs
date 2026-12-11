// One name dictionary per show (ideas 14 + 17): built from AniList's character list for the show,
// with the gender known per character and the Arabic spelling learned the first time it is used — and kept.
//
// Where it lives: the same store the translations are kept in. Nothing is kept twice, nothing is invented.
// Failures are silent on purpose: a show that matches nothing gets today's behaviour, unchanged.

import { animeCharacters, searchAnime } from './anilist.mjs'
import { animeMeta, isAnimeId } from './anime.mjs'
import { parseVideoId } from './episode.mjs'
import { metaFor } from './sources.mjs'

// The catalogue page gives us the name, the year and the genre; AniList does the rest.
export const showFacts = async ({ type, id }, settings) => {
  if (type !== 'series') return null
  let meta
  try {
    meta = isAnimeId(id) ? await animeMeta(id, { kitsu: settings.kitsu || undefined, anilist: settings.anilist || undefined }) : await metaFor({ type, id }, settings)
  } catch { return null }
  const name = String(meta.name || '').trim()
  if (!name) return null
  return { name, year: Number(String(meta.releaseInfo || meta.year || '').slice(0, 4)) || 0, genres: meta.genres || meta.genre || [] }
}

const genderOf = gender => (/^male$/i.test(gender) ? 'man' : /^female$/i.test(gender) ? 'woman' : 'other')

// The list for one show, from wherever it is kept, building it on first use. Null when it cannot be known.
export const seriesNames = async (ref, sources, store, url = '') => {
  const expected = parseVideoId(ref.i)
  if (ref.t !== 'series') return null
  const key = expected?.imdb || String(ref.i).replace(/:/g, '_')
  if (store.getNames) {
    const kept = await store.getNames(key).catch(() => null)
    if (kept && Array.isArray(kept.names)) return kept.names.length ? kept.names : null   // an empty list means "checked, nothing known"
  }
  const facts = await showFacts({ type: ref.t, id: ref.i }, sources)
  if (!facts || !facts.genres.some(genre => /animation/i.test(genre))) return null   // أفلام وأنمي الميديا فقط بحكم التعريف
  let names = []
  try {
    const found = await searchAnime({ name: facts.name, year: facts.year }, url)
    if (found) names = (await animeCharacters(found.id, url)).map(character => ({ name: character.name, native: character.native || '', arabic: '', kind: genderOf(character.gender) })).slice(0, 80)
  } catch { names = null }
  if (!names) return null
  if (store.putNames) await store.putNames(key, { names }).catch(() => {})
  return names.length ? names : null
}

// ── The work's own terms (idea: a series keeps its wording from episode to episode) ──
// A work's terms are the phrases its brief chose a wording for: invented words, ranks, forms of address. They are kept
// per work, and only the ones that occur in the lines of a request are sent with it — so the list never becomes a burden
// on the prompt. Three caps keep it small for good: at most 30 terms per work, the 10 most used are sent, and a term
// that has not been used for the longest time (or was used least) is the one evicted when a new one must fit.
export const MAX_TERMS = 30
export const SENT_TERMS = 10

export const mergeTerms = (prev, incoming, now = Date.now()) => {
  const kept = new Map()
  for (const entry of Array.isArray(prev?.terms) ? prev.terms : []) {
    const term = String(entry?.term || '').trim()
    const arabic = String(entry?.arabic || '').trim()
    if (!term || !arabic) continue
    kept.set(term.toLowerCase(), { term, arabic, uses: Math.max(0, Number(entry.uses) || 0), last: Number(entry.last) || 0 })
  }
  for (const entry of Array.isArray(incoming) ? incoming : []) {
    const term = String(entry?.term || '').trim()
    const arabic = String(entry?.arabic || '').trim()
    if (!term || !arabic) continue
    const key = term.toLowerCase()
    const known = kept.get(key)
    // the first wording chosen for a work stays: the same term is not rewritten in a later episode
    if (known) { known.uses += 1; known.last = now; continue }
    kept.set(key, { term, arabic, uses: 1, last: now })
  }
  // Rank: most used first, then the one used most recently; the weakest — least used, then longest unused — goes first.
  let terms = [...kept.values()]
  terms.sort((a, b) => b.uses - a.uses || b.last - a.last)
  if (terms.length > MAX_TERMS) {
    // A term that just arrived is not dropped for one that has not been used in a long time: the newcomer takes the
    // place of the weakest older entry, so a new episode can always teach the work something.
    const fresh = new Set((Array.isArray(incoming) ? incoming : []).map(entry => String(entry?.term || '').trim().toLowerCase()))
    const arrivals = terms.filter(entry => fresh.has(entry.term.toLowerCase()))
    const others = terms.filter(entry => !fresh.has(entry.term.toLowerCase()))
    terms = [...arrivals, ...others].slice(0, MAX_TERMS)
    terms.sort((a, b) => b.uses - a.uses || b.last - a.last)
  }
  return { terms }
}

// The terms to send with one request: only those that occur in its text, most used first, at most SENT_TERMS.
export const termsFor = (stored, text, at = Date.now()) => {
  const hay = String(text || '').toLowerCase()
  return (Array.isArray(stored?.terms) ? stored.terms : [])
    .filter(entry => hay.includes(String(entry.term || '').toLowerCase()))
    .sort((a, b) => (Number(b.uses) || 0) - (Number(a.uses) || 0) || (Number(b.last) || 0) - (Number(a.last) || 0))
    .slice(0, SENT_TERMS)
    .map(({ term, arabic }) => ({ term, arabic }))
}

// How much of the stored list touches these lines: what the store adds up instead of re-sending the whole list.
export const touchTerms = (stored, text, now = Date.now()) => {
  const hay = String(text || '').toLowerCase()
  for (const entry of Array.isArray(stored?.terms) ? stored.terms : []) {
    if (hay.includes(String(entry.term || '').toLowerCase())) { entry.uses = (Number(entry.uses) || 0) + 1; entry.last = now }
  }
  return stored
}

// Count the terms one request sent: the store keeps the count, and the ranking (and so the caps) follow real use.
export const countTermUses = (stored, terms, now = Date.now()) => {
  const wanted = new Set((Array.isArray(terms) ? terms : []).map(term => String(term || '').toLowerCase()))
  for (const entry of Array.isArray(stored?.terms) ? stored.terms : []) {
    if (!wanted.has(String(entry.term || '').toLowerCase())) continue
    entry.uses = (Number(entry.uses) || 0) + 1
    entry.last = now
  }
  return stored
}

const WORK_KEY = ref => {
  const expected = parseVideoId(ref?.i)
  return expected?.imdb || String(ref?.i || '').replace(/:/g, '_')
}

export const workTerms = async (ref, store) => {
  if (!store?.getTerms || !ref) return null
  return store.getTerms(WORK_KEY(ref)).catch(() => null)
}

export const learnWorkTerms = async (ref, entries, store) => {
  if (!store?.getTerms || !store?.putTerms || !ref) return 0
  const key = WORK_KEY(ref)
  const kept = await store.getTerms(key).catch(() => null)
  const merged = mergeTerms(kept, entries)
  await store.putTerms(key, merged).catch(() => {})
  return merged.terms.length
}

export const touchWorkTerms = async (ref, text, store) => {
  if (!store?.getTerms || !store?.putTerms || !ref) return
  const key = WORK_KEY(ref)
  const kept = await store.getTerms(key).catch(() => null)
  if (!kept?.terms?.length) return
  await store.putTerms(key, touchTerms(kept, text)).catch(() => {})
}

// The kept terms one request sent, counted in the store: read, add one use each, write back.
export const useWorkTerms = async (ref, terms, store) => {
  if (!store?.getTerms || !store?.putTerms || !ref || !terms?.length) return
  const key = WORK_KEY(ref)
  const kept = await store.getTerms(key).catch(() => null)
  if (!kept?.terms?.length) return
  await store.putTerms(key, countTermUses(kept, terms)).catch(() => {})
}

// Merge what a brief reply taught us back into the stored list: the first spelling of an Arabic name stays for good.
// entries: { name, arabic, kind } from a brief. Returns the spellings that were missing and are now kept.
export const learnSeriesNames = async (key, entries, store) => {
  if (!store.getNames || !store.putNames) return 0
  const kept = await store.getNames(key).catch(() => null)
  if (!kept || !Array.isArray(kept.names)) return 0
  const index = new Map(kept.names.map(entry => [entry.name.toLowerCase(), entry]))
  let learned = 0
  for (const entry of entries) {
    const known = index.get(String(entry.name || '').toLowerCase())
    if (!known) continue
    if (!known.arabic && entry.arabic) { known.arabic = String(entry.arabic).slice(0, 80); learned++ }
    if (known.kind === 'other' && ['man', 'woman'].includes(entry.kind)) known.kind = entry.kind
  }
  if (learned) await store.putNames(key, kept).catch(() => {})
  return learned
}

// The stored entry for what the model wrote, if any: exactly as it was written, in no particular case; or, when the
// model wrote a single word and only one stored name starts with it («Eren» → «Eren Yeager»), that one — ambiguously, nothing.
export const storedEntry = (name, seriesList) => {
  const lower = String(name || '').toLowerCase()
  if (!lower) return null
  const exact = seriesList.find(known => known.name.toLowerCase() === lower)
  if (exact) return exact
  if (lower.includes(' ')) return null
  const starting = seriesList.filter(known => known.name.toLowerCase().startsWith(`${lower} `))
  return starting.length === 1 ? starting[0] : null
}

// A brief entry vs the stored dictionary: stored spelling and stored gender win; the model's spelling is only
// used to fill a gap, and it is reported back to be stored. seriesList may be empty; entry comes from the model.
export const applySeriesNames = (entry, seriesList) => {
  if (!seriesList?.length) return { entry, learned: null }
  const stored = storedEntry(entry.name, seriesList)
  if (!stored) return { entry, learned: null }
  const learned = !stored.arabic && entry.arabic ? { name: stored.name, arabic: String(entry.arabic).slice(0, 80), kind: entry.kind } : null
  return {
    entry: { ...entry, arabic: stored.arabic || entry.arabic, kind: ['man', 'woman'].includes(stored.kind) ? stored.kind : entry.kind },
    learned,
  }
}
