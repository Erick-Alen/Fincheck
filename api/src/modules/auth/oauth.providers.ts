import { Injectable, Logger } from '@nestjs/common';
import { normalizeEmail } from 'src/shared/email';

export type OAuthProviderSlug = 'google' | 'microsoft';

export const MICROSOFT_CONSUMER_TENANT_ID = '9188040d-6c67-4c5b-b112-36a304b66dad';

export type MicrosoftClaimsRejectionReason = 'aud' | 'iss' | 'tid' | 'exp' | 'missing_sub';

export class MicrosoftClaimsError extends Error {
  constructor(
    public readonly reason: MicrosoftClaimsRejectionReason,
    message: string,
  ) {
    super(message);
    this.name = 'MicrosoftClaimsError';
  }
}

export interface OAuthProfile {
  providerAccountId: string;
  verifiedEmail: string | null;
  name: string;
}

export interface OAuthAuthorizationParams {
  state: string;
  codeChallenge: string;
  redirectUri: string;
}

export interface OAuthExchangeParams {
  code: string;
  codeVerifier: string;
  redirectUri: string;
}

export interface OAuthProviderAdapter {
  readonly provider: OAuthProviderSlug;
  isConfigured(): boolean;
  buildAuthorizationUrl(params: OAuthAuthorizationParams): string;
  exchangeCode(params: OAuthExchangeParams): Promise<OAuthProfile>;
}

export interface MicrosoftIdTokenConfig {
  clientId: string;
  allowedTenantIds: ReadonlySet<string>;
  nowMs?: number;
}

export function resolveMicrosoftAllowedTenantIds(tenantRaw?: string, allowlistRaw?: string): Set<string> {
  const tenant = (tenantRaw?.trim() || 'consumers').toLowerCase();
  const allowlist = (allowlistRaw ?? '')
    .split(',')
    .map(entry => entry.trim().toLowerCase())
    .filter(entry => entry.length > 0);
  const allowlistSet = new Set(allowlist);

  if (tenant === 'common' || tenant === 'organizations') {
    return allowlistSet;
  }

  const baseTenant = tenant === 'consumers' ? MICROSOFT_CONSUMER_TENANT_ID : tenant;
  if (allowlistSet.size > 0) {
    return allowlistSet.has(baseTenant) ? new Set([baseTenant]) : new Set();
  }
  return new Set([baseTenant]);
}

export function parseMicrosoftIdToken(
  claims: Record<string, unknown>,
  config: MicrosoftIdTokenConfig,
): OAuthProfile {
  const sub = typeof claims.sub === 'string' ? claims.sub.trim() : '';
  if (!sub) {
    throw new MicrosoftClaimsError('missing_sub', 'Microsoft ID token missing sub');
  }

  if (claims.aud !== config.clientId) {
    throw new MicrosoftClaimsError('aud', 'Microsoft ID token aud does not match client ID');
  }

  const tid = typeof claims.tid === 'string' ? claims.tid.trim() : '';
  if (!tid || !config.allowedTenantIds.has(tid.toLowerCase())) {
    throw new MicrosoftClaimsError('tid', 'Microsoft ID token tid is not allowed');
  }

  const expectedIss = `https://login.microsoftonline.com/${tid}/v2.0`;
  if (typeof claims.iss !== 'string' || claims.iss !== expectedIss) {
    throw new MicrosoftClaimsError('iss', 'Microsoft ID token iss does not match tid');
  }

  const nowMs = config.nowMs ?? Date.now();
  if (typeof claims.exp !== 'number' || !Number.isFinite(claims.exp) || claims.exp * 1000 <= nowMs) {
    throw new MicrosoftClaimsError('exp', 'Microsoft ID token is expired');
  }

  const rawEmail = typeof claims.email === 'string' ? claims.email.trim() : '';
  const verifiedEmail = rawEmail.length > 0 && claims.xms_edov === true ? normalizeEmail(rawEmail) : null;
  const rawName = typeof claims.name === 'string' ? claims.name.trim() : '';

  return {
    providerAccountId: sub,
    verifiedEmail,
    name: rawName || (verifiedEmail ? verifiedEmail.split('@')[0] : 'Microsoft User'),
  };
}

