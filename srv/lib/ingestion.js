/**
 * Background ingestion pipeline for an uploaded policy document:
 *   1. read the binary file from the database
 *   2. extract text (PDF / DOCX / TXT / MD)
 *   3. split into overlapping chunks (with page + section heading)
 *   4. embed every chunk via the embedding API (batches of 32, 3 in parallel)
 *   5. store chunks + vectors in ONE transaction, set status Ready
 * Progress is written to Documents.statusMessage (separate small transactions),
 * so the UI can show it while polling.
 */
import cds from '@sap/cds'
import { Readable } from 'node:stream'
import { buffer as streamToBuffer } from 'node:stream/consumers'
import { extractText } from './text-extractor.js'
import { chunkDocument } from './chunker.js'
import { embedMany } from './embedding-client.js'
import { vectorStore } from './vector-store.js'

const LOG = cds.log('ingestion')
const MAX_PARALLEL_DOCUMENTS = 2

const queue = []
let running = 0

/** Queue a document for (re-)processing in the background. Safe to call from req.on('succeeded') */
export function scheduleIngestion(documentId) {
  if (queue.includes(documentId)) return
  queue.push(documentId)
  pump()
}

function pump() {
  while (running < MAX_PARALLEL_DOCUMENTS && queue.length) {
    const id = queue.shift()
    running++
    // cds.spawn -> runs detached from the HTTP request, with its own context
    cds.spawn({ user: cds.User.privileged }, () => ingestDocument(id))
      .on('done', () => {
        running--
        pump()
      })
  }
}

/** Text used to create the embedding of a chunk: document title + section give context */
export function embeddingTextOf(title, chunk) {
  return [title, chunk.heading, chunk.text].filter(Boolean).join('\n')
}

async function setStatus(ID, status, statusMessage, extra = {}) {
  const { Documents } = cds.entities('policy.agent')
  await cds.tx({ user: cds.User.privileged }, () =>
    UPDATE(Documents, ID).with({ status, statusMessage: statusMessage?.slice(0, 1000), ...extra }))
}

async function readContent(ID) {
  const { Documents } = cds.entities('policy.agent')
  return cds.tx({ user: cds.User.privileged }, async () => {
    const doc = await SELECT.one.from(Documents, ID).columns('ID', 'title', 'fileName', 'mimeType', 'content')
    if (!doc) return null
    const c = doc.content
    if (c instanceof Readable) doc.content = await streamToBuffer(c)
    else if (typeof c === 'string') doc.content = Buffer.from(c, 'base64')
    else if (c && !Buffer.isBuffer(c)) doc.content = Buffer.from(c)
    return doc
  })
}

export async function ingestDocument(ID) {
  const started = Date.now()
  const { Documents, DocumentChunks } = cds.entities('policy.agent')
  try {
    await setStatus(ID, 'Processing', 'Reading file')
    const doc = await readContent(ID)
    if (!doc) return LOG.warn(`document ${ID} not found - skipped`)
    if (!doc.content?.length) throw new Error('No file uploaded for this document')

    await setStatus(ID, 'Processing', 'Extracting text')
    const { pages, pageCount } = await extractText(doc.content, doc)
    const charCount = pages.reduce((n, p) => n + p.text.trim().length, 0)
    if (charCount < 20) {
      throw new Error('No extractable text found. Scanned (image-only) PDFs are not supported - please upload a text-based PDF, DOCX, TXT or MD file.')
    }

    const chunks = chunkDocument(pages)
    LOG.info(`${doc.fileName}: ${pageCount ?? '-'} pages, ${charCount} chars -> ${chunks.length} chunks`)

    await setStatus(ID, 'Processing', `Creating embeddings (0/${chunks.length})`)
    let lastUpdate = 0
    const vectors = await embedMany(chunks.map(c => embeddingTextOf(doc.title, c)), {
      onProgress: async (done, total) => {
        if (done < total && Date.now() - lastUpdate < 1500) return
        lastUpdate = Date.now()
        await setStatus(ID, 'Processing', `Creating embeddings (${done}/${total})`).catch(() => {})
      }
    })

    await setStatus(ID, 'Processing', 'Storing chunks and vectors')
    await cds.tx({ user: cds.User.privileged }, async () => {
      await vectorStore.deleteByDocument(ID)
      await DELETE.from(DocumentChunks).where({ document_ID: ID })
      const rows = chunks.map(c => ({ ID: cds.utils.uuid(), document_ID: ID, ...c }))
      if (rows.length) await INSERT.into(DocumentChunks).entries(rows)
      await vectorStore.insert(rows.map((r, i) => ({ chunk_ID: r.ID, document_ID: ID, embedding: vectors[i] })))
      await UPDATE(Documents, ID).with({
        status: 'Ready',
        statusMessage: `Indexed ${rows.length} chunks in ${((Date.now() - started) / 1000).toFixed(1)} s`,
        chunkCount: rows.length,
        pageCount,
        charCount,
        processedAt: new Date().toISOString()
      })
    })
    LOG.info(`${doc.fileName}: ready (${chunks.length} chunks, ${Date.now() - started} ms)`)
  } catch (e) {
    LOG.error(`ingestion of document ${ID} failed:`, e.message)
    await setStatus(ID, 'Failed', e.message || String(e)).catch(err => LOG.error(err))
  }
}

/** On start-up: documents left in 'Processing' (app was restarted during ingestion) are queued again */
export async function resumeInterruptedIngestions() {
  const { Documents } = cds.entities('policy.agent')
  const stuck = await cds.tx({ user: cds.User.privileged }, () =>
    SELECT.from(Documents).columns('ID', 'fileName').where({ status: 'Processing' }))
  for (const d of stuck) {
    LOG.info(`resuming interrupted ingestion of ${d.fileName}`)
    scheduleIngestion(d.ID)
  }
}
