export const COMPLETION_FIELDS = new Set([
  'name', 'shop', 'cat', 'category', 'sub', 'subcategory', 'tag', 'desc', 'description',
  'age', 'id', 'ext', 'status',
]);

export interface QueryFieldRange {
  start: number;
  end: number;
  token: string;
  field: string;
  value: string;
  negated: boolean;
}

export interface QueryChip extends QueryFieldRange {
  id: string;
}

export function isImeEvent(event: {
  isComposing?: boolean;
  nativeEvent?: { isComposing?: boolean };
  keyCode?: number;
  which?: number;
}): boolean {
  return Boolean(
    event.isComposing || event.nativeEvent?.isComposing || event.keyCode === 229 || event.which === 229,
  );
}

export function completionCanPin(item: { kind: string; insert_text: string }): boolean {
  if (item.kind === 'field' || !item.insert_text) return false;
  const range = fieldRangeAt(item.insert_text, item.insert_text.length);
  return Boolean(
    range && range.start === 0 && range.end === item.insert_text.length &&
      COMPLETION_FIELDS.has(range.field),
  );
}

export function quotedEnd(input: string, start: number): number | null {
  if (input[start] !== '"') return null;
  for (let i = start + 1; i < input.length; i += 1) {
    if (input[i] === '\\') {
      i += 1;
      continue;
    }
    if (input[i] === '"') return i + 1;
  }
  return null;
}

export function fieldRangeAt(input: string, cursor: number): QueryFieldRange | null {
  const bounds = completionTokenRangeAt(input, cursor);
  if (bounds.start === bounds.end) return null;
  const start = input[bounds.start] === '-' ? bounds.start + 1 : bounds.start;
  const colon = input.indexOf(':', start);
  if (colon < 0 || colon >= bounds.end) return null;
  const field = input.slice(start, colon).toLowerCase();
  if (!/^[a-z_]+$/.test(field)) return null;
  let end = bounds.end;
  let value = input.slice(colon + 1, end);
  if (input[colon + 1] === '"') {
    const quoted = quotedEnd(input, colon + 1);
    if (quoted === null) return null;
    end = quoted;
    value = input.slice(colon + 2, end - 1).replace(/\\(["\\])/g, '$1');
  }
  if (!value) return null;
  return {
    start: bounds.start,
    end,
    token: input.slice(bounds.start, end),
    field,
    value,
    negated: start !== bounds.start,
  };
}

export function completionTokenRangeAt(input: string, cursor: number): { start: number; end: number } {
  const safe = Math.max(0, Math.min(input.length, cursor));
  if (safe > 0 && /[\s()]/.test(input[safe] ?? '') && !/[\s()]/.test(input[safe - 1])) {
    return completionTokenRangeAt(input, safe - 1);
  }
  let start = 0;
  let quoted = false;
  let escaped = false;
  for (let i = 0; i < safe; i += 1) {
    const ch = input[i];
    if (quoted) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') quoted = false;
    } else if (ch === '"') {
      quoted = true;
    } else if (/[\s()]/.test(ch)) {
      start = i + 1;
    }
  }
  let end = safe;
  quoted = false;
  escaped = false;
  for (let i = start; i < input.length; i += 1) {
    const ch = input[i];
    if (quoted) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') quoted = false;
    } else if (ch === '"') {
      quoted = true;
    } else if (/[\s()]/.test(ch)) {
      end = i;
      break;
    }
    end = i + 1;
  }
  return { start, end };
}

export function queryFields(source: string): QueryFieldRange[] {
  const out: QueryFieldRange[] = [];
  let start = 0;
  let quoted = false;
  let escaped = false;
  for (let i = 0; i <= source.length; i += 1) {
    const ch = source[i];
    if (quoted) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') quoted = false;
      continue;
    }
    if (ch === '"') {
      quoted = true;
      continue;
    }
    if (ch === undefined || /[\s()]/.test(ch)) {
      if (i > start) {
        const range = fieldRangeAt(source.slice(0, i), start);
        if (range && range.end === i) out.push(range);
      }
      start = i + 1;
    }
  }
  return out;
}

export function reconcilePins(query: string, previous: QueryChip[]): QueryChip[] {
  const available = queryFields(query).map((range) => ({ range, used: false }));
  const next: QueryChip[] = [];
  for (const pin of previous) {
    const found = available.find((entry) => !entry.used && entry.range.token === pin.token);
    if (!found) continue;
    found.used = true;
    next.push({ ...found.range, id: `${found.range.start}:${found.range.token}` });
  }
  return next.sort((a, b) => a.start - b.start);
}

export function pinFieldAt(query: string, pins: QueryChip[], cursor: number): QueryChip[] | null {
  const range = fieldRangeAt(query, cursor);
  if (!range || !COMPLETION_FIELDS.has(range.field)) return null;
  if (pins.some((pin) => pin.start === range.start && pin.token === range.token)) return null;
  return [...pins, { ...range, id: `${range.start}:${range.token}` }].sort((a, b) => a.start - b.start);
}

interface Projection {
  text: string;
  source: number[];
}

