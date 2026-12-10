import { describe, expect, it } from 'vitest';
import { SECRET_PLACEHOLDER, UPSTREAM_PLACEHOLDER, caddySnippet, nginxSnippet, traefikSnippet } from './proxy-snippets.js';

const PREFIX = '/api/forward-auth/11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222';
const input = {
  slug: 'wiki',
  externalUrl: 'https://wiki.example.com',
  syntraUrl: 'https://idm.example.com',
  pathPrefix: PREFIX,
  verifyUrl: `https://idm.example.com${PREFIX}/verify`,
  verifyRedirectUrl: `https://idm.example.com${PREFIX}/verify/redirect`,
  secretHeader: 'X-Syntra-Proxy-Secret',
  userHeader: 'Remote-User',
  emailHeader: 'Remote-Email',
  nameHeader: 'X-Display-Name',
  groupsHeader: 'Remote-Groups',
};

describe('nginx', () => {
  it('checks every request with the secret and passes the identity headers on', () => {
    const text = nginxSnippet({ ...input, secret: 'sps_abc' });
    expect(text).toContain(`proxy_pass ${input.verifyUrl};`);
    expect(text).toContain('proxy_set_header X-Syntra-Proxy-Secret "sps_abc";');
    expect(text).toContain('proxy_set_header X-Forwarded-Host $http_host;');
    expect(text).toContain('proxy_set_header X-Forwarded-Uri $request_uri;');
    expect(text).toContain('error_page 401 =302 $syntra_signin;');
    expect(text).toContain('auth_request_set $syntra_x_display_name $upstream_http_x_display_name;');
    expect(text).toContain('proxy_set_header X-Display-Name $syntra_x_display_name;');
    expect(text).toContain(`location ${PREFIX}/ {`);
    expect(text).toContain('proxy_ssl_server_name on;');
    expect(text).toContain(`proxy_pass ${UPSTREAM_PLACEHOLDER};`);
  });

  it('leaves a placeholder for a secret it does not have, and no SNI line for http', () => {
    const text = nginxSnippet({ ...input, syntraUrl: 'http://syntra:3000', verifyUrl: `http://syntra:3000${PREFIX}/verify` });
    expect(text).toContain(`"${SECRET_PLACEHOLDER}"`);
    expect(text).not.toContain('proxy_ssl_server_name');
  });

  it('passes Syntra’s redirects on unchanged from the sign-in path', () => {
    // nginx 1.31 rewrote `https://idm…/api/forward-auth/…/authorize` to the
    // application's host by default, and the sign-in looped there.
    const block = nginxSnippet(input).match(new RegExp(`location ${PREFIX}/ \\{([^}]*)\\}`))![1]!;
    expect(block).toContain('proxy_redirect off;');
  });
});

describe('Traefik', () => {
  it('adds the secret before the check and removes it after', () => {
    const text = traefikSnippet({ ...input, secret: 'sps_abc' });
    expect(text).toContain('X-Syntra-Proxy-Secret: "sps_abc"');
    expect(text).toContain('X-Syntra-Proxy-Secret: ""');
    expect(text).toContain(`address: "${input.verifyRedirectUrl}"`);
    expect(text).toContain('middlewares: [syntra-wiki-secret, syntra-wiki-auth, syntra-wiki-strip]');
    expect(text).toContain('- "X-Display-Name"');
    // Removed after the check, so a client cannot send its own in CGI spelling.
    expect(text).toContain('Remote_User: ""');
    expect(text).toContain('X_Display_Name: ""');
    expect(text).toContain(`rule: "Host(\`wiki.example.com\`) && PathPrefix(\`${PREFIX}/\`)"`);
  });
});

describe('Caddy', () => {
  it('routes the prefix to Syntra and checks everything else', () => {
    const text = caddySnippet({ ...input, secret: 'sps_abc' });
    expect(text.startsWith('https://wiki.example.com {')).toBe(true);
    expect(text).toContain(`handle ${PREFIX}/* {`);
    expect(text).toContain(`uri ${PREFIX}/verify/redirect`);
    expect(text).toContain('header_up X-Syntra-Proxy-Secret "sps_abc"');
    expect(text).toContain('copy_headers Remote-User Remote-Email X-Display-Name Remote-Groups');
    expect(text).toContain('request_header -Remote_User');
    expect(text).toContain('request_header -X_Display_Name');
  });
});
