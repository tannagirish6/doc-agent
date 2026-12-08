/**
 * Splits extracted document text into overlapping chunks for embedding.
 *
 * - PDF text comes as hard-wrapped lines: lines are re-joined into paragraphs,
 *   bullets and headings stay on their own line.
 * - Headings are detected (markdown "#", numbered "3.2 Travel", ALL CAPS, short title lines)
 *   and stored with every chunk -> better retrieval + readable citations.
 * - Chunks are ~900 characters (all-MiniLM style models read ~256 tokens ≈ 1000 chars),
 *   a new chunk starts at a new section when the current one is reasonably full,
 *   and the last sentence(s) are repeated at the start of the next chunk (overlap).
 */
import { normalizeWhitespace, splitSentences, squash } from './text-utils.js'

const DEFAULTS = { maxChars: 900, minChars: 350, overlapChars: 160 }

const BULLET = /^(?:[•▪◦●○■□➢►–—*+-]|\(?[a-z0-9]{1,3}[.)])\s+/i
const NUMBERED_HEADING = /^(?:(?:section|chapter|article|part)\s+)?\d{1,2}(?:\.\d{1,2}){0,3}\.?\s+\S.{0,90}$/i

function isHeading(line, next = '') {
  const l = line.trim()
  if (!l || l.length > 100) return false
  if (/^#{1,6}\s+\S/.test(l)) return true // markdown
  if (/[.,;:]$/.test(l) && !/^\d+(\.\d+)*\.$/.test(l)) return false // ends like a sentence
  const body = l.replace(/^(?:(?:section|chapter|article|part)\s+)?\d{1,2}(?:\.\d{1,2}){0,3}\.?\s+/i, '')
  if (NUMBERED_HEADING.test(l) && !/[.!?]\s+\S/.test(body) && l.split(/\s+/).length <= 12) return true
  const letters = l.replace(/[^A-Za-z]/g, '')
  if (letters.length >= 4 && letters === letters.toUpperCase() && l.split(/\s+/).length <= 10) return true // ALL CAPS
  // Short "Title Case" line followed by a longer text line
  const words = l.split(/\s+/)
  if (words.length <= 8 && /^[A-Z]/.test(l) && !/[.!?]$/.test(l)) {
    const capitalised = words.filter(w => /^[A-Z0-9&(]/.test(w)).length
    if (capitalised / words.length >= 0.6 && next.trim().length > l.length) return true
  }
  return false
}

/** true if the line looks like a section heading (used by the agent to skip headings in answers) */
export function isHeadingLine(line, next = '') {
  return isHeading(line, next)
}

function cleanHeading(line) {
  return squash(line.replace(/^#{1,6}\s+/, '')).slice(0, 200)
}

/**
 * Turn the raw text of ONE page into blocks: {kind:'heading'|'para', text}
 */
function toBlocks(rawText) {
  const text = normalizeWhitespace(rawText)
    .replace(/(\w)-\n(\w)/g, '$1$2') // de-hyphenate wrapped words
    .replace(/^\s*--\s*\d+\s*of\s*\d+\s*--\s*$/gim, '') // pdf-parse page markers
    .replace(/^\s*(page\s+)?\d+\s*(\/|of)\s*\d+\s*$/gim, '') // "Page 2 of 5" footers
    .replace(/^\s*(page\s*)?\d{1,4}\s*$/gim, '') // "Page 2" / bare page numbers
  const lines = text.split('\n')
  const nextText = i => {
    for (let j = i + 1; j < lines.length; j++) if (lines[j].trim()) return lines[j]
    return ''
  }
  const blocks = []
  let para = []
  const flush = () => {
    if (para.length) blocks.push({ kind: 'para', text: squash(para.join(' ')) })
    para = []
  }
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim()
    if (!line) { flush(); continue }
    if (isHeading(line, nextText(i))) {
      flush()
      blocks.push({ kind: 'heading', text: cleanHeading(line) })
      continue
    }
    if (BULLET.test(line)) { flush(); para.push(line.replace(/^[•▪◦●○■□➢►*+]\s+/, '• ')); continue }
    // continuation of the current paragraph / bullet?
    if (para.length) {
      const prev = para[para.length - 1]
      const prevEnds = /[.!?:;]["')\]]?$/.test(prev)
      const startsNew = /^[A-Z0-9"“(]/.test(line)
      if (prevEnds && startsNew && prev.length < 60) flush() // short complete line -> own paragraph
    }
    para.push(line)
  }
  flush()
  return blocks
}

/**
 * @param {{num:number|null, text:string}[]} pages
 * @returns {{chunkIndex:number, pageFrom:number|null, pageTo:number|null, heading:string|null, text:string, charCount:number}[]}
 */
export function chunkDocument(pages, options = {}) {
  const { maxChars, minChars, overlapChars } = { ...DEFAULTS, ...options }

  // 1. sentence-level units with page + heading info
  const units = []
  let heading = null
  for (const page of pages) {
    for (const block of toBlocks(page.text)) {
      if (block.kind === 'heading') {
        heading = block.text
        units.push({ text: block.text, page: page.num, heading, isHeading: true })
        continue
      }
      const sentences = block.text.startsWith('• ') ? [block.text] : splitSentences(block.text)
      sentences.forEach((s, i) => {
        // hard-split overly long "sentences" (tables, lists without punctuation)
        const pieces = s.length > maxChars ? hardSplit(s, maxChars) : [s]
        pieces.forEach((p, j) => units.push({ text: p, page: page.num, heading, paraStart: i === 0 && j === 0 }))
      })
    }
  }

  // 2. pack units into chunks
  const chunks = []
  let cur = null
  const startChunk = (carry = []) => {
    cur = { units: [...carry], heading: carry[0]?.heading ?? null }
  }
  const closeChunk = () => {
    if (!cur || !cur.units.some(u => !u.isHeading && !u.overlap)) return
    const text = render(cur.units)
    const pagesIn = cur.units.map(u => u.page).filter(p => p != null)
    chunks.push({
      chunkIndex: chunks.length,
      pageFrom: pagesIn.length ? Math.min(...pagesIn) : null,
      pageTo: pagesIn.length ? Math.max(...pagesIn) : null,
      heading: cur.heading,
      text,
      charCount: text.length
    })
  }
  const size = () => cur.units.reduce((n, u) => n + u.text.length + 1, 0)

  startChunk()
  for (const u of units) {
    const full = size()
    const newSection = u.isHeading && full >= minChars
    if (full > 0 && (full + u.text.length > maxChars || newSection)) {
      closeChunk()
      // overlap: repeat the last sentence(s) of the previous chunk (not across sections)
      const carry = []
      if (!newSection) {
        let n = 0
        for (let i = cur.units.length - 1; i >= 0; i--) {
          const prev = cur.units[i]
          if (prev.isHeading || n + prev.text.length > overlapChars) break
          carry.unshift({ ...prev, overlap: true })
          n += prev.text.length
        }
      }
      startChunk(carry)
    }
    const hasContent = cur.units.some(x => !x.isHeading && !x.overlap)
    if (u.isHeading && !hasContent) cur.heading = u.text // chunk starts with this section
    else if (!cur.heading && u.heading) cur.heading = u.heading
    cur.units.push(u)
  }
  closeChunk()
  return chunks
}

/** Join units: headings and bullets on their own line, sentences of a paragraph with a space */
function render(units) {
  let out = ''
  for (const u of units) {
    if (!out) out = u.text
    else if (u.isHeading || u.text.startsWith('• ') || u.paraStart) out += '\n' + u.text
    else out += ' ' + u.text
  }
  return out.trim()
}

function hardSplit(text, max) {
  const out = []
  let rest = text
  while (rest.length > max) {
    let cut = rest.lastIndexOf(' ', max)
    if (cut < max * 0.5) cut = max
    out.push(rest.slice(0, cut).trim())
    rest = rest.slice(cut).trim()
  }
  if (rest) out.push(rest)
  return out
}
