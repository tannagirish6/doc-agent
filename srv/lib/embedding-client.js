/**
 * Client for the external embedding API (Vercel):
 *   POST <url>   Basic Auth   {"text": "..."}      -> {"dimensions":384, "embedding":[...]}
 *   POST <url>   Basic Auth   {"texts": [...<=64]} -> {"dimensions":384, "count":n, "embeddings":[[...], ...]}
 *
 * Credentials are resolved in this order:
 *   1. cds.env.requires['embedding-api'].credentials  (Cloud Foundry: user-provided service
 *      "policy-embedding-api" is bound automatically, see package.json -> cds.requires)
 *   2. environment variables EMBEDDING_API_URL / EMBEDDING_API_USER / EMBEDDING_API_PASSWORD
 *      (locally put them into the git-ignored file ".env" - CAP loads it in development)
 * The vectors returned are L2-normalised (|v| = 1), so cosine similarity = dot product.
 */
import cds from '@sap/cds'

const LOG = cds.log('embedding')

export const DIMENSIONS = 384
const MAX_BATCH = 64 // hard limit of the API
const MAX_CHARS = 4000 // longer input is truncated by the model anyway (~256 tokens)
const TIMEOUT_MS = 60_000
const RETRIES = 4

export class EmbeddingError extends Error {
  constructor(message, status) {
    super(message)
    this.status = status
  }
}

function config() {
  const creds = { ...(cds.env.requires?.['embedding-api']?.credentials || {}) }
  return {
    url: creds.url || process.env.EMBEDDING_API_URL,
    username: creds.username || creds.user || process.env.EMBEDDING_API_USER,
    password: creds.password || process.env.EMBEDDING_API_PASSWORD
  }
}

export function isConfigured() {
  const c = config()
  return !!(c.url && c.username && c.password)
}

const sleep = ms => new Promise(r => setTimeout(r, ms))

function clean(text) {
  const t = String(text ?? '').replace(/\s+/g, ' ').trim()
  return (t || '.').slice(0, MAX_CHARS)
}

const retryable = status => status >= 500 || status === 408 || status === 429

/**
 * POST with retries (network errors, timeouts, 5xx, 429 and malformed 200 responses are retried)
 * @param {object} body
 * @param {(payload:any)=>boolean} isValid validates a 2xx payload
 */
async function post(body, isValid) {
  const { url, username, password } = config()
  if (!url || !username || !password) {
    throw new EmbeddingError(
      'Embedding API is not configured. Locally create the file .env (see .env.example); ' +
        'on Cloud Foundry bind the user-provided service "policy-embedding-api".', 500)
  }
  const auth = 'Basic ' + Buffer.from(`${username}:${password}`).toString('base64')
  let lastError
  for (let attempt = 1; attempt <= RETRIES; attempt++) {
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json', Authorization: auth },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(TIMEOUT_MS)
      })
      const payload = await res.json().catch(() => null)
      if (res.ok && payload && isValid(payload)) return payload
      if (res.ok) {
        lastError = new EmbeddingError('Embedding API returned an invalid response', 502)
      } else {
        const msg = `Embedding API responded ${res.status}: ${payload?.error || res.statusText}`
        // 4xx (except 408/429) will not get better by retrying
        if (!retryable(res.status)) throw new EmbeddingError(msg, res.status)
        lastError = new EmbeddingError(msg, res.status)
      }
    } catch (e) {
      if (e instanceof EmbeddingError && !retryable(e.status)) throw e
      lastError = e
    }
    if (attempt < RETRIES) {
      const wait = 500 * 2 ** (attempt - 1)
      LOG.warn(`embedding call failed (attempt ${attempt}/${RETRIES}): ${lastError?.message} - retrying in ${wait} ms`)
      await sleep(wait)
    }
  }
  throw new EmbeddingError(`Embedding API failed after ${RETRIES} attempts: ${lastError?.message}`,
    lastError instanceof EmbeddingError ? lastError.status : 503)
}

const isVector = v => Array.isArray(v) && v.length === DIMENSIONS && v.every(Number.isFinite)

/** Embed one text -> number[384] */
export async function embed(text) {
  const res = await post({ text: clean(text) }, p => isVector(p.embedding))
  return res.embedding
}

/** Embed up to 64 texts in ONE call -> number[384][] (same order) */
export async function embedBatch(texts) {
  if (!texts.length) return []
  if (texts.length === 1) return [await embed(texts[0])]
  if (texts.length > MAX_BATCH) throw new EmbeddingError(`At most ${MAX_BATCH} texts per call`, 400)
  try {
    const res = await post({ texts: texts.map(clean) },
      p => Array.isArray(p.embeddings) && p.embeddings.length === texts.length && p.embeddings.every(isVector))
    return res.embeddings
  } catch (e) {
    // payload too large / persistently malformed answer -> split the batch in halves
    if (texts.length > 1 && (e.status === 413 || e.status === 502)) {
      LOG.warn(`batch of ${texts.length} failed (${e.message}) - retrying in two halves`)
      const mid = Math.ceil(texts.length / 2)
      return [...(await embedBatch(texts.slice(0, mid))), ...(await embedBatch(texts.slice(mid)))]
    }
    throw e
  }
}

/**
 * Embed any number of texts: split into batches, run a few batches in parallel.
 * @param {string[]} texts
 * @param {{batchSize?:number, concurrency?:number, onProgress?:(done:number,total:number)=>any}} [o]
 */
export async function embedMany(texts, { batchSize = 32, concurrency = 3, onProgress } = {}) {
  const size = Math.min(batchSize, MAX_BATCH)
  const batches = []
  for (let i = 0; i < texts.length; i += size) batches.push({ from: i, texts: texts.slice(i, i + size) })
  const out = new Array(texts.length)
  let next = 0, done = 0
  const worker = async () => {
    while (next < batches.length) {
      const b = batches[next++]
      const vectors = await embedBatch(b.texts)
      vectors.forEach((v, j) => (out[b.from + j] = v))
      done += b.texts.length
      if (onProgress) await onProgress(done, texts.length)
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, batches.length) }, worker))
  return out
}

let health = { at: 0 }
/** Lightweight health check (cached for 60 s) */
export async function ping() {
  if (Date.now() - health.at < 60_000) return health
  const started = Date.now()
  try {
    await embed('health check')
    health = { at: Date.now(), reachable: true, latencyMs: Date.now() - started }
  } catch (e) {
    health = { at: Date.now(), reachable: false, latencyMs: null, error: e.message }
  }
  return health
}
