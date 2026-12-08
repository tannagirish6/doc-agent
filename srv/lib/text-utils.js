/**
 * Small, dependency-free text helpers used by the chunker and the agent:
 * whitespace normalisation, sentence splitting, keyword extraction, vector math.
 */

const ABBREVIATIONS = [
  'e.g', 'i.e', 'etc', 'vs', 'approx', 'incl', 'excl', 'max', 'min', 'no', 'nr', 'dept', 'mr', 'mrs', 'ms',
  'dr', 'prof', 'inc', 'ltd', 'co', 'corp', 'jan', 'feb', 'mar', 'apr', 'jun', 'jul', 'aug', 'sep', 'sept',
  'oct', 'nov', 'dec', 'art', 'sec', 'para', 'ref', 'p', 'pp', 'fig', 'u.s', 'u.k', 'a.m', 'p.m', 'st', 'resp'
]
const DOT = '\uE000' // placeholder for protected dots (private-use character)

const STOPWORDS = new Set(`a about above after again against all am an and any are aren't as at be because been before being
below between both but by can can't cannot could couldn't did didn't do does doesn't doing don't down during each few for
from further had hadn't has hasn't have haven't having he he'd he'll he's her here here's hers herself him himself his how
how's i i'd i'll i'm i've if in into is isn't it it's its itself let's me more most mustn't my myself no nor not of off on
once only or other ought our ours ourselves out over own same shan't she she'd she'll she's should shouldn't so some such
than that that's the their theirs them themselves then there there's these they they'd they'll they're they've this those
through to too under until up very was wasn't we we'd we'll we're we've were weren't what what's when when's where where's
which while who who's whom why why's with won't would wouldn't you you'd you'll you're you've your yours yourself
yourselves also may might must shall will can could would should please tell know want need get got give does policy
policies company document documents say says said according regarding mean means many much`.split(/\s+/))

