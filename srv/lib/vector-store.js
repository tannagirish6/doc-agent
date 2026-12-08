/**
 * Vector store for chunk embeddings (table policy_agent_ChunkEmbeddings, see db/schema.cds).
 *
 * Modes (detected automatically at start-up):
 *   pgvector : PostgreSQL with the "vector" extension -> column vector(384), HNSW cosine index,
 *              similarity search in SQL:  ORDER BY embedding <=> $1::vector
 *   json     : PostgreSQL WITHOUT pgvector, or SQLite (local development)
 *              -> column TEXT (JSON array), cosine similarity computed in Node.js
 * If pgvector gets enabled later, the TEXT column is converted to vector(384) on the next start.
 */
import cds from '@sap/cds'
import { DIMENSIONS } from './embedding-client.js'
import { dot, toVector } from './text-utils.js'

const LOG = cds.log('vector-store')
export const TABLE = 'policy_agent_ChunkEmbeddings'
const T_CHUNKS = 'policy_agent_DocumentChunks'
const T_DOCS = 'policy_agent_Documents'

/** PostgreSQL statements (exported for tests) */
export const PG = {
  extensionVersion: `SELECT extversion FROM pg_extension WHERE extname = 'vector'`,
  createExtension: 'CREATE EXTENSION IF NOT EXISTS vector',
  columnType: `SELECT udt_name AS "type" FROM information_schema.columns
    WHERE table_schema = current_schema() AND table_name = lower('${TABLE}') AND column_name = 'embedding'`,
  createTable: type => `CREATE TABLE IF NOT EXISTS ${TABLE} (
    chunk_ID VARCHAR(36) NOT NULL PRIMARY KEY,
    document_ID VARCHAR(36) NOT NULL,
    embedding ${type} NOT NULL)`,
  migrateToVector: `ALTER TABLE ${TABLE} ALTER COLUMN embedding TYPE vector(${DIMENSIONS}) USING embedding::vector(${DIMENSIONS})`,
  documentIndex: `CREATE INDEX IF NOT EXISTS ${TABLE}_doc_idx ON ${TABLE} (document_ID)`,
  hnswIndex: `CREATE INDEX IF NOT EXISTS ${TABLE}_hnsw_idx ON ${TABLE} USING hnsw (embedding vector_cosine_ops)`,
  /** n rows -> INSERT with $1..$3n */
  insert: n => `INSERT INTO ${TABLE} (chunk_ID, document_ID, embedding) VALUES ` +
    Array.from({ length: n }, (_, j) => `($${3 * j + 1},$${3 * j + 2},$${3 * j + 3})`).join(','),
  deleteByDocument: `DELETE FROM ${TABLE} WHERE document_ID = $1`,
  count: `SELECT COUNT(*) AS "n" FROM ${TABLE}`,
  /** $1 = query vector '[...]', $2 = limit, $3 = document IDs (optional) */
  search: filtered => `SELECT e.chunk_ID AS "chunkId", e.document_ID AS "documentId", c.chunkIndex AS "chunkIndex",
      c.pageFrom AS "pageFrom", c.pageTo AS "pageTo", c.heading AS "heading", c.text AS "text",
      d.title AS "title", d.fileName AS "fileName", d.category AS "category",
      1 - (e.embedding <=> $1::vector) AS "score"
    FROM ${TABLE} e
    JOIN ${T_CHUNKS} c ON c.ID = e.chunk_ID
    JOIN ${T_DOCS} d ON d.ID = e.document_ID
    WHERE d.status = 'Ready' ${filtered ? 'AND e.document_ID = ANY($3)' : ''}
    ORDER BY e.embedding <=> $1::vector
    LIMIT $2`,
  /** $1 = query vector, $2 = chunk IDs */
  scoreChunks: `SELECT chunk_ID AS "chunkId", 1 - (embedding <=> $1::vector) AS "score" FROM ${TABLE} WHERE chunk_ID = ANY($2)`,
  embeddingsOf: vectorType => `SELECT chunk_ID AS "chunkId", ${vectorType ? 'embedding::text' : 'embedding'} AS "embedding"
    FROM ${TABLE} WHERE document_ID = $1`
}

class VectorStore {
  /** @type {'pgvector'|'json'|null} */ mode = null
  dialect = null // 'postgres' | 'sqlite'
  index = 'none'
  pgvectorVersion = null
  #ready = null