function decodeJwtPayload(token: string): Record<string, unknown> {
  const parts = token.split('.');
  if (parts.length < 2) return {};
  try {
    return JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8')) as Record<string, unknown>;
  } catch {
    return {};
  }
}

export class GoogleOAuthAdapter implements OAuthProviderAdapter {
  readonly provider = 'google' as const;

  constructor(private readonly env: NodeJS.ProcessEnv = process.env) {}

  private getCredentials() {
    const clientId = this.env.OAUTH_GOOGLE_CLIENT_ID?.trim();
    const clientSecret = this.env.OAUTH_GOOGLE_CLIENT_SECRET?.trim();
    return { clientId, clientSecret };
  }

  isConfigured(): boolean {
    const { clientId, clientSecret } = this.getCredentials();
    return Boolean(clientId && clientSecret);
  }

  buildAuthorizationUrl(params: OAuthAuthorizationParams): string {
    const { clientId } = this.getCredentials();
    const url = new URL('https://accounts.google.com/o/oauth2/v2/auth');
    url.searchParams.set('client_id', clientId ?? '');
    url.searchParams.set('redirect_uri', params.redirectUri);
    url.searchParams.set('response_type', 'code');
    url.searchParams.set('scope', 'openid email profile');
    url.searchParams.set('state', params.state);
    url.searchParams.set('code_challenge', params.codeChallenge);
    url.searchParams.set('code_challenge_method', 'S256');
    url.searchParams.set('prompt', 'select_account');
    return url.toString();
  }

  async exchangeCode(params: OAuthExchangeParams): Promise<OAuthProfile> {
    const { clientId, clientSecret } = this.getCredentials();
    const tokenRes = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code: params.code,
        client_id: clientId ?? '',
        client_secret: clientSecret ?? '',
        redirect_uri: params.redirectUri,
        code_verifier: params.codeVerifier,
      }),
    });
    if (!tokenRes.ok) {
      throw new Error(`Google token exchange failed with ${tokenRes.status}`);
    }
    const tokens = (await tokenRes.json()) as { access_token?: string };
    if (!tokens.access_token) {
      throw new Error('Google token response missing access_token');
    }

    const userRes = await fetch('https://openidconnect.googleapis.com/v1/userinfo', {
      headers: { Authorization: `Bearer ${tokens.access_token}` },
    });
    if (!userRes.ok) {
      throw new Error(`Google userinfo failed with ${userRes.status}`);
    }
    const user = (await userRes.json()) as {
      sub?: string;
      email?: string;
      email_verified?: boolean;
      name?: string;
    };
    if (!user.sub) {
      throw new Error('Google userinfo missing sub');
    }
    const verifiedEmail =
      user.email_verified === true && typeof user.email === 'string' && user.email.trim().length > 0
        ? normalizeEmail(user.email)
        : null;
    return {
      providerAccountId: user.sub,
      verifiedEmail,
      name: user.name?.trim() || (verifiedEmail ? verifiedEmail.split('@')[0] : 'Google User'),
    };
  }
}

export class MicrosoftOAuthAdapter implements OAuthProviderAdapter {
  readonly provider = 'microsoft' as const;
  private readonly logger = new Logger(MicrosoftOAuthAdapter.name);

  constructor(private readonly env: NodeJS.ProcessEnv = process.env) {
    const { clientId, clientSecret, tenant, allowedTenantIds } = this.getCredentials();
    if (clientId && clientSecret && allowedTenantIds.size === 0) {
      this.logger.warn(
        JSON.stringify({
          event: 'oauth_microsoft_disabled_missing_allowlist',
          tenant,
        }),
      );
    }
  }

