/**
 * An in-memory GitLab REST API v4 for users and group membership, answering
 * the way GitLab's public API reference says it does:
 *
 * - `PRIVATE-TOKEN` authentication; `401 {"message": "401 Unauthorized"}`.
 * - `GET /users` with offset paging (`page`, `per_page` at most 100) or keyset
 *   paging (`pagination=keyset&order_by=id&sort=asc`, then `id_after`), the
 *   next page in a `Link` header `rel="next"`; `username` is an exact match
 *   and `humans=true` leaves out bots.
 * - `POST /users` answers `409 {"message": "Username has already been
 *   taken"}` or `"Email has already been taken"`, and `201` with the user.
 * - `POST /users/:id/block` and `/unblock` answer `201`; blocking a blocked
 *   user succeeds without a change; `ldap_blocked` and `deactivated` users
 *   cannot be unblocked (`403`).
 * - `GET /groups`, `GET|POST /groups/:id/members`,
 *   `DELETE /groups/:id/members/:user_id`, with `409 {"message": "Member
 *   already exists"}` for a second add.
 *
 * A pure request → response function, like `FakeMattermost`, so a test plugs
 * it into its `guardedFetch` mock.
 *
 * https://docs.gitlab.com/api/users/, https://docs.gitlab.com/api/user_moderation/,
 * https://docs.gitlab.com/api/group_members/, https://docs.gitlab.com/api/rest/
 */
export interface FakeGitLabRequest {
  method: string;
  url: string;
  headers: Record<string, string>;
  body: unknown;
}

export interface FakeGitLabResponse {
  status: number;
  body: unknown;
  headers?: Record<string, string>;
}

export type FakeGitLabState =
  | 'active'
  | 'blocked'
  | 'deactivated'
  | 'ldap_blocked'
  | 'banned'
  | 'blocked_pending_approval';

export interface FakeGitLabUser {
  id: number;
  username: string;
  name: string;
  email: string;
  state: FakeGitLabState;
  note: string | null;
  bot: boolean;
  is_admin: boolean;
  external: boolean;
  /** Never returned. */
  password: string;
}

export interface FakeGitLabGroup {
  id: number;
  name: string;
  path: string;
  full_name: string;
  full_path: string;
  description: string;
}

const MAX_PER_PAGE = 100;
const VALID_ACCESS_LEVELS = new Set([10, 15, 20, 25, 30, 40, 50]);

const message = (status: number, text: unknown): FakeGitLabResponse => ({ status, body: { message: text } });

export class FakeGitLab {
  readonly users = new Map<number, FakeGitLabUser>();
  readonly groups = new Map<number, FakeGitLabGroup>();
  /** group id → user id → access level */
  readonly members = new Map<number, Map<number, number>>();
  readonly requests: FakeGitLabRequest[] = [];
  readonly token: string;
  readonly origin: string;
  /** The next N requests are answered `429` with `Retry-After: 1`. */
  throttleNext = 0;
  private nextId = 1;

  constructor(token = 'test-token', origin = 'https://gitlab.example.test') {
    this.token = token;
    this.origin = origin;
  }

  seedUser(user: Partial<FakeGitLabUser> & { username: string }): FakeGitLabUser {
    const record: FakeGitLabUser = {
      id: this.nextId++,
      name: user.username,
      email: `${user.username}@example.test`,
      state: 'active',
      note: null,
      bot: false,
      is_admin: false,
      external: false,
      password: 'seeded-password',
      ...user,
    };
    this.users.set(record.id, record);
    return record;
  }

  seedGroup(path: string, name = path): FakeGitLabGroup {
    const group = { id: this.nextId++, name, path, full_name: name, full_path: path, description: '' };
    this.groups.set(group.id, group);
    this.members.set(group.id, new Map());
    return group;
  }

  /** A user as an administrator's API answer shows it. */
  private present(user: FakeGitLabUser): Record<string, unknown> {
    const { password: _password, ...shown } = user;
    return { ...shown, locked: false, web_url: `${this.origin}/${user.username}` };
  }

  private link(url: URL, params: Record<string, string>): Record<string, string> {
    const next = new URL(url.toString());
    for (const [key, value] of Object.entries(params)) next.searchParams.set(key, value);
    return { link: `<${next.toString()}>; rel="next"` };
  }

  /** Offset paging, with a `Link` to the next page while there is one. */
  private offsetPage<T>(url: URL, all: T[]): FakeGitLabResponse {
    const page = Math.max(1, Number(url.searchParams.get('page') ?? '1'));
    const perPage = Math.min(Number(url.searchParams.get('per_page') ?? '20'), MAX_PER_PAGE);
    const items = all.slice((page - 1) * perPage, page * perPage);
    const more = page * perPage < all.length;
    return {
      status: 200,
      body: items,
      headers: {
        'x-page': String(page),
        'x-per-page': String(perPage),
        ...(more ? this.link(url, { page: String(page + 1), per_page: String(perPage) }) : {}),
      },
    };
  }

  /** Keyset paging by id: the `Link` carries `id_after` while a page is full. */
  private keysetPage(url: URL, all: FakeGitLabUser[]): FakeGitLabResponse {
    if (url.searchParams.get('order_by') !== 'id' || url.searchParams.get('sort') !== 'asc') {
      return message(405, 'This endpoint does not support keyset pagination with these parameters');
    }
    const perPage = Math.min(Number(url.searchParams.get('per_page') ?? '20'), MAX_PER_PAGE);
    const after = Number(url.searchParams.get('id_after') ?? '0');
    const items = all.filter((u) => u.id > after).sort((a, b) => a.id - b.id).slice(0, perPage);
    const last = items.at(-1);
    return {
      status: 200,
      body: items.map((u) => this.present(u)),
      headers: items.length === perPage && last ? this.link(url, { id_after: String(last.id) }) : {},
    };
  }

