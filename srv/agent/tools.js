/**
 * Agent tools. They are used
 *   - by the PolicyAgent planner (srv/agent/policy-agent.js) and
 *   - directly by the AgentService functions, which are published as MCP tools.
 */
import cds from '@sap/cds'
import { embed, embedBatch } from '../lib/embedding-client.js'
import { vectorStore } from '../lib/vector-store.js'
import { lexicalIndex } from '../lib/lexical-index.js'
import { isHeadingLine } from '../lib/chunker.js'
import { centroid, dot, keywords, keywordOverlap, round, splitSentences, squash } from '../lib/text-utils.js'

/** weights of the hybrid relevance score */
export const VECTOR_WEIGHT = 0.7
export const KEYWORD_WEIGHT = 0.3

/** Map a search hit to the AgentService.Source type */
export function toSource(hit, rank) {
  return {
    rank,
    documentId: hit.documentId,
    title: hit.title,
    fileName: hit.fileName,
    category: hit.category ?? null,
    chunkId: hit.chunkId,
    chunkIndex: hit.chunkIndex,
    pageFrom: hit.pageFrom ?? null,
    pageTo: hit.pageTo ?? null,
    heading: hit.heading ?? null,
    score: round(hit.score, 4),
    vectorScore: round(hit.vectorScore ?? hit.score, 4),
    keywordScore: round(hit.keywordScore ?? 0, 4),
    text: hit.text
  }
}

/** "p. 3" / "pp. 3-4" / "" */
export function pageLabel(s) {
  if (s.pageFrom == null) return ''
  return s.pageTo != null && s.pageTo !== s.pageFrom ? `pp. ${s.pageFrom}-${s.pageTo}` : `p. ${s.pageFrom}`
}

/**
 * Hybrid search:
 *   vector search (pgvector / in-app cosine)  +  keyword search (BM25)
 *   relevance = 0.7 * cosine similarity + 0.3 * keyword coverage
 * @param {{query:string, topK?:number, documentIds?:string[], vector?:number[], keywordQuery?:string}} o
 * @returns {Promise<{vector:number[], sources:object[]}>}
 */
export async function searchPolicies({ query, topK = 5, documentIds, vector, keywordQuery } = {}) {
  if (!query?.trim() && !vector) throw Object.assign(new Error('query must not be empty'), { status: 400 })
  const v = vector ?? (await embed(query))
  const k = Math.max(1, Math.min(20, Number(topK) || 5))
  const kq = keywordQuery ?? query ?? ''
  const pool = Math.max(k, 8)
  const [dense, lexical] = await Promise.all([
    vectorStore.search(v, { topK: pool, documentIds }),
    kq.trim() ? lexicalIndex.search(kq, { topK: pool, documentIds }) : []
  ])

  const byId = new Map()
  for (const d of dense) byId.set(d.chunkId, { ...d, vectorScore: d.score, keywordScore: null })
  for (const l of lexical) {
    const e = byId.get(l.chunkId)
    if (e) e.keywordScore = l.coverage
    else byId.set(l.chunkId, { ...l, vectorScore: null, keywordScore: l.coverage })
  }
  const entries = [...byId.values()]
  const needVector = entries.filter(e => e.vectorScore == null).map(e => e.chunkId)
  const needKeyword = entries.filter(e => e.keywordScore == null).map(e => e.chunkId)
  const [vs, ks] = await Promise.all([
    vectorStore.scoreChunks(v, needVector),
    kq.trim() ? lexicalIndex.coverage(kq, needKeyword) : new Map()
  ])
  for (const e of entries) {
    if (e.vectorScore == null) e.vectorScore = vs.get(e.chunkId) ?? 0
    if (e.keywordScore == null) e.keywordScore = ks.get(e.chunkId) ?? 0
    e.score = VECTOR_WEIGHT * e.vectorScore + KEYWORD_WEIGHT * e.keywordScore
  }
  entries.sort((a, b) => b.score - a.score)
  return { vector: v, sources: entries.slice(0, k).map((h, i) => toSource(h, i + 1)) }
}

