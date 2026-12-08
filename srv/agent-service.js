import cds from '@sap/cds'
import { PolicyAgent } from './agent/policy-agent.js'
import { listPolicies, searchPolicies, summarizePolicy } from './agent/tools.js'
import { vectorStore } from './lib/vector-store.js'
import { DIMENSIONS, isConfigured, ping } from './lib/embedding-client.js'
import { resumeInterruptedIngestions } from './lib/ingestion.js'
import { truncate } from './lib/text-utils.js'

const LOG = cds.log('agent')

/**
 * On Cloud Foundry: the command that enables the pgvector extension on the bound
 * "PostgreSQL, hyperscaler option" instance (Extension API), built from VCAP_SERVICES / VCAP_APPLICATION.
 */
export function pgvectorSetupCommand() {
  try {
    const services = Object.values(JSON.parse(process.env.VCAP_SERVICES || '{}')).flat()
    const pg = services.find(s => s.label === 'postgresql-db') || services.find(s => (s.tags || []).some(t => /postgres/i.test(t)))
    if (!pg?.instance_guid) return null
    const api = JSON.parse(process.env.VCAP_APPLICATION || '{}').cf_api || ''
    const region = /api\.cf\.([a-z]+\d+)/.exec(api)?.[1] || '<region>'
    const body = pg.credentials?.dbname ? ` -H "Content-Type: application/json" -d '{"database":"${pg.credentials.dbname}"}'` : ''
    return `curl -X PUT "https://api-backing-services.${region}.data.services.cloud.sap/v1/postgresql-db/instances/${pg.instance_guid}/extensions/vector" -H "Authorization: $(cf oauth-token)"${body}`
  } catch {
    return null
  }
}

/** Errors from the embedding API / tools carry an HTTP status -> clean OData errors */
function rethrow(req, e) {
  if (e?.status && e.status < 600) return req.reject(e.status >= 500 ? 503 : e.status, e.message)
  throw e
}

export default class AgentService extends cds.ApplicationService {
  init() {
    const agent = new PolicyAgent()
    const db = cds.entities('policy.agent')

    // Create / migrate the vector table and resume interrupted uploads once the server is up
    cds.once('served', async () => {
      try {
        await vectorStore.ready()
        await resumeInterruptedIngestions()
      } catch (e) {
        LOG.error('vector store initialisation failed:', e)
      }
    })

    // ---------------------------------------------------------------- ask (agent)
    this.on('ask', async req => {
      const question = req.data.question?.trim()
      if (!question) return req.reject(400, 'Please enter a question.')

      // continue an own session or start a new one
      let sessionId = req.data.sessionId
      const own = sessionId && (await SELECT.one.from(db.ChatSessions).columns('ID').where({ ID: sessionId, createdBy: req.user.id }))
      if (!own) {
        sessionId = cds.utils.uuid()
        await INSERT.into(db.ChatSessions).entries({ ID: sessionId, title: truncate(question, 80) })
      }
      const history = (await SELECT.from(db.ChatMessages).columns('role', 'text', 'seq')
        .where({ session_ID: sessionId }).orderBy('seq desc').limit(6)).reverse()

      let result
      try {
        result = await agent.run({ question, history })
      } catch (e) {
        LOG.error('agent failed:', e)
        return rethrow(req, e)
      }

      const seq = history.at(-1)?.seq ?? 0
      const messageId = cds.utils.uuid()
      await INSERT.into(db.ChatMessages).entries([
        { ID: cds.utils.uuid(), session_ID: sessionId, seq: seq + 1, role: 'user', text: question },
        {
          ID: messageId, session_ID: sessionId, seq: seq + 2, role: 'agent', text: result.answer,
          confidence: result.confidence, intent: result.intent,
          sources: JSON.stringify(result.sources), steps: JSON.stringify(result.steps)
        }
      ])
      await UPDATE(db.ChatSessions, sessionId).with({ modifiedAt: new Date().toISOString() })

      return {
        sessionId,
        messageId,
        question,
        answer: result.answer,
        confidence: result.confidence,
        intent: result.intent,
        sources: result.sources,
        steps: result.steps
      }
    })

    // ---------------------------------------------------------------- tools
    this.on('searchPolicies', async req => {
      const { query, topK } = req.data
      if (!query?.trim()) return req.reject(400, 'Parameter "query" must not be empty.')
      try {
        const { sources } = await searchPolicies({ query, topK: topK ?? 5 })
        return sources
      } catch (e) {
        return rethrow(req, e)
      }
    })

    this.on('listPolicies', async () => {
      const docs = await listPolicies()
      return docs.map(d => ({
        ID: d.ID, title: d.title, category: d.category, description: d.description, fileName: d.fileName,
        status: d.status, pageCount: d.pageCount, chunkCount: d.chunkCount, modifiedAt: d.modifiedAt
      }))
    })

    this.on('summarizePolicy', async req => {
      try {
        return await summarizePolicy({ documentId: req.data.documentId })
      } catch (e) {
        return rethrow(req, e)
      }
    })

    // ---------------------------------------------------------------- status / me
    this.on('status', async req => {
      await vectorStore.ready()
      const { dialect, mode, index, pgvectorVersion } = vectorStore.describe()
      const counts = await SELECT.from(db.Documents).columns('status', 'count(1) as n').groupBy('status')
      const n = s => Number(counts.find(c => c.status === s)?.n ?? 0)
      const configured = isConfigured()
      const health = configured ? await ping() : { reachable: false }

      let hint
      if (!configured) hint = 'Embedding API is not configured: create the file .env locally (see .env.example) or bind the user-provided service "policy-embedding-api" on Cloud Foundry.'
      else if (!health.reachable) hint = `Embedding API is not reachable: ${health.error || 'unknown error'}`
      else if (dialect === 'sqlite') hint = 'Local development (SQLite): cosine similarity is computed in Node.js. Deploy to Cloud Foundry to use PostgreSQL + pgvector.'
      else if (mode === 'json') hint = 'PostgreSQL without the pgvector extension: cosine similarity is computed in Node.js. Enable the "vector" extension on the PostgreSQL instance (HOW-TO-RUN.txt, step 6) and restart the app: the table is migrated to vector(384) automatically.'
      else hint = `PostgreSQL + pgvector ${pgvectorVersion}: similarity search runs in the database (${index}).`

      return {
        database: dialect === 'postgres' ? 'PostgreSQL' : dialect === 'sqlite' ? 'SQLite (local development)' : dialect,
        vectorEngine: mode === 'pgvector' ? 'pgvector (in database)' : 'in-app cosine (Node.js)',
        vectorIndex: index,
        pgvectorVersion,
        embeddingDimensions: DIMENSIONS,
        embeddingApiConfigured: configured,
        embeddingApiReachable: !!health.reachable,
        embeddingApiLatencyMs: health.latencyMs ?? null,
        documents: counts.reduce((s, c) => s + Number(c.n), 0),
        readyDocuments: n('Ready'),
        processingDocuments: n('Processing'),
        failedDocuments: n('Failed'),
        chunks: await vectorStore.count(),
        hint,
        pgvectorSetupCommand: dialect === 'postgres' && mode === 'json' && req.user.is('PolicyAdmin') ? pgvectorSetupCommand() : null
      }
    })

    this.on('me', req => ({
      id: req.user.id,
      isAdmin: req.user.is('PolicyAdmin'),
      isReader: req.user.is('PolicyReader') || req.user.is('PolicyAdmin')
    }))

    return super.init()
  }
}
