/** A column of a table: its heading and how to read a cell from a row. */
export interface Column<Row> {
  header: string;
  value(row: Row): unknown;
  /** Cut to this many characters, with an ellipsis. */
  max?: number;
}

/** A cell as text: dates as `2026-12-06 14:03`, nothing as `-`. */
export function cell(value: unknown): string {
  if (value === null || value === undefined || value === '') return '-';
  if (typeof value === 'boolean') return value ? 'yes' : 'no';
  if (typeof value === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d/.test(value)) return shortDate(value);
  if (Array.isArray(value)) return value.length === 0 ? '-' : value.map(cell).join(', ');
  if (typeof value === 'object') return JSON.stringify(value);
  return String(value).replace(/\s+/g, ' ');
}

/** `2026-12-06T14:03:11.000Z` as `2026-12-06 14:03` UTC. */
export function shortDate(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return `${date.toISOString().slice(0, 10)} ${date.toISOString().slice(11, 16)}`;
}

/** Aligned plain-text columns, headings in capitals. No colour, no borders. */
export function table<Row>(rows: readonly Row[], columns: readonly Column<Row>[]): string {
  const cells = rows.map((row) =>
    columns.map((column) => {
      const text = cell(column.value(row));
      return column.max !== undefined && text.length > column.max ? `${text.slice(0, column.max - 1)}…` : text;
    }),
  );
  const headers = columns.map((column) => column.header.toUpperCase());
  const widths = headers.map((header, index) => Math.max(header.length, ...cells.map((line) => line[index]!.length)));
  const render = (line: string[]) =>
    line
      .map((text, index) => (index === line.length - 1 ? text : text.padEnd(widths[index]!)))
      .join('  ')
      .trimEnd();
  return [render(headers), ...cells.map(render)].join('\n') + '\n';
}

export function json(value: unknown): string {
  return `${JSON.stringify(value, null, 2)}\n`;
}

/** The first 8 characters of an id, as the console shows a run. */
export const short = (id: unknown): string => (typeof id === 'string' ? id.slice(0, 8) : '-');

/** `1 create`, `3 creates`. */
export function count(n: number, one: string, many: string): string {
  return `${n} ${n === 1 ? one : many}`;
}

/** A field of an untyped API row. */
export function field(row: unknown, ...path: string[]): unknown {
  let value: unknown = row;
  for (const key of path) {
    if (value === null || typeof value !== 'object') return undefined;
    value = (value as Record<string, unknown>)[key];
  }
  return value;
}

export const text = (row: unknown, ...path: string[]): string => {
  const value = field(row, ...path);
  return typeof value === 'string' ? value : value === undefined || value === null ? '' : String(value);
};

export const num = (row: unknown, ...path: string[]): number => {
  const value = field(row, ...path);
  return typeof value === 'number' ? value : 0;
};
