/**
 * Extractive answer composition (no LLM):
 *   1. take the best matching passages of the hybrid search
 *   2. split them into sentences (section headings are skipped, but remembered for citations)
 *   3. re-rank the sentences against the question:
 *        semantic score = cosine(question embedding, sentence embedding)   (1 batch call to the embed API)
 *        keyword score  = IDF-weighted keyword overlap (word families match: alcohol ~ alcoholic)
 *   4. quote the best sentences (plus the list items a sentence introduces), grouped by document,
 *      with citation markers [n] that point to the returned sources.
 */
import cds from '@sap/cds'
import { embedBatch } from '../lib/embedding-client.js'
import { isHeadingLine } from '../lib/chunker.js'
import { dot, keywordOverlap, keywords, round, splitSentences, squash } from '../lib/text-utils.js'
import { pageLabel } from './tools.js'

const LOG = cds.log('agent')

/** hybrid relevance below this -> "not found" */
export const MIN_RELEVANCE = 0.25
const MAX_SENTENCES = 3
const MAX_ANSWER_CHARS = 900
const QUANTITY_QUESTION = /\b(how (many|much|long|often|soon|far|old)|limit|maximum|minimum|max|min|rate|amount|allowance|deadline|within|until|percent|per (day|night|week|month|year)|cost|price|fee|number of)\b/i

const norm = s => squash(s).toLowerCase().replace(/[^a-z0-9 ]/g, '')

/** sentence without end punctuation and only a few words -> a heading / label, not an answer */
function looksLikeHeading(s) {
  return !/[.!?:;)"”]$/.test(s) && !s.startsWith('•') && s.split(/\s+/).length <= 10
}

