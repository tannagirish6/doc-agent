/**
 * Keyword index (BM25) over all chunks of documents with status 'Ready'.
 *
 * Used together with the vector search ("hybrid retrieval"): small embedding models
 * sometimes miss exact terms ("medical certificate", "per diem", product names),
 * keyword search never does. The index lives in memory and is rebuilt automatically
 * whenever the Documents table changes (cheap signature check per query).
 */
import cds from '@sap/cds'
import { keywords, termMatch } from './text-utils.js'

const K1 = 1.2
const B = 0.75

class LexicalIndex {
  #cache = null
  #building = null

  async #signature() {
    const { Documents } = cds.entities('policy.agent')
    const row = await SELECT.one.from(Documents).columns('count(1) as n', 'max(modifiedAt) as m')
    return `${row?.n}|${row?.m}`
  }

  async #index() {
    const signature = await this.#signature()
    if (this.#cache?.signature === signature) return this.#cache
    if (this.#building?.signature === signature) return this.#building.promise
    const promise = this.#build(signature)
    this.#building = { signature, promise }
    try {
      this.#cache = await promise
      return this.#cache
    } finally {
      this.#building = null
    }
  }

  async #build(signature) {
    const { Documents, DocumentChunks } = cds.entities('policy.agent')
    const docs = await SELECT.from(Documents).columns('ID', 'title', 'fileName', 'category').where({ status: 'Ready' })
    const docById = new Map(docs.map(d => [d.ID, d]))
    const chunks = docs.length
      ? await SELECT.from(DocumentChunks)
        .columns('ID', 'document_ID', 'chunkIndex', 'pageFrom', 'pageTo', 'heading', 'text')
        .where({ document_ID: { in: [...docById.keys()] } })
      : []
    const entries = new Map()
    const df = new Map()
    let total = 0
    for (const c of chunks) {
      const d = docById.get(c.document_ID)
      const tokens = keywords(`${d.title}\n${c.heading || ''}\n${c.text}`)
      const tf = new Map()
      for (const t of tokens) tf.set(t, (tf.get(t) || 0) + 1)
      for (const t of tf.keys()) df.set(t, (df.get(t) || 0) + 1)
      entries.set(c.ID, { chunk: c, doc: d, tf, len: tokens.length })
      total += tokens.length
    }
    return { signature, entries, df, vocab: [...df.keys()], N: entries.size, avgLen: total / (entries.size || 1) }
  }

  #idf(idx, term) {
    const n = idx.df.get(term) || 0
    return Math.log(1 + (idx.N - n + 0.5) / (n + 0.5))
  }

  /** query term -> [{term, weight}] variants that exist in the corpus vocabulary */
  #variants(idx, q) {
    const out = []
    for (const v of idx.vocab) {
      const m = termMatch(q, v)
      if (m) out.push({ term: v, weight: m })
    }
    return out
  }

  #prepare(idx, query) {
    return [...new Set(keywords(query))].map(q => {
      const variants = this.#variants(idx, q)
      // a term that does not occur at all still counts (with maximum idf) for the coverage
      const idf = variants.length ? Math.max(...variants.map(v => this.#idf(idx, v.term))) : Math.log(1 + (idx.N + 0.5) / 0.5)
      return { q, variants, idf }
    })
  }

  #score(idx, terms, entry) {
    let bm25 = 0, covered = 0, totalIdf = 0
    for (const t of terms) {
      totalIdf += t.idf
      let bestTerm = 0, bestMatch = 0
      for (const v of t.variants) {
        const tf = entry.tf.get(v.term)
        if (!tf) continue
        const s = this.#idf(idx, v.term) * (tf * (K1 + 1)) / (tf + K1 * (1 - B + B * entry.len / idx.avgLen)) * v.weight
        if (s > bestTerm) bestTerm = s
        if (v.weight > bestMatch) bestMatch = v.weight
      }
      bm25 += bestTerm
      covered += t.idf * bestMatch
    }
    return { bm25, coverage: totalIdf ? covered / totalIdf : 0 }
  }

  /**
   * @returns {Promise<{chunkId, documentId, chunkIndex, pageFrom, pageTo, heading, text, title, fileName, category, bm25, coverage}[]>}
   */
  async search(query, { topK = 8, documentIds } = {}) {
    const idx = await this.#index()
    if (!idx.N) return []
    const terms = this.#prepare(idx, query)
    if (!terms.length) return []
    const allowed = documentIds?.length ? new Set(documentIds) : null
    const hits = []
    for (const [chunkId, entry] of idx.entries) {
      if (allowed && !allowed.has(entry.chunk.document_ID)) continue
      const { bm25, coverage } = this.#score(idx, terms, entry)
      if (bm25 > 0) hits.push({ chunkId, entry, bm25, coverage })
    }
    hits.sort((a, b) => b.bm25 - a.bm25)
    return hits.slice(0, topK).map(h => toHit(h.entry, h.bm25, h.coverage))
  }

  /** keyword coverage (0..1) of the query for the given chunks -> Map(chunkId -> coverage) */
  async coverage(query, chunkIds) {
    const idx = await this.#index()
    const terms = this.#prepare(idx, query)
    const out = new Map()
    for (const id of chunkIds) {
      const entry = idx.entries.get(id)
      out.set(id, entry && terms.length ? this.#score(idx, terms, entry).coverage : 0)
    }
    return out
  }
}

function toHit(entry, bm25, coverage) {
  const { chunk: c, doc: d } = entry
  return {
    chunkId: c.ID, documentId: c.document_ID, chunkIndex: c.chunkIndex, pageFrom: c.pageFrom, pageTo: c.pageTo,
    heading: c.heading, text: c.text, title: d.title, fileName: d.fileName, category: d.category, bm25, coverage
  }
}

export const lexicalIndex = new LexicalIndex()