/** Section headings contained in a chunk text (headings are on their own line) */
export function headingsIn(text = '') {
  const lines = text.split('\n')
  return lines.filter((l, i) => isHeadingLine(l, lines.slice(i + 1).find(x => x.trim()) || ''))
    .map(l => squash(l.replace(/^#{1,6}\s+/, '')))
}

/** All documents (metadata only) */
export async function listPolicies({ onlyReady = false } = {}) {
  const { Documents } = cds.entities('policy.agent')
  const q = SELECT.from(Documents)
    .columns('ID', 'title', 'category', 'description', 'fileName', 'status', 'pageCount', 'chunkCount', 'modifiedAt')
    .orderBy('title')
  if (onlyReady) q.where({ status: 'Ready' })
  return q
}

/**
 * Find the document a question refers to ("summarize the travel policy"):
 * keyword overlap with title / category / file name.
 */
export function matchDocument(question, docs) {
  const qk = keywords(question)
  let best = null
  for (const d of docs) {
    const score = keywordOverlap(keywords([d.title, d.category, d.fileName?.replace(/\.[a-z]+$/i, '')].join(' ')), question)
    const reverse = keywordOverlap(qk, [d.title, d.category, d.fileName].join(' '))
    const s = Math.max(score, reverse)
    if (!best || s > best.score) best = { doc: d, score: s }
  }
  return best && best.score >= 0.34 ? best.doc : null
}

/**
 * Extractive summary of one document:
 *  - centroid of all chunk vectors = "what the document is about"
 *  - MMR picks up to 5 representative but diverse chunks
 *  - from each, the sentence closest to the centroid becomes a key point
 */
export async function summarizePolicy({ documentId }) {
  const { Documents, DocumentChunks } = cds.entities('policy.agent')
  const doc = await SELECT.one.from(Documents, documentId)
    .columns('ID', 'title', 'category', 'description', 'fileName', 'status', 'pageCount', 'chunkCount')
  if (!doc) throw Object.assign(new Error(`Document ${documentId} not found`), { status: 404 })
  if (doc.status !== 'Ready') {
    return { documentId, title: doc.title, overview: `"${doc.title}" is not ready yet (status: ${doc.status}).`, keyPoints: [], sections: [] }
  }
  const chunks = await SELECT.from(DocumentChunks)
    .columns('ID', 'chunkIndex', 'pageFrom', 'pageTo', 'heading', 'text')
    .where({ document_ID: documentId }).orderBy('chunkIndex')
  const vecs = await vectorStore.embeddingsOf(documentId)
  const withVec = chunks.filter(c => vecs.has(c.ID)).map(c => ({ ...c, vec: vecs.get(c.ID) }))
  const center = centroid(withVec.map(c => c.vec))

  // Maximal Marginal Relevance: relevant to the centroid, but not redundant
  const selected = []
  const pool = [...withVec]
  const k = Math.min(5, pool.length)
  while (selected.length < k && pool.length) {
    let bestIdx = 0, bestScore = -Infinity
    pool.forEach((c, i) => {
      const rel = dot(c.vec, center)
      const red = selected.length ? Math.max(...selected.map(s => dot(s.vec, c.vec))) : 0
      const score = 0.6 * rel - 0.4 * red
      if (score > bestScore) [bestIdx, bestScore] = [i, score]
    })
    selected.push(pool.splice(bestIdx, 1)[0])
  }

  // candidate sentences of the selected chunks (headings excluded)
  const cands = []
  for (const c of selected) {
    const headings = new Set(headingsIn(c.text))
    for (const line of c.text.split('\n')) {
      if (headings.has(squash(line.replace(/^#{1,6}\s+/, '')))) continue
      for (const s of splitSentences(line)) {
        const t = squash(s)
        if (t.length >= 40 && t.length <= 400 && !cands.some(x => x.text === t)) cands.push({ text: t, chunk: c })
      }
    }
  }
  const limited = cands.slice(0, 64)
  let keyPoints = []
  if (limited.length) {
    const sv = await embedBatch(limited.map(c => c.text))
    limited.forEach((c, i) => (c.score = dot(sv[i], center)))
    for (const c of selected) {
      const best = limited.filter(x => x.chunk === c).sort((a, b) => b.score - a.score)[0]
      if (best) keyPoints.push(best)
    }
    keyPoints.sort((a, b) => a.chunk.chunkIndex - b.chunk.chunkIndex)
  }
  const sections = [...new Set(chunks.flatMap(c => headingsIn(c.text)))]
    .filter(h => h.toLowerCase() !== String(doc.title).toLowerCase())
    .slice(0, 15)
  const size = [doc.pageCount ? `${doc.pageCount} page${doc.pageCount > 1 ? 's' : ''}` : null, `${doc.chunkCount} indexed passages`]
    .filter(Boolean).join(', ')
  const overview = `"${doc.title}"${doc.category ? ` (${doc.category})` : ''} – ${size}.` +
    (doc.description ? ` ${doc.description}` : '') +
    (sections.length ? ` Sections: ${sections.slice(0, 10).join('; ')}.` : '')
  return {
    documentId,
    title: doc.title,
    overview,
    keyPoints: keyPoints.map(k => k.text + (pageLabel(k.chunk) ? ` (${pageLabel(k.chunk)})` : '')),
    sections
  }
}