/** all answer candidates of one passage, in document order, with the section they belong to */
function sentencesOf(src) {
  const lines = src.text.split('\n')
  const out = []
  let section = src.heading || null
  lines.forEach((line, i) => {
    const next = lines.slice(i + 1).find(l => l.trim()) || ''
    if (isHeadingLine(line, next)) {
      section = squash(line.replace(/^#{1,6}\s+/, ''))
      return
    }
    for (const s of splitSentences(line)) {
      const text = squash(s)
      if (text) out.push({ text, section, src, pos: out.length })
    }
  })
  return out
}

function confidenceOf(bestRelevance, bestSentence) {
  if (bestRelevance >= 0.5 || (bestSentence ?? 0) >= 0.62) return 'high'
  if (bestRelevance >= 0.36 || (bestSentence ?? 0) >= 0.48) return 'medium'
  return 'low'
}

/**
 * @param {{question:string, queryVector:number[], sources:object[]}} input  sources sorted by score desc
 * @returns {Promise<{answer:string, confidence:string, cited:number[], rerank:object}>}
 */
export async function composeAnswer({ question, queryVector, sources }) {
  const best = sources[0]?.score ?? 0
  if (!sources.length || best < MIN_RELEVANCE) {
    return {
      answer: sources.length
        ? "I couldn't find a passage in the uploaded policy documents that answers this question. " +
          'Try rephrasing it, or ask "list documents" to see what is available.'
        : 'There are no indexed policy documents yet. Please upload a policy document first (Documents tab).',
      confidence: 'none',
      cited: [],
      rerank: { candidates: 0, bestRelevance: round(best, 3) }
    }
  }

  // 1+2: candidate sentences from the strongest passages
  const top = sources.filter((s, i) => i < 3 || s.score >= best - 0.04).filter(s => s.score >= best * 0.6).slice(0, 4)
  const all = new Map() // src.rank -> sentences (document order)
  const pool = []
  const seen = new Set()
  for (const src of top) {
    const sentences = sentencesOf(src)
    all.set(src.rank, sentences)
    for (const c of sentences) {
      const key = norm(c.text)
      if (c.text.length < 20 || c.text.length > 700 || seen.has(key) || looksLikeHeading(c.text)) continue
      seen.add(key)
      pool.push(c)
    }
  }
  const cands = pool.slice(0, 64)
  if (!cands.length) return { answer: top[0].text, confidence: confidenceOf(best), cited: [top[0].rank], rerank: { candidates: 0 } }

  // 3: re-rank
  let semantic = null
  try {
    const vecs = await embedBatch(cands.map(c => c.text))
    semantic = vecs.map(v => dot(v, queryVector))
  } catch (e) {
    LOG.warn('sentence re-ranking without embeddings:', e.message)
  }
  const qk = keywords(question)
  const df = new Map()
  for (const c of cands) for (const k of new Set(keywords(c.text))) df.set(k, (df.get(k) || 0) + 1)
  const idf = new Map(qk.map(k => [k, Math.log(1 + cands.length / (1 + (df.get(k) || 0)))]))
  const wantsQuantity = QUANTITY_QUESTION.test(question)
  cands.forEach((c, i) => {
    c.lex = keywordOverlap(qk, c.text, idf)
    c.sem = semantic ? semantic[i] : null
    c.score = semantic
      ? 0.6 * c.sem + 0.3 * c.lex + 0.1 * c.src.score
      : 0.6 * c.lex + 0.4 * c.src.score
    if (wantsQuantity && /\d/.test(c.text)) c.score += 0.03
  })
  const ranked = [...cands].sort((a, b) => b.score - a.score)
  LOG.debug('re-ranked sentences', ranked.slice(0, 6).map(c =>
    `${round(c.score, 3)} sem=${round(c.sem ?? 0, 3)} lex=${round(c.lex, 3)} src#${c.src.rank} | ${c.text.slice(0, 90)}`))

  // 4: select sentences - the best one, plus close runners-up
  const first = ranked[0]
  const chosen = [first]
  for (const c of ranked.slice(1)) {
    if (chosen.length >= MAX_SENTENCES) break
    const sameDoc = c.src.documentId === first.src.documentId
    if (c.score >= first.score - (sameDoc ? 0.05 : 0.025) && c.score > 0.3) chosen.push(c)
  }
  // a sentence that introduces a list ("... the following:") needs its items
  for (const c of [...chosen]) {
    if (!/:\s*$/.test(c.text)) continue
    const sentences = all.get(c.src.rank)
    for (let p = c.pos + 1; p < sentences.length && p <= c.pos + 4; p++) {
      if (chosen.some(x => x.src === c.src && x.pos === p)) continue
      chosen.push(sentences[p])
    }
  }

  // group by document (best document first), sentences in document order
  const groups = new Map()
  for (const c of chosen) {
    const id = c.src.documentId
    if (!groups.has(id)) groups.set(id, { title: c.src.title, items: [] })
    groups.get(id).items.push(c)
  }
  const parts = []
  let length = 0
  let firstGroup = true
  for (const g of groups.values()) {
    g.items.sort((a, b) => a.src.chunkIndex - b.src.chunkIndex || a.pos - b.pos)
    const pages = [...new Set(g.items.map(i => pageLabel(i.src)).filter(Boolean))]
    const sections = [...new Set(g.items.map(i => i.section).filter(Boolean))]
    const where = [`"${g.title}"`, pages.length === 1 ? pages[0] : null, sections.length === 1 ? sections[0] : null]
      .filter(Boolean).join(', ')
    const lines = []
    for (const it of g.items) {
      if (length > MAX_ANSWER_CHARS && lines.length) break
      const t = it.text.replace(/^•\s*/, '')
      lines.push(`• ${t} [${it.src.rank}]`)
      length += t.length
    }
    parts.push(`${firstGroup ? 'According to' : 'Also relevant –'} ${where}:\n${lines.join('\n')}`)
    firstGroup = false
  }

  const bestSentence = semantic ? Math.max(...cands.map(c => c.sem)) : null
  const confidence = confidenceOf(best, bestSentence)
  let answer = parts.join('\n\n')
  if (confidence === 'low') answer = "I'm not completely sure – this is the closest match I found in the policies:\n\n" + answer

  return {
    answer,
    confidence,
    cited: [...new Set(chosen.map(c => c.src.rank))],
    rerank: {
      candidates: cands.length,
      semantic: !!semantic,
      bestRelevance: round(best, 3),
      bestSentenceScore: bestSentence != null ? round(bestSentence, 3) : null,
      chosen: chosen.length
    }
  }
}
