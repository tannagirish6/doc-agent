import cds from '@sap/cds'
import { fileTypeOf, mimeTypeOf } from './lib/text-extractor.js'
import { scheduleIngestion } from './lib/ingestion.js'
import { vectorStore } from './lib/vector-store.js'

const MAX_BYTES = 20 * 1024 * 1024 // keep in sync with @assert.range of fileSize

/** ID of the addressed document, for /Documents(ID), /Documents(ID)/content and bound actions */
function keyOf(req) {
  if (req.data?.ID) return req.data.ID
  const p = req.params?.at(-1)
  return typeof p === 'object' ? p?.ID : p
}

export default class PolicyService extends cds.ApplicationService {
  init() {
    const { Documents } = this.entities
    const db = cds.entities('policy.agent')

    // ---- 1st upload step: create the document (metadata only) ----------------------------
    this.before('CREATE', Documents, req => {
      const d = req.data
      if (typeof d.title === 'string') d.title = d.title.trim()
      const mime = mimeTypeOf(d.mimeType, d.fileName)
      if (!mime) {
        return req.error(400, `Unsupported file type "${d.fileName || d.mimeType}". Please upload a PDF, DOCX, TXT or MD file.`, 'fileName')
      }
      d.mimeType = mime
      if (!d.category?.trim()) d.category = 'General'
    })

    // ---- 2nd upload step: PUT /Documents(ID)/content (binary) ------------------------------
    this.before('UPDATE', Documents, async req => {
      if (!('content' in req.data)) return
      const ID = keyOf(req)
      const doc = await SELECT.one.from(db.Documents, ID).columns('ID', 'status', 'fileName')
      if (!doc) return req.reject(404, 'Document not found')
      if (doc.status === 'Processing') return req.reject(409, 'This document is being processed right now. Please wait until it has finished.')
      const length = Number(req.headers?.['content-length'] || 0)
      if (length > MAX_BYTES) return req.reject(413, 'The file is too large (maximum 20 MB).')
      const contentType = req.headers?.['content-type']
      if (contentType && !contentType.startsWith('application/octet-stream') && !fileTypeOf(contentType, doc.fileName)) {
        return req.reject(415, `Unsupported content type "${contentType}". Please upload a PDF, DOCX, TXT or MD file.`)
      }
    })

    this.after('UPDATE', Documents, async (_, req) => {
      if (!('content' in req.data)) return
      const ID = keyOf(req)
      const length = Number(req.headers?.['content-length'] || 0)
      await UPDATE(db.Documents, ID).with({
        status: 'Processing',
        statusMessage: 'Queued for processing',
        ...(length ? { fileSize: length } : {})
      })
      // start text extraction + embedding only after the upload has been committed
      req.on('succeeded', () => scheduleIngestion(ID))
    })

    // ---- bound action: re-run extraction + embedding ----------------------------------------
    this.on('reprocess', Documents, async req => {
      const ID = keyOf(req)
      const doc = await SELECT.one.from(db.Documents, ID).columns('ID', 'status')
      if (!doc) return req.reject(404, 'Document not found')
      if (doc.status === 'Processing') return req.reject(409, 'This document is already being processed.')
      const withFile = await SELECT.one.from(db.Documents).columns('ID').where({ ID }).and('content is not null')
      if (!withFile) return req.reject(400, 'No file has been uploaded for this document yet.')
      await UPDATE(db.Documents, ID).with({ status: 'Processing', statusMessage: 'Queued for re-processing' })
      req.on('succeeded', () => scheduleIngestion(ID))
      return SELECT.one.from(Documents, ID).columns(c => {
        c.ID, c.title, c.status, c.statusMessage, c.chunkCount
      })
    })

    // ---- delete: chunks are deleted via composition, embeddings explicitly -------------------
    this.before('DELETE', Documents, async req => {
      const ID = keyOf(req)
      const doc = await SELECT.one.from(db.Documents, ID).columns('ID', 'status')
      if (doc?.status === 'Processing') return req.reject(409, 'This document is being processed right now. Please try again in a moment.')
      await vectorStore.deleteByDocument(ID)
    })

    return super.init()
  }
}