  private taken(field: 'username' | 'email', value: unknown, except?: number): boolean {
    if (typeof value !== 'string') return false;
    return [...this.users.values()].some(
      (u) => u.id !== except && u[field].toLowerCase() === value.toLowerCase(),
    );
  }

  handle(request: FakeGitLabRequest): FakeGitLabResponse {
    this.requests.push(request);
    if (this.throttleNext > 0) {
      this.throttleNext -= 1;
      return { ...message(429, 'Retry later'), headers: { 'retry-after': '1' } };
    }
    if (request.headers['private-token'] !== this.token) return message(401, '401 Unauthorized');

    const url = new URL(request.url);
    if (url.origin !== this.origin) return message(404, '404 Not Found');
    const path = url.pathname.replace(/^\/api\/v4/, '');
    const body = (request.body ?? {}) as Record<string, unknown>;
    const { method } = request;

    if (method === 'GET' && path === '/users') {
      let all = [...this.users.values()];
      const username = url.searchParams.get('username');
      if (username !== null) all = all.filter((u) => u.username.toLowerCase() === username.toLowerCase());
      if (url.searchParams.get('humans') === 'true') all = all.filter((u) => !u.bot);
      if (url.searchParams.get('pagination') === 'keyset') return this.keysetPage(url, all);
      return this.offsetPage(url, all.sort((a, b) => a.id - b.id).map((u) => this.present(u)));
    }

    if (method === 'POST' && path === '/users') {
      for (const required of ['username', 'name', 'email'] as const) {
        if (typeof body[required] !== 'string' || body[required] === '') {
          return { status: 400, body: { error: `${required} is missing` } };
        }
      }
      if (body.password === undefined && body.reset_password !== true && body.force_random_password !== true) {
        return { status: 400, body: { error: 'password, reset_password, force_random_password are missing, exactly one parameter must be provided' } };
      }
      if (this.taken('email', body.email)) return message(409, 'Email has already been taken');
      if (this.taken('username', body.username)) return message(409, 'Username has already been taken');
      if (typeof body.password === 'string' && body.password.length < 8) {
        return message(400, { password: ['is too short (minimum is 8 characters)'] });
      }
      const user = this.seedUser({
        username: body.username as string,
        name: body.name as string,
        email: body.email as string,
        note: typeof body.note === 'string' ? body.note : null,
        password: typeof body.password === 'string' ? body.password : 'random',
      });
      return { status: 201, body: this.present(user) };
    }

    const one = /^\/users\/(\d+)(\/block|\/unblock)?$/.exec(path);
    if (one) {
      const user = this.users.get(Number(one[1]));
      if (!user) return message(404, '404 User Not Found');
      if (method === 'GET' && one[2] === undefined) return { status: 200, body: this.present(user) };
      if (method === 'PUT' && one[2] === undefined) {
        if (this.taken('username', body.username, user.id)) return message(409, 'Username has already been taken');
        if (typeof body.email === 'string' && body.email.toLowerCase() !== user.email.toLowerCase()) {
          // Only an already-added secondary address may become primary, and
          // this fake keeps none.
          return message(400, { email: ['must be a confirmed secondary email'] });
        }
        for (const key of ['username', 'name', 'note'] as const) {
          if (typeof body[key] === 'string') user[key] = body[key];
        }
        return { status: 200, body: this.present(user) };
      }
      if (method === 'POST' && one[2] === '/block') {
        if (user.state === 'ldap_blocked') return message(403, '403 Forbidden - LDAP blocked users cannot be modified by the API');
        if (user.state !== 'blocked') user.state = 'blocked';
        return { status: 201, body: true };
      }
      if (method === 'POST' && one[2] === '/unblock') {
        if (user.state === 'ldap_blocked') return message(403, '403 Forbidden - LDAP blocked users cannot be unblocked by the API');
        if (user.state === 'deactivated') return message(403, '403 Forbidden - Deactivated users cannot be unblocked by the API');
        user.state = 'active';
        return { status: 201, body: true };
      }
    }

    if (method === 'GET' && path === '/groups') {
      return this.offsetPage(url, [...this.groups.values()].sort((a, b) => a.id - b.id));
    }

    const group = /^\/groups\/(\d+)\/members(?:\/(\d+))?$/.exec(path);
    if (group) {
      const groupId = Number(group[1]);
      const members = this.members.get(groupId);
      if (!members) return message(404, '404 Group Not Found');
      const memberObject = (userId: number, level: number) => {
        const user = this.users.get(userId);
        return { id: userId, username: user?.username, name: user?.name, state: user?.state, access_level: level };
      };
      if (method === 'GET' && group[2] === undefined) {
        return this.offsetPage(url, [...members.entries()].map(([userId, level]) => memberObject(userId, level)));
      }
      if (method === 'POST' && group[2] === undefined) {
        const userId = Number(body.user_id);
        const level = Number(body.access_level);
        if (!VALID_ACCESS_LEVELS.has(level)) return { status: 400, body: { error: 'access_level does not have a valid value' } };
        if (!this.users.has(userId)) return message(404, '404 User Not Found');
        if (members.has(userId)) return message(409, 'Member already exists');
        members.set(userId, level);
        return { status: 201, body: memberObject(userId, level) };
      }
      if (method === 'DELETE' && group[2] !== undefined) {
        const userId = Number(group[2]);
        if (!members.has(userId)) return message(404, '404 Member Not Found');
        members.delete(userId);
        return { status: 204, body: null };
      }
    }

    return message(404, '404 Not Found');
  }
}
