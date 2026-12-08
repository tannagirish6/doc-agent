/**
 * Extracts plain text from uploaded policy files.
 *   PDF  -> pdf-parse (pdf.js), text per page (page numbers are kept for citations)
 *   DOCX -> mammoth (raw text)
 *   TXT / MD -> UTF-8
 */
import mammoth from 'mammoth'

export const SUPPORTED = {
  pdf: 'application/pdf',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  txt: 'text/plain',
  md: 'text/markdown'
}

/** Determine the file type from MIME type or file extension -> 'pdf' | 'docx' | 'txt' | 'md' | null */
export function fileTypeOf(mimeType = '', fileName = '') {
  const ext = String(fileName).toLowerCase().split('.').pop()
  const mime = String(mimeType).toLowerCase().split(';')[0].trim()
  if (ext === 'pdf' || mime === SUPPORTED.pdf) return 'pdf'
  if (ext === 'docx' || mime === SUPPORTED.docx) return 'docx'
  if (['md', 'markdown'].includes(ext) || mime === 'text/markdown' || mime === 'text/x-markdown') return 'md'
  if (['txt', 'text'].includes(ext) || mime === 'text/plain') return 'txt'
  return null
}

/** Normalised MIME type for a supported file */
export function mimeTypeOf(mimeType, fileName) {
  const type = fileTypeOf(mimeType, fileName)
  return type ? SUPPORTED[type] : null
}

/**
 * @param {Buffer} buffer
 * @returns {Promise<{type:string, pages:{num:number|null, text:string}[], pageCount:number|null}>}
 */
export async function extractText(buffer, { mimeType, fileName } = {}) {
  const type = fileTypeOf(mimeType, fileName)
  if (!type) throw new Error(`Unsupported file type "${mimeType || fileName}". Supported: PDF, DOCX, TXT, MD`)
  if (!buffer?.length) throw new Error('The uploaded file is empty')

  if (type === 'pdf') {
    const { PDFParse } = await import('pdf-parse')
    const parser = new PDFParse({ data: new Uint8Array(buffer) })
    try {
      const result = await parser.getText()
      const pages = (result.pages || []).map(p => ({ num: p.num, text: p.text || '' }))
      return { type, pages, pageCount: result.total ?? pages.length }
    } finally {
      await parser.destroy().catch(() => {})
    }
  }

  if (type === 'docx') {
    const { value, messages } = await mammoth.extractRawText({ buffer })
    if (!value?.trim() && messages?.length) throw new Error(`Could not read DOCX: ${messages[0].message}`)
    return { type, pages: [{ num: null, text: value || '' }], pageCount: null }
  }

  // txt / md
  let text = buffer.toString('utf8').replace(/^\uFEFF/, '')
  if (type === 'md') text = cleanMarkdown(text)
  return { type, pages: [{ num: null, text }], pageCount: null }
}

/** Keep headings ("# ...") and bullets, drop emphasis / link / code syntax */
function cleanMarkdown(md) {
  return md
    .replace(/```[\s\S]*?```/g, m => m.replace(/```\w*/g, ''))
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/(\*\*|__)(.*?)\1/g, '$2')
    .replace(/(^|[^*])\*(?!\s)([^*\n]+)\*(?!\*)/g, '$1$2')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/^\s*>\s?/gm, '')
    .replace(/^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)*\|?\s*$/gm, '') // table separator rows
    .replace(/^\s*\|(.*)\|\s*$/gm, (_, row) => row.split('|').map(c => c.trim()).filter(Boolean).join(' – '))
    .replace(/^\s*[-*+]\s+/gm, '• ')
}