  private getCredentials() {
    const clientId = this.env.OAUTH_MICROSOFT_CLIENT_ID?.trim();
    const clientSecret = this.env.OAUTH_MICROSOFT_CLIENT_SECRET?.trim();
    const tenant = this.env.OAUTH_MICROSOFT_TENANT?.trim() || 'consumers';
    const allowedTenantIds = resolveMicrosoftAllowedTenantIds(
      tenant,
      this.env.OAUTH_MICROSOFT_ALLOWED_TENANT_IDS,
    );
    return { clientId, clientSecret, tenant, allowedTenantIds };
  }

  isConfigured(): boolean {
    const { clientId, clientSecret, allowedTenantIds } = this.getCredentials();
    return Boolean(clientId && clientSecret && allowedTenantIds.size > 0);
  }

  buildAuthorizationUrl(params: OAuthAuthorizationParams): string {
    const { clientId, tenant } = this.getCredentials();
    const url = new URL(`https://login.microsoftonline.com/${encodeURIComponent(tenant)}/oauth2/v2.0/authorize`);
    url.searchParams.set('client_id', clientId ?? '');
    url.searchParams.set('redirect_uri', params.redirectUri);
    url.searchParams.set('response_type', 'code');
    url.searchParams.set('response_mode', 'query');
    url.searchParams.set('scope', 'openid email profile');
    url.searchParams.set('state', params.state);
    url.searchParams.set('code_challenge', params.codeChallenge);
    url.searchParams.set('code_challenge_method', 'S256');
    url.searchParams.set('prompt', 'select_account');
    return url.toString();
  }

  async exchangeCode(params: OAuthExchangeParams): Promise<OAuthProfile> {
    const { clientId, clientSecret, tenant, allowedTenantIds } = this.getCredentials();
    const tokenRes = await fetch(
      `https://login.microsoftonline.com/${encodeURIComponent(tenant)}/oauth2/v2.0/token`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'authorization_code',
          code: params.code,
          client_id: clientId ?? '',
          client_secret: clientSecret ?? '',
          redirect_uri: params.redirectUri,
          code_verifier: params.codeVerifier,
        }),
      },
    );
    if (!tokenRes.ok) {
      const errText = await tokenRes.text().catch(() => '');
      let errCode = '';
      try {
        const parsed = JSON.parse(errText) as { error?: string; error_description?: string };
        errCode = [parsed.error, parsed.error_description?.split('\n')[0]].filter(Boolean).join(': ');
      } catch {
        errCode = errText.slice(0, 160);
      }
      throw new Error(`Microsoft token exchange failed with ${tokenRes.status}${errCode ? ` (${errCode})` : ''}`);
    }
    const tokens = (await tokenRes.json()) as { id_token?: string };
    if (!tokens.id_token) {
      throw new Error('Microsoft token response missing id_token');
    }

    const idClaims = decodeJwtPayload(tokens.id_token);
    return parseMicrosoftIdToken(idClaims, {
      clientId: clientId ?? '',
      allowedTenantIds,
    });
  }
}

@Injectable()
export class OAuthProviderRegistry {
  private readonly adapters: ReadonlyMap<OAuthProviderSlug, OAuthProviderAdapter>;

  constructor(adapters?: OAuthProviderAdapter[]) {
    const resolved = adapters ?? [
      new GoogleOAuthAdapter(process.env),
      new MicrosoftOAuthAdapter(process.env),
    ];
    this.adapters = new Map(resolved.map(adapter => [adapter.provider, adapter]));
  }

  get(provider: string): OAuthProviderAdapter | undefined {
    return this.adapters.get(provider as OAuthProviderSlug);
  }

  enabledProviders(): OAuthProviderSlug[] {
    return [...this.adapters.values()]
      .filter(adapter => adapter.isConfigured())
      .map(adapter => adapter.provider);
  }
}
