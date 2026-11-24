export interface QuoteAnchor {
  quote: string;
  before: string;
  after: string;
}

export function pageUrl(input: string | undefined): string | null {
  try {
    const url = new URL(input ?? '');
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return null;
    url.hash = url.hash.split(':~:', 1)[0];
    return url.href.length <= 4096 ? url.href : null;
  } catch {
    return null;
  }
}

export type Located = {status: 'found'; block: number; offset: number} | {status: 'missing' | 'ambiguous'};
export const CONTEXT_LENGTH = 48;

export function locateQuote(blocks: string[], {quote, before, after}: QuoteAnchor): Located {
  if (!quote) return {status: 'missing'};
  let match: Located = {status: 'missing'};
  for (const [block, text] of blocks.entries()) {
    for (let offset = text.indexOf(quote); offset >= 0; offset = text.indexOf(quote, offset + 1)) {
      const end = offset + quote.length;
      if (text.slice(Math.max(0, offset - CONTEXT_LENGTH), offset) !== before
        || text.slice(end, end + CONTEXT_LENGTH) !== after) continue;
      if (match.status === 'found') return {status: 'ambiguous'};
      match = {status: 'found', block, offset};
    }
  }
  return match;
}
