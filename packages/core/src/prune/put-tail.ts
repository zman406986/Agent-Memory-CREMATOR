
export type PutItem =
  | { readonly kind: 'user'; readonly text: string }
  | { readonly kind: 'reasoning'; readonly text: string }
  | { readonly kind: 'assistant'; readonly text: string }
  | { readonly kind: 'tool-call'; readonly name: string; readonly arguments: string }
  | { readonly kind: 'tool-result'; readonly text: string }
  | { readonly kind: 'other'; readonly label: string; readonly text: string };

/** A tail row written as it stands: no trimming, no reflow. */
export function renderPutItems(items: readonly PutItem[]): string {
  return items.map(renderPutItem).join('\n\n');
}

function labelOf(raw: string): string {
  const label = raw
    .replace(/[^A-Za-z0-9_.:-]+/gu, '-')
    .slice(0, 64)
    .replace(/^-+|-+$/gu, '');
  return label.length > 0 ? label : 'unknown';
}

function renderPutItem(item: PutItem): string {
  switch (item.kind) {
    case 'user':
      return `[user]\n${item.text}`;
    case 'reasoning':
      return `[reasoning]\n${item.text}`;
    case 'assistant':
      return `[assistant]\n${item.text}`;
    case 'tool-call':
      return item.arguments === ''
        ? `[tool call ${labelOf(item.name)}]`
        : `[tool call ${labelOf(item.name)}]\n${item.arguments}`;
    case 'tool-result':
      return `[tool result]\n${item.text}`;
    case 'other':
      return `[${labelOf(item.label)}]\n${item.text}`;
  }
}
