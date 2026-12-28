import { Injectable } from '@nestjs/common';

export type OAuthProviderSlug = 'google' | 'microsoft';

export interface OAuthProfile {
  providerAccountId: string;
  email: string;
  emailVerified: boolean;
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
    if (!user.sub || !user.email) {
      throw new Error('Google userinfo missing sub or email');
    }
    return {
      providerAccountId: user.sub,
      email: user.email,
      emailVerified: Boolean(user.email_verified),
      name: user.name?.trim() || user.email.split('@')[0],
    };
  }
}

export class MicrosoftOAuthAdapter implements OAuthProviderAdapter {
  readonly provider = 'microsoft' as const;

  constructor(private readonly env: NodeJS.ProcessEnv = process.env) {}

  private getCredentials() {
    const clientId = this.env.OAUTH_MICROSOFT_CLIENT_ID?.trim();
    const clientSecret = this.env.OAUTH_MICROSOFT_CLIENT_SECRET?.trim();
    const tenant = this.env.OAUTH_MICROSOFT_TENANT?.trim() || 'common';
    return { clientId, clientSecret, tenant };
  }

  isConfigured(): boolean {
    const { clientId, clientSecret } = this.getCredentials();
    return Boolean(clientId && clientSecret);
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
    const { clientId, clientSecret, tenant } = this.getCredentials();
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
    const tokens = (await tokenRes.json()) as { access_token?: string; id_token?: string };
    const idClaims = tokens.id_token ? decodeJwtPayload(tokens.id_token) : {};

    let userInfo: Record<string, unknown> = {};
    if (tokens.access_token) {
      const userRes = await fetch('https://graph.microsoft.com/oidc/userinfo', {
        headers: { Authorization: `Bearer ${tokens.access_token}` },
      });
      if (userRes.ok) {
        userInfo = (await userRes.json()) as Record<string, unknown>;
      }
    }

    const sub = (userInfo.sub ?? idClaims.sub) as string | undefined;
    const email = ((userInfo.email ?? idClaims.email ?? idClaims.preferred_username) as string | undefined)?.trim();
    const name = ((userInfo.name ?? idClaims.name) as string | undefined)?.trim();
    const explicitVerified = userInfo.email_verified ?? idClaims.email_verified ?? idClaims.xms_edov;
    const emailVerified = explicitVerified === undefined ? Boolean(email) : Boolean(explicitVerified);

    if (!sub || !email) {
      throw new Error('Microsoft profile missing sub or email');
    }

    return {
      providerAccountId: sub,
      email,
      emailVerified,
      name: name || email.split('@')[0],
    };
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