  /** Initialise once (idempotent, concurrency-safe) */
  ready() {
    return (this.#ready ??= this.#init().catch(e => {
      this.#ready = null
      throw e
    }))
  }

  async #init() {
    const db = await cds.connect.to('db')
    this.dialect = db.options?.dialect || db.options?.kind || cds.env.requires.db?.kind
    if (this.dialect === 'postgres') await this.#initPostgres()
    else await this.#initSqlite()
    LOG.info(`vector store ready: database=${this.dialect}, mode=${this.mode}, index=${this.index}` +
      (this.pgvectorVersion ? `, pgvector=${this.pgvectorVersion}` : ''))
    if (this.dialect === 'postgres' && this.mode === 'json') {
      LOG.warn('pgvector extension is NOT enabled on this PostgreSQL instance -> similarity is computed in Node.js. ' +
        'Enable the "vector" extension (see HOW-TO-RUN.txt) and restart the app to use pgvector.')
    }
  }

  /** run one statement in its own transaction (a failed statement must not abort others) */
  async #run(sql, params) {
    return cds.tx(tx => tx.run(sql, params))
  }

  async #initPostgres() {
    let ext = (await this.#run(PG.extensionVersion))[0]
    if (!ext) {
      try {
        await this.#run(PG.createExtension)
        ext = (await this.#run(PG.extensionVersion))[0]
      } catch (e) {
        LOG.debug('CREATE EXTENSION vector failed:', e.message)
      }
    }
    this.pgvectorVersion = ext?.extversion ?? null
    this.mode = ext ? 'pgvector' : 'json'

    const col = (await this.#run(PG.columnType))[0]
    if (!col) {
      const type = this.mode === 'pgvector' ? `vector(${DIMENSIONS})` : 'TEXT'
      await this.#run(PG.createTable(type))
      LOG.info(`created table ${TABLE} with embedding ${type}`)
    } else if (col.type !== 'vector' && this.mode === 'pgvector') {
      LOG.info(`migrating ${TABLE}.embedding from ${col.type} to vector(${DIMENSIONS}) ...`)
      await this.#run(PG.migrateToVector)
    } else if (col.type === 'vector' && this.mode !== 'pgvector') {
      this.mode = 'pgvector' // column exists -> extension must exist
    }

    await this.#run(PG.documentIndex)
    if (this.mode === 'pgvector') {
      try {
        await this.#run(PG.hnswIndex)
        this.index = 'hnsw (vector_cosine_ops)'
      } catch (e) {
        LOG.warn('could not create HNSW index (pgvector < 0.5?) - using exact search:', e.message)
        this.index = 'none (exact search)'
      }
    }
  }

  async #initSqlite() {
    this.mode = 'json'
    await this.#run(`CREATE TABLE IF NOT EXISTS ${TABLE} (
      chunk_ID VARCHAR(36) NOT NULL PRIMARY KEY,
      document_ID VARCHAR(36) NOT NULL,
      embedding TEXT NOT NULL)`)
    await this.#run(`CREATE INDEX IF NOT EXISTS ${TABLE}_doc_idx ON ${TABLE} (document_ID)`)
  }

  #pg() {
    return this.dialect === 'postgres'
  }

  /** "?, ?, ?" (SQLite) or "$1, $2, $3" (PostgreSQL) */
  #params(n, offset = 0) {
    return Array.from({ length: n }, (_, i) => (this.#pg() ? `$${offset + i + 1}` : '?')).join(',')
  }

  /**
   * Insert embeddings - call inside a transaction (cds.tx) together with the chunk rows.
   * @param {{chunk_ID:string, document_ID:string, embedding:number[]}[]} rows
   */
  async insert(rows) {
    await this.ready()
    const BATCH = 100
    for (let i = 0; i < rows.length; i += BATCH) {
      const slice = rows.slice(i, i + BATCH)
      // '[0.1,0.2,...]' (JSON) is also the text input format of pgvector
      const params = slice.flatMap(r => [r.chunk_ID, r.document_ID, JSON.stringify(r.embedding)])
      const sql = this.#pg()
        ? PG.insert(slice.length)
        : `INSERT INTO ${TABLE} (chunk_ID, document_ID, embedding) VALUES ${slice.map(() => '(?,?,?)').join(',')}`
      await cds.run(sql, params)
    }
  }

  /** Delete all embeddings of a document - call inside a transaction */
  async deleteByDocument(documentId) {
    await this.ready()
    await cds.run(this.#pg() ? PG.deleteByDocument : `DELETE FROM ${TABLE} WHERE document_ID = ?`, [documentId])
  }

  async count() {
    await this.ready()
    const [row] = await cds.run(PG.count)
    return Number(row?.n ?? 0)
  }

  /**
   * Similarity search over chunks of documents with status 'Ready'.
   * @param {number[]} vector query embedding (normalised)
   * @param {{topK?:number, documentIds?:string[], minScore?:number}} [o]
   * @returns {Promise<{chunkId,documentId,chunkIndex,pageFrom,pageTo,heading,text,title,fileName,category,score}[]>}
   */
  async search(vector, { topK = 5, documentIds, minScore = -1 } = {}) {
    await this.ready()
    topK = Math.max(1, Math.min(50, Number(topK) || 5))
    const hits = this.mode === 'pgvector'
      ? await this.#searchPgvector(vector, topK, documentIds)
      : await this.#searchInApp(vector, topK, documentIds)
    return hits.filter(h => h.score >= minScore)
  }

  async #searchPgvector(vector, topK, documentIds) {
    const filtered = !!documentIds?.length
    const params = [JSON.stringify(vector), topK, ...(filtered ? [documentIds] : [])]
    const rows = await cds.run(PG.search(filtered), params)
    return rows.map(r => ({ ...r, score: Number(r.score) }))
  }

  async #searchInApp(vector, topK, documentIds) {
    const inList = documentIds?.length ? `AND e.document_ID IN (${this.#params(documentIds.length)})` : ''
    const rows = await cds.run(
      `SELECT e.chunk_ID AS "chunkId", e.embedding AS "embedding"
         FROM ${TABLE} e JOIN ${T_DOCS} d ON d.ID = e.document_ID
        WHERE d.status = 'Ready' ${inList}`, documentIds?.length ? documentIds : [])
    const scored = rows
      .map(r => ({ chunkId: r.chunkId, score: dot(vector, toVector(r.embedding)) }))
      .sort((a, b) => b.score - a.score)
      .slice(0, topK)
    if (!scored.length) return []
    const { DocumentChunks, Documents } = cds.entities('policy.agent')
    const chunks = await SELECT.from(DocumentChunks)
      .columns('ID', 'document_ID', 'chunkIndex', 'pageFrom', 'pageTo', 'heading', 'text')
      .where({ ID: { in: scored.map(s => s.chunkId) } })
    const docs = await SELECT.from(Documents)
      .columns('ID', 'title', 'fileName', 'category')
      .where({ ID: { in: [...new Set(chunks.map(c => c.document_ID))] } })
    const byId = new Map(chunks.map(c => [c.ID, c]))
    const docById = new Map(docs.map(d => [d.ID, d]))
    return scored.filter(s => byId.has(s.chunkId)).map(s => {
      const c = byId.get(s.chunkId), d = docById.get(c.document_ID) || {}
      return {
        chunkId: c.ID, documentId: c.document_ID, chunkIndex: c.chunkIndex, pageFrom: c.pageFrom, pageTo: c.pageTo,
        heading: c.heading, text: c.text, title: d.title, fileName: d.fileName, category: d.category, score: s.score
      }
    })
  }

  /** Cosine similarity of the query vector to specific chunks -> Map(chunkId -> score) */
  async scoreChunks(vector, chunkIds) {
    await this.ready()
    if (!chunkIds.length) return new Map()
    if (this.mode === 'pgvector') {
      const rows = await cds.run(PG.scoreChunks, [JSON.stringify(vector), chunkIds])
      return new Map(rows.map(r => [r.chunkId, Number(r.score)]))
    }
    const rows = await cds.run(
      `SELECT chunk_ID AS "chunkId", embedding AS "embedding" FROM ${TABLE} WHERE chunk_ID IN (${this.#params(chunkIds.length)})`,
      chunkIds)
    return new Map(rows.map(r => [r.chunkId, dot(vector, toVector(r.embedding))]))
  }

  /** All chunk embeddings of one document (for summaries) -> Map(chunkId -> number[]) */
  async embeddingsOf(documentId) {
    await this.ready()
    const sql = this.#pg()
      ? PG.embeddingsOf(this.mode === 'pgvector')
      : `SELECT chunk_ID AS "chunkId", embedding AS "embedding" FROM ${TABLE} WHERE document_ID = ?`
    const rows = await cds.run(sql, [documentId])
    return new Map(rows.map(r => [r.chunkId, toVector(r.embedding)]))
  }

  describe() {
    return { dialect: this.dialect, mode: this.mode, index: this.index, pgvectorVersion: this.pgvectorVersion }
  }
}

export const vectorStore = new VectorStore()
