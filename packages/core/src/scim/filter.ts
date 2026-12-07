import { ScimError } from './resource.js';

/**
 * The SCIM filter grammar of RFC 7644 §3.4.2.2, parsed into a tree.
 *
 * PARSING AND MEANING ARE SEPARATE. This file knows the grammar and nothing
 * about what Syntra stores; `filter-query.ts` turns a tree into a query and
 * refuses every attribute it cannot answer for. Nothing here builds SQL, and
 * nothing a client sends is ever concatenated into a query: values leave this
 * file as JavaScript values and reach the database as bound parameters.
 *
 * BOUNDED. A filter is attacker-controlled text on an authenticated endpoint,
 * so its length, its nesting and its number of terms each have a ceiling, and
 * a filter over any of them is refused before it is parsed further.
 */

/** Longest filter, in characters. The correlating filters IdPs send are under 200. */
export const SCIM_FILTER_MAX_LENGTH = 1000;
/** Deepest nesting of `( )`, `not ( )` and `[ ]`. */
export const SCIM_FILTER_MAX_DEPTH = 8;
/** Most comparisons (`eq`, `pr`, ...) in one filter. */
export const SCIM_FILTER_MAX_TERMS = 32;

export const SCIM_COMPARE_OPERATORS = ['eq', 'ne', 'co', 'sw', 'ew', 'gt', 'ge', 'lt', 'le'] as const;
export type ScimCompareOperator = (typeof SCIM_COMPARE_OPERATORS)[number];

export type ScimFilterValue = string | number | boolean | null;

/**
 * An attribute path: `userName`, `name.familyName`, `emails[type eq "work"]`,
 * `emails[type eq "work"].value`, each optionally prefixed by a schema URN.
 */
export interface ScimPath {
  /** The schema URN the client wrote before the attribute, or null. */
  schema: string | null;
  attribute: string;
  /** The filter inside `[ ]`, or null. */
  filter: ScimFilterNode | null;
  sub: string | null;
}

export type ScimFilterNode =
  | { kind: 'compare'; path: ScimPath; op: ScimCompareOperator; value: ScimFilterValue }
  | { kind: 'present'; path: ScimPath }
  /** `emails[type eq "work"]` standing alone: some value matches the filter. */
  | { kind: 'valuePath'; path: ScimPath }
  | { kind: 'and' | 'or'; left: ScimFilterNode; right: ScimFilterNode }
  | { kind: 'not'; operand: ScimFilterNode };

const invalid = (detail: string, scimType = 'invalidFilter') => new ScimError(400, scimType, detail);

const NAME = /^[A-Za-z$][A-Za-z0-9_$-]*$/;
const PATH_RUN = /[A-Za-z0-9_$:.-]+/y;
const WORD = /[A-Za-z]+/y;
const STRING = /"(?:[^"\\]|\\.)*"/y;
const NUMBER = /-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/y;

class Parser {
  private position = 0;
  private terms = 0;

  constructor(
    private readonly text: string,
    private readonly scimType: string,
  ) {}

  fail(detail: string): never {
    throw invalid(`${detail} (at character ${this.position + 1})`, this.scimType);
  }

  atEnd(): boolean {
    this.skipSpace();
    return this.position >= this.text.length;
  }

  private skipSpace(): void {
    while (this.text[this.position] === ' ' || this.text[this.position] === '\t') this.position++;
  }

  private peek(): string | undefined {
    this.skipSpace();
    return this.text[this.position];
  }

  private match(pattern: RegExp): string | null {
    this.skipSpace();
    pattern.lastIndex = this.position;
    const found = pattern.exec(this.text);
    if (found === null) return null;
    this.position = pattern.lastIndex;
    return found[0];
  }

  /** The next word, lower-cased, without consuming it. */
  private peekWord(): string | null {
    const before = this.position;
    const word = this.match(WORD);
    this.position = before;
    return word === null ? null : word.toLowerCase();
  }

  private expect(char: string): void {
    if (this.peek() !== char) this.fail(`Expected '${char}'`);
    this.position++;
  }

  private deeper(depth: number): number {
    if (depth >= SCIM_FILTER_MAX_DEPTH) {
      this.fail(`The filter nests deeper than ${SCIM_FILTER_MAX_DEPTH} levels`);
    }
    return depth + 1;
  }

  filter(depth: number, inValueFilter: boolean): ScimFilterNode {
    let left = this.conjunction(depth, inValueFilter);
    while (this.peekWord() === 'or') {
      this.match(WORD);
      left = { kind: 'or', left, right: this.conjunction(depth, inValueFilter) };
    }
    return left;
  }

  private conjunction(depth: number, inValueFilter: boolean): ScimFilterNode {
    let left = this.unary(depth, inValueFilter);
    while (this.peekWord() === 'and') {
      this.match(WORD);
      left = { kind: 'and', left, right: this.unary(depth, inValueFilter) };
    }
    return left;
  }

  private unary(depth: number, inValueFilter: boolean): ScimFilterNode {
    if (this.peek() === '(') {
      this.position++;
      const inner = this.filter(this.deeper(depth), inValueFilter);
      this.expect(')');
      return inner;
    }

    // `not` is an operator only when a parenthesis follows it; otherwise it is
    // the start of an attribute name such as `notes`.
    if (this.peekWord() === 'not') {
      const before = this.position;
      this.match(WORD);
      if (this.peek() === '(') {
        this.position++;
        const operand = this.filter(this.deeper(depth), inValueFilter);
        this.expect(')');
        return { kind: 'not', operand };
      }
      this.position = before;
    }

    return this.expression(depth, inValueFilter);
  }