function makeProjection(source: string, pins: QueryChip[]): Projection {
  const hidden = new Uint8Array(source.length);
  for (const pin of pins) {
    for (let i = pin.start; i < pin.end; i += 1) hidden[i] = 1;
  }
  const projection: Projection = { text: '', source: [] };
  const push = (index: number) => {
    projection.source.push(index);
    projection.text += source[index];
  };
  const suppressSpace = (index: number) => {
    let before = index - 1;
    let after = index + 1;
    while (before >= 0 && /\s/.test(source[before])) before -= 1;
    while (after < source.length && /\s/.test(source[after])) after += 1;
    return (before >= 0 && hidden[before]) || (after < source.length && hidden[after]);
  };
  for (let i = 0; i < source.length; i += 1) {
    if (hidden[i]) continue;
    if (/\s/.test(source[i])) {
      if (suppressSpace(i)) {
        const previousSource = projection.source[projection.source.length - 1];
        let next = i + 1;
        while (next < source.length && (hidden[next] || /\s/.test(source[next]))) next += 1;
        if (
          previousSource !== undefined && next < source.length &&
          !/\s/.test(projection.text[projection.text.length - 1] ?? '')
        ) {
          push(i);
        }
        continue;
      }
    }
    push(i);
  }
  return projection;
}

export function projectText(source: string, pins: QueryChip[]): string {
  return makeProjection(source, pins).text;
}

export function sourceFromDisplay(display: number, source: string, pins: QueryChip[]): number {
  const safe = Math.max(0, display);
  const visibleSource = makeProjection(source, pins).source;
  if (safe >= visibleSource.length) return source.length;
  return visibleSource[safe];
}

export function displayFromSource(sourcePos: number, source: string, pins: QueryChip[]): number {
  const safe = Math.max(0, Math.min(sourcePos, source.length));
  const pin = pins.find((entry) => safe > entry.start && safe < entry.end);
  const boundary = pin?.end ?? safe;
  const projection = makeProjection(source, pins);
  let count = 0;
  for (const index of projection.source) {
    if (index >= boundary) break;
    count += 1;
  }
  return count;
}

export function replaceVisibleText(
  source: string,
  pins: QueryChip[],
  previousVisible: string,
  nextVisible: string,
  selectionEnd: number,
): { query: string; pins: QueryChip[]; cursor: number } {
  let prefix = 0;
  while (prefix < previousVisible.length && prefix < nextVisible.length &&
    previousVisible[prefix] === nextVisible[prefix]) prefix += 1;
  let suffix = 0;
  while (suffix < previousVisible.length - prefix && suffix < nextVisible.length - prefix &&
    previousVisible[previousVisible.length - 1 - suffix] === nextVisible[nextVisible.length - 1 - suffix]) {
    suffix += 1;
  }
  const start = sourceFromDisplay(prefix, source, pins);
  const oldEnd = previousVisible.length - suffix;
  const oldSourceEnd = sourceFromDisplay(oldEnd, source, pins);
  const insertionLength = nextVisible.length - previousVisible.length;
  const selectedEnd = selectionEnd + (insertionLength < 0 ? -insertionLength : 0);
  const end = Math.max(start, Math.min(selectedEnd, oldSourceEnd));
  const inserted = nextVisible.slice(prefix, nextVisible.length - suffix);
  const query = source.slice(0, start) + inserted + source.slice(end);
  return { query, pins: reconcilePins(query, pins), cursor: start + inserted.length };
}

export function replaceCompletion(
  source: string,
  cursor: number,
  item: { kind: string; insert_text: string },
): { query: string; cursor: number; chip?: QueryChip } {
  const range = completionTokenRangeAt(source, cursor);
  const hasSpace = /\s/.test(source[range.end] ?? '');
  const suffix = item.insert_text.endsWith(':') || hasSpace ? '' : ' ';
  const query = source.slice(0, range.start) + item.insert_text + suffix + source.slice(range.end);
  const nextCursor = range.start + item.insert_text.length + (suffix || hasSpace ? 1 : 0);
  if (!completionCanPin(item)) return { query, cursor: nextCursor };
  const field = fieldRangeAt(query, range.start + item.insert_text.length);
  if (!field) return { query, cursor: nextCursor };
  return { query, cursor: nextCursor, chip: { ...field, id: `${field.start}:${field.token}` } };
}

export function removeFieldToken(source: string, range: QueryFieldRange): string {
  let start = range.start;
  let end = range.end;
  if (source[end] && /\s/.test(source[end]) && (!source.slice(0, start).trim() || /\s/.test(source[start - 1] ?? ''))) {
    while (end < source.length && /\s/.test(source[end])) end += 1;
  } else {
    while (start > 0 && /\s/.test(source[start - 1])) start -= 1;
  }
  return source.slice(0, start) + source.slice(end);
}

export function hasFieldToken(source: string, token: string): boolean {
  const lower = token.toLowerCase();
  return queryFields(source).some((range) => range.token.toLowerCase() === lower);
}

export function toggleFieldToken(source: string, token: string): string {
  const lower = token.toLowerCase();
  const matches = queryFields(source).filter((range) => range.token.toLowerCase() === lower);
  let next = source;
  for (const range of matches.reverse()) next = removeFieldToken(next, range);
  if (matches.length > 0) return next.trim();
  const base = source.trim();
  return base ? `${base} ${token}` : token;
}