/** true for words without meaning of their own ("the", "how", "do", ...) */
export function isStopword(word = '') {
  return STOPWORDS.has(String(word).toLowerCase().replace(/['’]s$/, ''))
}

/** Collapse runs of spaces/tabs, trim each line, keep line breaks */
export function normalizeWhitespace(text = '') {
  return String(text)
    .replace(/\r\n?/g, '\n')
    .replace(/\u00a0/g, ' ')
    .replace(/[ \t\f\v]+/g, ' ')
    .split('\n').map(l => l.trim()).join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

/** Collapse ALL whitespace (incl. line breaks) into single spaces */
export function squash(text = '') {
  return String(text).replace(/\s+/g, ' ').trim()
}

/**
 * Split a text into sentences. Protects common abbreviations, decimals ("3.5"),
 * section numbers ("4.2.1") and treats bullet items / line breaks as boundaries.
 */
export function splitSentences(text = '') {
  let t = normalizeWhitespace(text)
  if (!t) return []
  // protect abbreviations ("e.g.", "No. 5") and dotted numbers ("3.5", "4.2.1")
  for (const abbr of ABBREVIATIONS) {
    const re = new RegExp(`\\b${abbr.replace(/\./g, '\\.')}\\.`, 'gi')
    t = t.replace(re, m => m.replace(/\./g, DOT))
  }
  t = t.replace(/(\d)\.(?=\d)/g, `$1${DOT}`)
  // protect enumerators at line start: "1. Purpose", "4.2. Travel"
  t = t.replace(/(^|\n)(\s*\d+(?:\uE000\d+)*)\.(?=\s)/g, `$1$2${DOT}`)

  const out = []
  // line breaks separate bullets / headings; inside a line split at sentence punctuation
  for (const line of t.split(/\n+/)) {
    const parts = line.split(/(?<=[.!?…]["')\]]?)\s+(?=["'([]?[A-Z0-9•])/)
    for (let p of parts) {
      p = p.replace(new RegExp(DOT, 'g'), '.').trim()
      if (p) out.push(p)
    }
  }
  return out
}

/** very light English stemmer - good enough for keyword overlap scoring */
export function stem(word) {
  let w = word
  if (w.length > 5 && w.endsWith('ies')) return w.slice(0, -3) + 'y'
  if (w.length > 5 && w.endsWith('ing')) w = w.slice(0, -3)
  else if (w.length > 4 && w.endsWith('ed')) w = w.slice(0, -2)
  else if (w.length > 4 && w.endsWith('es') && /(ss|x|ch|sh)es$/.test(w)) w = w.slice(0, -2)
  else if (w.length > 3 && w.endsWith('s') && !w.endsWith('ss')) w = w.slice(0, -1)
  return w
}

/** Lower-cased, stemmed keywords without stop words (numbers are kept) */
export function keywords(text = '') {
  return (String(text).toLowerCase().match(/[a-z0-9][a-z0-9'’-]*/g) || [])
    .map(w => w.replace(/['’]s$/, '').replace(/['’]/g, ''))
    .filter(w => w && !STOPWORDS.has(w) && (w.length > 1 || /\d/.test(w)))
    .map(stem)
}

/**
 * Similarity of two (stemmed) keywords: 1 = same, 0.8 = same word family
 * ("alcohol"/"alcoholic", "reimburs"/"reimbursable", "parent"/"parental"), 0 = different
 */
export function termMatch(a, b) {
  if (a === b) return 1
  const min = Math.min(a.length, b.length)
  if (min < 4) return 0
  let cp = 0
  while (cp < min && a[cp] === b[cp]) cp++
  if (cp >= 6 && cp >= 0.6 * min) return 0.8
  if (cp === min && Math.abs(a.length - b.length) <= 3) return 0.8 // "meal"/"meals", "lock"/"locked"
  return 0
}

/** Fraction of (weighted) query keywords that occur in the candidate text (0..1) */
export function keywordOverlap(queryKeywords, text, idf = null) {
  if (!queryKeywords.length) return 0
  const words = [...new Set(keywords(text))]
  let hit = 0, total = 0
  for (const k of new Set(queryKeywords)) {
    const w = idf?.get(k) ?? 1
    total += w
    let best = 0
    for (const word of words) {
      const m = termMatch(k, word)
      if (m > best) best = m
      if (best === 1) break
    }
    hit += w * best
  }
  return total ? hit / total : 0
}

export function dot(a, b) {
  let s = 0
  for (let i = 0; i < a.length; i++) s += a[i] * b[i]
  return s
}

export function cosine(a, b) {
  let s = 0, na = 0, nb = 0
  for (let i = 0; i < a.length; i++) {
    s += a[i] * b[i]
    na += a[i] * a[i]
    nb += b[i] * b[i]
  }
  return na && nb ? s / Math.sqrt(na * nb) : 0
}

/** element-wise mean of vectors, L2-normalised */
export function centroid(vectors) {
  if (!vectors.length) return []
  const c = new Array(vectors[0].length).fill(0)
  for (const v of vectors) for (let i = 0; i < v.length; i++) c[i] += v[i]
  const n = Math.sqrt(c.reduce((s, x) => s + x * x, 0)) || 1
  return c.map(x => x / n)
}

/** Parse a vector given as array, pgvector text "[1,2,3]" or JSON string */
export function toVector(v) {
  if (!v) return null
  if (Array.isArray(v)) return v
  if (ArrayBuffer.isView(v)) return Array.from(v)
  if (typeof v === 'string') return JSON.parse(v)
  if (typeof v.toArray === 'function') return v.toArray()
  return null
}

export function truncate(text = '', max = 200) {
  const t = squash(text)
  if (t.length <= max) return t
  const cut = t.slice(0, max - 1)
  const at = cut.lastIndexOf(' ')
  return (at > max * 0.6 ? cut.slice(0, at) : cut) + '…'
}

export function round(n, digits = 3) {
  const f = 10 ** digits
  return Math.round(n * f) / f
}