  private expression(depth: number, inValueFilter: boolean): ScimFilterNode {
    if (++this.terms > SCIM_FILTER_MAX_TERMS) {
      this.fail(`The filter has more than ${SCIM_FILTER_MAX_TERMS} comparisons`);
    }

    const path = this.path(depth, inValueFilter);
    const word = this.match(WORD)?.toLowerCase() ?? null;

    if (word === null || word === 'and' || word === 'or') {
      // A bare `emails[type eq "work"]`. Only a path with a filter may stand
      // alone; a bare attribute name is an unfinished expression.
      if (path.filter !== null && path.sub === null) {
        if (word !== null) this.position -= word.length;
        return { kind: 'valuePath', path };
      }
      this.fail(`Expected an operator after '${path.attribute}'`);
    }

    if (word === 'pr') return { kind: 'present', path };

    const op = SCIM_COMPARE_OPERATORS.find((candidate) => candidate === word);
    if (op === undefined) this.fail(`Unknown operator '${word}'`);
    return { kind: 'compare', path, op, value: this.value() };
  }

  path(depth: number, inValueFilter: boolean): ScimPath {
    const run = this.match(PATH_RUN);
    if (run === null) this.fail('Expected an attribute name');

    let schema: string | null = null;
    let rest = run;
    if (/^urn:/i.test(run)) {
      const colon = run.lastIndexOf(':');
      schema = run.slice(0, colon);
      rest = run.slice(colon + 1);
    }

    const parts = rest.split('.');
    if (parts.length > 2 || parts.some((part) => !NAME.test(part))) {
      this.fail(`'${run}' is not an attribute path`);
    }
    const attribute = parts[0]!;
    let sub = parts[1] ?? null;
    let filter: ScimFilterNode | null = null;

    // No space is allowed before `[`: `emails [` is not a value path.
    if (this.text[this.position] === '[') {
      if (inValueFilter || sub !== null) this.fail('A value filter cannot be nested');
      this.position++;
      filter = this.filter(this.deeper(depth), true);
      this.expect(']');
      if (this.text[this.position] === '.') {
        this.position++;
        const name = this.match(PATH_RUN);
        if (name === null || !NAME.test(name)) this.fail('Expected a sub-attribute name');
        sub = name;
      }
    }

    return { schema, attribute, filter, sub };
  }

  private value(): ScimFilterValue {
    const quoted = this.match(STRING);
    if (quoted !== null) {
      try {
        return JSON.parse(quoted) as string;
      } catch {
        this.fail('The string value is not valid JSON');
      }
    }
    const number = this.match(NUMBER);
    if (number !== null) return Number(number);
    const word = this.match(WORD)?.toLowerCase();
    if (word === 'true') return true;
    if (word === 'false') return false;
    if (word === 'null') return null;
    this.fail('Expected a value: a quoted string, a number, true, false or null');
  }
}

/** The filter as a tree, or null for no filter. Throws `400 invalidFilter`. */
export function parseScimFilter(filter: string | undefined): ScimFilterNode | null {
  if (filter === undefined || filter.trim() === '') return null;
  if (filter.length > SCIM_FILTER_MAX_LENGTH) {
    throw invalid(`The filter is longer than ${SCIM_FILTER_MAX_LENGTH} characters`);
  }
  const parser = new Parser(filter, 'invalidFilter');
  const node = parser.filter(0, false);
  if (!parser.atEnd()) parser.fail('Unexpected text after the filter');
  return node;
}

/**
 * A PATCH `path` (RFC 7644 §3.5.2): an attribute path, with an optional value
 * filter and sub-attribute. Throws `400 invalidPath`.
 */
export function parseScimPath(path: string): ScimPath {
  if (path.length > SCIM_FILTER_MAX_LENGTH) {
    throw invalid(`The path is longer than ${SCIM_FILTER_MAX_LENGTH} characters`, 'invalidPath');
  }
  const parser = new Parser(path, 'invalidPath');
  const parsed = parser.path(0, false);
  if (!parser.atEnd()) parser.fail('Unexpected text after the path');
  return parsed;
}

/** Largest `startIndex` passed on: the largest 32-bit integer. */
const SCIM_MAX_START_INDEX = 2_147_483_647;

/**
 * `startIndex` and `count`, as RFC 7644 §3.4.2.4 reads them.
 *
 * `startIndex` is 1-BASED, and a value below 1 is read as 1; a negative
 * `count` is read as 0. Both are the RFC's own words ("SHALL be interpreted
 * as"). A value that is not an integer at all is refused.
 */
export function parsePagination(
  startIndex: string | undefined,
  count: string | undefined,
  maxCount: number,
): { startIndex: number; count: number } {
  const parsedStart = startIndex === undefined ? 1 : Number(startIndex);
  if (!Number.isInteger(parsedStart)) {
    throw new ScimError(400, 'invalidValue', 'startIndex must be an integer');
  }

  const parsedCount = count === undefined ? maxCount : Number(count);
  if (!Number.isInteger(parsedCount)) {
    throw new ScimError(400, 'invalidValue', 'count must be an integer');
  }

  // Capped rather than refused: a client asking for more than the server will
  // give is not making an error, and `ServiceProviderConfig` publishes the cap
  // so it can know before it asks.
  // A start past any table is an empty page, not a number the database
  // refuses to skip by.
  return {
    startIndex: Math.min(Math.max(parsedStart, 1), SCIM_MAX_START_INDEX),
    count: Math.min(Math.max(parsedCount, 0), maxCount),
  };
}
