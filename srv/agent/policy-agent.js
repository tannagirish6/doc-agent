/**
 * PolicyAgent - a tool-using agent that runs entirely inside CAP (no LLM).
 *
 *   plan  : detect the intent of the question (rule-based planner)
 *   act   : call tools - rewrite_follow_up, embed_query, hybrid_search (pgvector + BM25),
 *           rerank_and_compose, list_policies, summarize_policy
 *   answer: extractive answer quoted from the documents + cited sources + step trace
 *
 * Every tool call is recorded as a step (tool, input, output, duration) and returned to the
 * caller, so the UI can show what the agent did ("agent trace").
 */
import { embed, embedBatch } from '../lib/embedding-client.js'
import { dot, isStopword, keywords, squash, truncate } from '../lib/text-utils.js'
import { composeAnswer, MIN_RELEVANCE } from './answer-composer.js'
import { listPolicies, matchDocument, pageLabel, searchPolicies, summarizePolicy } from './tools.js'

const TOP_K = 6
const CONNECTOR = /^(and|what about|how about|what if|also|same for|in case of|or)\b[\s,]*/i
/** word similarity above which a new word replaces a word of the previous question */
const SUBSTITUTE = 0.4

const INTENTS = [
  ['greeting', /^(hi|hello|hey|hallo|hiya|good\s+(morning|afternoon|evening)|greetings|namaste)\b[\s!.,?]*(there|agent|bot)?[\s!.,?]*$/i],
  ['thanks', /^(thanks|thank you|thx|ty|cheers|great|perfect|ok(ay)?|cool)\b[\s!.,]*(a lot|so much|very much)?[\s!.,]*$/i],
  ['help', /^(help|\?|what can you do|how (do|can) (i|you) (use|work with) (you|this)|who are you|what are you)\b/i],
  ['list', /^((please\s+)?(list|show|display|give me)( me)?( all)?( the| available| uploaded)?\s+(policies|policy documents|documents|docs|files))\b|^(what|which)\s+(policies|policy documents|documents|docs|files)\s+(do you have|are (there|available|uploaded|indexed)|exist|can you)|^how many\s+(policies|policy documents|documents|docs|files)/i],
  ['summarize', /\b(summari[sz]e|summary|overview|key points|main points|tl;?dr|gist)\b/i]
]

export function detectIntent(question) {
  const q = question.trim()
  for (const [intent, re] of INTENTS) if (re.test(q)) return intent
  return 'question'
}

/** Short follow-ups ("and for contractors?", "does that apply to interns?") need the previous question */
function isFollowUp(q) {
  if (q.split(/\s+/).length > 8) return false
  if (CONNECTOR.test(q)) return true
  // pronoun + little own content: "does that apply to interns?", "who approves it?"
  return /\b(it|that|this|they|them|those|these)\b/i.test(q) && keywords(q).length <= 2
}

