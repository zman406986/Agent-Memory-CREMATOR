
export type FoldItem =
  | { readonly kind: 'reasoning'; readonly text: string }
  | { readonly kind: 'assistant'; readonly text: string }
  | { readonly kind: 'user'; readonly text: string }
  | { readonly kind: 'skill'; readonly name: string; readonly text: string }
  | { readonly kind: 'folded'; readonly text: string }
  /** Non-user checkpoint: own source kind, so prior compactor pointers survive the fold. */
  | { readonly kind: 'checkpoint'; readonly label: string; readonly text: string }
  /** Kept content: fold text, not a tool/result row (call/result pairing); label names it. */
  | { readonly kind: 'kept'; readonly label: string; readonly text: string }
  | { readonly kind: 'action'; readonly line: string };

const FOLDED_PREAMBLE =
  '[cremator-folded v1] Earlier context folded: reasoning, assistant replies, user messages, loaded skills, and a one-line log of tool actions.';

function renderFoldItem(item: FoldItem): string {
  switch (item.kind) {
    case 'reasoning':
      return `[reasoning]\n${item.text.trim()}`;
    case 'assistant':
      return `[assistant]\n${item.text.trim()}`;
    case 'user':
      return `[user]\n${item.text.trim()}`;
    case 'skill':
      return `[skill ${item.name}]\n${item.text}`;
    case 'folded':
      return item.text.trim();
    case 'checkpoint': {
      const label = item.label.trim()
        .replace(/[^A-Za-z0-9_.:-]+/gu, '-')
        .slice(0, 64)
        .replace(/^-+|-+$/gu, '');
      return `[checkpoint ${label.length > 0 ? label : 'unknown'}]\n${item.text.trim()}`;
    }
    case 'kept':
      return `[kept ${item.label.trim()}]\n${item.text}`;
    case 'action':
      return item.line.trim().replace(/\r?\n+/gu, ' ');
  }
}

export function renderFoldedContext(items: readonly FoldItem[]): string {
  if (items.length === 0) return '';
  const blocks: string[] = [FOLDED_PREAMBLE];
  for (const item of items) {
    blocks.push(renderFoldItem(item));
  }
  return blocks.join('\n\n');
}
