import type { ProxyConfigResponse } from '@syntra/contracts';

/**
 * Reverse-proxy configuration for a Proxy (forward-auth) application, for the
 * administrator to copy. Built from the saved settings, so a header renamed in
 * the console is renamed here too. docs/guides/forward-auth.md explains each
 * line; keep the two in step.
 */

export type ProxyKind = 'nginx' | 'traefik' | 'caddy';
export const PROXY_KINDS: readonly ProxyKind[] = ['nginx', 'traefik', 'caddy'];

/** Left for the administrator to fill in. */
export const UPSTREAM_PLACEHOLDER = '<application address>';
export const SECRET_PLACEHOLDER = '<proxy secret>';

export type SnippetInput = Pick<
  ProxyConfigResponse,
  | 'externalUrl'
  | 'syntraUrl'
  | 'pathPrefix'
  | 'verifyUrl'
  | 'verifyRedirectUrl'
  | 'secretHeader'
  | 'userHeader'
  | 'emailHeader'
  | 'nameHeader'
  | 'groupsHeader'
> & {
  /** The application's slug, for names in the Traefik configuration. */
  slug: string;
  /** The proxy secret when it has just been issued; a placeholder otherwise. */
  secret?: string | null | undefined;
};

const identityHeaders = (input: SnippetInput) => [
  input.userHeader,
  input.emailHeader,
  input.nameHeader,
  input.groupsHeader,
];

/**
 * `Remote_User` for `Remote-User`. An application that reads headers as CGI
 * variables (PHP, Python WSGI, Ruby Rack) sees both as `HTTP_REMOTE_USER`, so
 * a client could send its own under the underscore spelling. nginx drops
 * headers with underscores by default; Traefik and Caddy pass them on, and
 * their configuration here removes them.
 */
const underscoreForms = (input: SnippetInput) =>
  identityHeaders(input)
    .filter((header) => header.includes('-'))
    .map((header) => header.replace(/-/g, '_'));

/** nginx exposes response header `Remote-User` as `$upstream_http_remote_user`. */
const nginxVariable = (header: string) => header.toLowerCase().replace(/-/g, '_');

/** A double-quoted string for nginx, Traefik YAML or a Caddyfile. */
const quoted = (value: string) => `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;

export function nginxSnippet(input: SnippetInput): string {
  const secret = input.secret ?? SECRET_PLACEHOLDER;
  // nginx sends no SNI to an https upstream unless told to.
  const sni = input.syntraUrl.startsWith('https:') ? ['    proxy_ssl_server_name on;'] : [];
  const headers = identityHeaders(input);
  const blocks = [
    [
      `# In the server block for ${new URL(input.externalUrl).host}.`,
      'location = /_syntra_verify {',
      '    internal;',
      `    proxy_pass ${input.verifyUrl};`,
      ...sni,
      '    proxy_pass_request_body off;',
      '    proxy_set_header Content-Length "";',
      `    proxy_set_header ${input.secretHeader} ${quoted(secret)};`,
      '    proxy_set_header X-Forwarded-Host $http_host;',
      '    proxy_set_header X-Forwarded-Uri $request_uri;',
      '    proxy_set_header X-Forwarded-Method $request_method;',
      '}',
    ],
    // `proxy_redirect off`: Syntra's redirects to its own `…/authorize` share
    // this location's path, and nginx's default rewrite would point them at
    // the application's host, where the sign-in loops.
    [`location ${input.pathPrefix}/ {`, `    proxy_pass ${input.syntraUrl};`, '    proxy_redirect off;', ...sni, '}'],
    [
      'location / {',
      '    auth_request /_syntra_verify;',
      '    auth_request_set $syntra_signin $upstream_http_location;',
      '    error_page 401 =302 $syntra_signin;',
      ...headers.map(
        (header) => `    auth_request_set $syntra_${nginxVariable(header)} $upstream_http_${nginxVariable(header)};`,
      ),
      ...headers.map((header) => `    proxy_set_header ${header} $syntra_${nginxVariable(header)};`),
      `    proxy_pass ${UPSTREAM_PLACEHOLDER};`,
      '}',
    ],
  ];
  return `${blocks.map((block) => block.join('\n')).join('\n\n')}\n`;
}

export function traefikSnippet(input: SnippetInput): string {
  const secret = input.secret ?? SECRET_PLACEHOLDER;
  const name = `syntra-${input.slug}`;
  const host = new URL(input.externalUrl).hostname;
  return [
    '# Traefik dynamic configuration (file provider).',
    'http:',
    '  middlewares:',
    `    ${name}-secret:`,
    '      headers:',
    '        customRequestHeaders:',
    `          ${input.secretHeader}: ${quoted(secret)}`,
    `    ${name}-auth:`,
    '      forwardAuth:',
    `        address: ${quoted(input.verifyRedirectUrl)}`,
    '        authResponseHeaders:',
    ...identityHeaders(input).map((header) => `          - ${quoted(header)}`),
    `    ${name}-strip:`,
    '      headers:',
    '        customRequestHeaders:',
    `          ${input.secretHeader}: ""`,
    ...underscoreForms(input).map((header) => `          ${header}: ""`),
    '  routers:',
    `    ${input.slug}:`,
    `      rule: ${quoted(`Host(\`${host}\`)`)}`,
    `      middlewares: [${name}-secret, ${name}-auth, ${name}-strip]`,
    `      service: ${input.slug}`,
    `    ${name}:`,
    `      rule: ${quoted(`Host(\`${host}\`) && PathPrefix(\`${input.pathPrefix}/\`)`)}`,
    `      service: ${name}`,
    '  services:',
    `    ${input.slug}:`,
    '      loadBalancer:',
    '        servers:',
    `          - url: ${quoted(UPSTREAM_PLACEHOLDER)}`,
    `    ${name}:`,
    '      loadBalancer:',
    '        passHostHeader: false',
    '        servers:',
    `          - url: ${quoted(input.syntraUrl)}`,
    '',
  ].join('\n');
}

export function caddySnippet(input: SnippetInput): string {
  const secret = input.secret ?? SECRET_PLACEHOLDER;
  return [
    `${input.externalUrl} {`,
    `\thandle ${input.pathPrefix}/* {`,
    `\t\treverse_proxy ${input.syntraUrl} {`,
    '\t\t\theader_up Host {upstream_hostport}',
    '\t\t}',
    '\t}',
    '\thandle {',
    ...underscoreForms(input).map((header) => `\t\trequest_header -${header}`),
    `\t\tforward_auth ${input.syntraUrl} {`,
    `\t\t\turi ${input.pathPrefix}/verify/redirect`,
    '\t\t\theader_up Host {upstream_hostport}',
    `\t\t\theader_up ${input.secretHeader} ${quoted(secret)}`,
    `\t\t\tcopy_headers ${identityHeaders(input).join(' ')}`,
    '\t\t}',
    `\t\treverse_proxy ${UPSTREAM_PLACEHOLDER}`,
    '\t}',
    '}',
    '',
  ].join('\n');
}

export function proxySnippet(kind: ProxyKind, input: SnippetInput): string {
  if (kind === 'nginx') return nginxSnippet(input);
  if (kind === 'traefik') return traefikSnippet(input);
  return caddySnippet(input);
}