const contentWords = s => [...new Set((s.match(/[A-Za-z0-9][A-Za-z0-9'’-]*/g) || []).filter(w => !isStopword(w)))]
const escapeRe = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/**
 * Turn a follow-up into a complete question (no LLM - word embeddings decide):
 *   "What is the hotel limit for international trips?" + "And for domestic trips?"
 *     -> "domestic" is similar to "international" -> "What is the hotel limit for domestic trips?"
 *   "How many sick days do I get?" + "And for parental leave?"
 *     -> nothing similar = new topic in the same frame -> "How many parental leave do I get?"
 *   "How many days per week can I work from home?" + "Does that apply to interns?"
 *     -> pronoun = keep the previous topic -> both questions together
 *   "What is the per diem for meals?" + "And for international trips?"
 *     -> ambiguous (new topic or additional scope?) -> both interpretations, the search decides
 * @returns {Promise<{text:string, mode:'substitute'|'refine'|'topic'|'scope'|'context'}[]>} candidate questions
 */
async function rewriteFollowUp(q, prev) {
  const context = [{ text: `${prev} ${q}`, mode: 'context' }]
  if (!CONNECTOR.test(q)) return context
  const rest = q.replace(CONNECTOR, '')
  const added = contentWords(rest)
  const previous = contentWords(prev)
  if (!added.length || !previous.length) return context
  const same = w => previous.find(p => p.toLowerCase() === w.toLowerCase())
  const overlap = added.filter(same)
  const fresh = added.filter(w => !same(w))
  if (!fresh.length) return context

  // 1. a new word replaces a similar word of the previous question ("international" -> "domestic")
  const vectors = await embedBatch([...fresh, ...previous])
  const fv = vectors.slice(0, fresh.length), pv = vectors.slice(fresh.length)
  let text = prev
  const used = new Set(), append = []
  fresh.forEach((word, i) => {
    let best = -1, bestJ = -1
    pv.forEach((v, j) => {
      const s = dot(fv[i], v)
      if (!used.has(j) && s > best) [best, bestJ] = [s, j]
    })
    if (best >= SUBSTITUTE) {
      used.add(bestJ)
      text = text.replace(new RegExp(`\\b${escapeRe(previous[bestJ])}\\b`, 'i'), word)
    } else append.push(word)
  })
  if (used.size) return [{ text: squash(`${text} ${append.join(' ')}`).replace(/\s+([?.!,])/g, '$1'), mode: 'substitute' }]

  // 2. the follow-up refines a word of the previous question ("part-time employees")
  if (overlap.length) {
    const anchor = new RegExp(`\\b${escapeRe(same(overlap[0]))}\\b`, 'i')
    return [{ text: prev.replace(anchor, m => `${fresh.join(' ')} ${m}`), mode: 'refine' }]
  }

  // 3. ambiguous: a new topic in the same question frame - or an additional scope of the old question
  let replaced = false
  const frame = prev.replace(/[A-Za-z0-9][A-Za-z0-9'’-]*/g, w => {
    if (isStopword(w)) return w
    if (replaced) return ''
    replaced = true
    return fresh.join(' ')
  })
  return [
    { text: squash(frame).replace(/\s+([?.!,])/g, '$1'), mode: 'topic' },
    { text: `${prev.replace(/[?.!]+\s*$/, '')}, ${rest.replace(/[?.!]+\s*$/, '')}?`, mode: 'scope' }
  ]
}

class Trace {
  steps = []
  async call(tool, input, fn, summarize = r => r) {
    const t0 = Date.now()
    const result = await fn()
    this.steps.push({
      step: this.steps.length + 1,
      tool,
      input: typeof input === 'string' ? input : JSON.stringify(input),
      output: truncate(String(summarize(result) ?? ''), 600),
      durationMs: Date.now() - t0
    })
    return result
  }
  note(tool, input, output) {
    this.steps.push({ step: this.steps.length + 1, tool, input, output, durationMs: 0 })
  }
}

const CAPABILITIES =
  'I am the Policy Agent. I answer questions about the uploaded policy documents by searching them ' +
  'semantically (vector embeddings in PostgreSQL) and quoting the relevant passages with their source.\n\n' +
  'You can ask me for example:\n' +
  '• "How many days of annual leave do employees get?"\n' +
  '• "What is the hotel limit for business trips?"\n' +
  '• "Summarize the remote work policy"\n' +
  '• "List documents"'

export class PolicyAgent {
  /**
   * @param {{question:string, history?:{role:string,text:string}[]}} input
   */
  async run({ question, history = [] }) {
    const q = String(question || '').trim()
    const trace = new Trace()
    const intent = detectIntent(q)
    trace.note('plan', q, `intent: ${intent}`)

    if (intent === 'greeting') return { intent, confidence: 'none', answer: 'Hello! ' + CAPABILITIES, sources: [], steps: trace.steps }
    if (intent === 'thanks') return { intent: 'greeting', confidence: 'none', answer: "You're welcome! Ask me anything else about the policies.", sources: [], steps: trace.steps }
    if (intent === 'help') return { intent, confidence: 'none', answer: CAPABILITIES, sources: [], steps: trace.steps }
    if (intent === 'list') return this.#list(trace)
    if (intent === 'summarize') return this.#summarize(q, trace)
    return this.#answer(q, history, trace)
  }

  async #list(trace) {
    const docs = await trace.call('list_policies', {}, () => listPolicies(), r => `${r.length} documents`)
    if (!docs.length) return { intent: 'list', confidence: 'none', answer: 'No policy documents have been uploaded yet.', sources: [], steps: trace.steps }
    const ready = docs.filter(d => d.status === 'Ready')
    const lines = docs.map(d => {
      const meta = [d.category, d.pageCount ? `${d.pageCount} pages` : null, d.status !== 'Ready' ? `status: ${d.status}` : null].filter(Boolean)
      return `• ${d.title}${meta.length ? ` (${meta.join(', ')})` : ''}`
    })
    return {
      intent: 'list',
      confidence: 'high',
      answer: `There ${docs.length === 1 ? 'is 1 policy document' : `are ${docs.length} policy documents`} (${ready.length} searchable):\n${lines.join('\n')}`,
      sources: [],
      steps: trace.steps
    }
  }

  async #summarize(q, trace) {
    const docs = await trace.call('list_policies', { onlyReady: true }, () => listPolicies({ onlyReady: true }), r => `${r.length} searchable documents`)
    if (!docs.length) return { intent: 'summarize', confidence: 'none', answer: 'There are no indexed policy documents to summarize yet.', sources: [], steps: trace.steps }
    let doc = matchDocument(q, docs)
    if (doc) trace.note('resolve_document', q, `matched by title: "${doc.title}"`)
    else if (docs.length === 1) {
      doc = docs[0]
      trace.note('resolve_document', q, `only one document: "${doc.title}"`)
    } else {
      const { sources } = await trace.call('vector_search', { query: q, topK: 3 }, () => searchPolicies({ query: q, topK: 3 }),
        r => r.sources.map(s => `${s.title} (${s.score})`).join(', '))
      if (sources[0]?.score >= 0.3) doc = docs.find(d => d.ID === sources[0].documentId)
      if (doc) trace.note('resolve_document', q, `best semantic match: "${doc.title}"`)
    }
    if (!doc) {
      return {
        intent: 'summarize',
        confidence: 'none',
        answer: `Which document should I summarize? Available:\n${docs.map(d => `• ${d.title}`).join('\n')}`,
        sources: [],
        steps: trace.steps
      }
    }
    const s = await trace.call('summarize_policy', { documentId: doc.ID }, () => summarizePolicy({ documentId: doc.ID }),
      r => `${r.keyPoints.length} key points, ${r.sections.length} sections`)
    const answer = `Summary of "${s.title}":\n${s.overview}` +
      (s.keyPoints.length ? `\n\nKey points (quoted):\n${s.keyPoints.map(k => `• ${k}`).join('\n')}` : '')
    return { intent: 'summarize', confidence: 'high', answer, sources: [], steps: trace.steps }
  }

  async #answer(q, history, trace) {
    const lastQuestion = [...history].reverse().find(m => m.role === 'user')?.text
    const followUp = !!lastQuestion && isFollowUp(q)

    // follow-up questions are rewritten into complete question(s) first
    let candidates = [{ text: q, mode: 'question' }]
    if (followUp) {
      candidates = await trace.call('rewrite_follow_up', { question: q, previous: lastQuestion },
        () => rewriteFollowUp(q, lastQuestion), r => r.map(c => `${c.mode}: "${c.text}"`).join(' | '))
    }
    const texts = candidates.map(c => c.text)
    const vectors = await trace.call('embed_query', texts.length === 1 ? texts[0] : texts,
      () => (texts.length === 1 ? embed(texts[0]).then(v => [v]) : embedBatch(texts)), v => `${v.length} x vector[${v[0].length}]`)
    const searches = await trace.call('hybrid_search', { topK: TOP_K, keywords: keywords(texts.join(' ')) },
      () => Promise.all(candidates.map((c, i) => searchPolicies({ query: c.text, vector: vectors[i], topK: TOP_K }))),
      r => r.map(({ sources }) => sources.length
        ? sources.map(s => `#${s.rank} ${s.title}${pageLabel(s) ? ` ${pageLabel(s)}` : ''} (relevance ${s.score} = vector ${s.vectorScore} + keywords ${s.keywordScore})`).join('; ')
        : 'no indexed passages').join(' || '))

    // several interpretations -> take the one the documents answer best
    let pick = 0
    searches.forEach((s, i) => {
      if ((s.sources[0]?.score ?? 0) > (searches[pick].sources[0]?.score ?? 0)) pick = i
    })
    if (candidates.length > 1) {
      trace.note('choose_interpretation', texts.join(' | '),
        `"${texts[pick]}" (best relevance ${searches.map(s => s.sources[0]?.score ?? 0).join(' vs ')})`)
    }
    const question = texts[pick]
    const vector = vectors[pick]
    const { sources } = searches[pick]
    const interpreted = followUp && candidates[pick].mode !== 'context' ? question : null

    const relevant = sources.filter(s => s.score >= MIN_RELEVANCE * 0.8)
    const result = await trace.call('rerank_and_compose', { candidates: Math.min(relevant.length, 4) },
      () => composeAnswer({ question, queryVector: vector, sources: relevant.length ? relevant : sources }),
      r => `confidence ${r.confidence}; ${JSON.stringify(r.rerank)}`)

    // return the cited sources first, then the remaining relevant ones (max 5)
    const cited = new Set(result.cited)
    const shown = [...relevant.filter(s => cited.has(s.rank)), ...relevant.filter(s => !cited.has(s.rank))].slice(0, 5)
    return {
      intent: 'question',
      confidence: result.confidence,
      answer: (interpreted ? `Interpreted as: "${interpreted}"\n\n` : '') + result.answer,
      sources: result.confidence === 'none' ? [] : shown,
      steps: trace.steps
    }
  }
}
