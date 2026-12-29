import { describe, expect, it } from 'vitest';
import {
  MICROSOFT_CONSUMER_TENANT_ID,
  MicrosoftClaimsError,
  parseMicrosoftIdToken,
  resolveMicrosoftAllowedTenantIds,
} from './oauth.providers';

describe('Microsoft ID token parsing (parseMicrosoftIdToken)', () => {
  const clientId = 'ms-client-id';
  const nowMs = Date.UTC(2026, 11, 29, 12, 0, 0);
  const futureExp = Math.floor(nowMs / 1000) + 600;
  const consumerAllowed = resolveMicrosoftAllowedTenantIds('consumers');

  function baseClaims(overrides: Record<string, unknown> = {}): Record<string, unknown> {
    return {
      sub: 'ms-sub-123',
      tid: MICROSOFT_CONSUMER_TENANT_ID,
      iss: `https://login.microsoftonline.com/${MICROSOFT_CONSUMER_TENANT_ID}/v2.0`,
      aud: clientId,
      exp: futureExp,
      name: 'Erick Live',
      ...overrides,
    };
  }

  it('derives verifiedEmail only from email plus xms_edov true', () => {
    const verified = parseMicrosoftIdToken(
      baseClaims({ email: '  Erick@Live.com ', xms_edov: true }),
      { clientId, allowedTenantIds: consumerAllowed, nowMs },
    );
    expect(verified).toEqual({
      providerAccountId: 'ms-sub-123',
      verifiedEmail: 'erick@live.com',
      name: 'Erick Live',
    });

    // xms_edov absent, false, string 'true', or number 1 -> null
    for (const invalidEdov of [undefined, false, 'true', 1, null]) {
      const claims = baseClaims({ email: 'erick@live.com' });
      if (invalidEdov !== undefined) {
        claims.xms_edov = invalidEdov;
      }
      const profile = parseMicrosoftIdToken(claims, { clientId, allowedTenantIds: consumerAllowed, nowMs });
      expect(profile.verifiedEmail).toBeNull();
    }

    // email absent + preferred_username present + xms_edov: true -> null, never reads preferred_username/upn/unique_name
    const noEmail = parseMicrosoftIdToken(
      baseClaims({
        preferred_username: 'victim@x.com',
        upn: 'victim@x.com',
        unique_name: 'victim@x.com',
        xms_edov: true,
      }),
      { clientId, allowedTenantIds: consumerAllowed, nowMs },
    );
    expect(noEmail.verifiedEmail).toBeNull();
    expect(JSON.stringify(noEmail)).not.toContain('victim@x.com');

    // email_verified: true without xms_edov -> null
    const onlyEmailVerified = parseMicrosoftIdToken(
      baseClaims({ email: 'erick@live.com', email_verified: true }),
      { clientId, allowedTenantIds: consumerAllowed, nowMs },
    );
    expect(onlyEmailVerified.verifiedEmail).toBeNull();
  });

  it('rejects audience, issuer, tenant, expiry, and subject violations', () => {
    function expectReason(claims: Record<string, unknown>, allowedTenantIds: ReadonlySet<string>, reason: string) {
      let caught: unknown;
      try {
        parseMicrosoftIdToken(claims, { clientId, allowedTenantIds, nowMs });
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(MicrosoftClaimsError);
      expect((caught as MicrosoftClaimsError).reason).toBe(reason);
    }

    // aud != client
    expectReason(baseClaims({ aud: 'other-client' }), consumerAllowed, 'aud');

    // iss with different tenant GUID than tid
    expectReason(
      baseClaims({ iss: 'https://login.microsoftonline.com/11111111-1111-1111-1111-111111111111/v2.0' }),
      consumerAllowed,
      'iss',
    );

    // tid of an Entra tenant while tenant = consumers
    const guidA = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
    const guidB = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
    expectReason(
      baseClaims({ tid: guidA, iss: `https://login.microsoftonline.com/${guidA}/v2.0` }),
      consumerAllowed,
      'tid',
    );

    // expired exp
    expectReason(baseClaims({ exp: Math.floor(nowMs / 1000) - 1 }), consumerAllowed, 'exp');

    // missing sub
    expectReason(baseClaims({ sub: undefined }), consumerAllowed, 'missing_sub');

    // tenant = guid-A -> guid-A passes, guid-B throws
    const singleTenantAllowed = resolveMicrosoftAllowedTenantIds(guidA);
    const okA = parseMicrosoftIdToken(
      baseClaims({ tid: guidA, iss: `https://login.microsoftonline.com/${guidA}/v2.0`, email: 'a@corp.test', xms_edov: true }),
      { clientId, allowedTenantIds: singleTenantAllowed, nowMs },
    );
    expect(okA.verifiedEmail).toBe('a@corp.test');
    expectReason(
      baseClaims({ tid: guidB, iss: `https://login.microsoftonline.com/${guidB}/v2.0` }),
      singleTenantAllowed,
      'tid',
    );

    // tenant = common + allowlist guid-A,guid-B -> guid-B passes, consumer tid throws
    const commonAllowed = resolveMicrosoftAllowedTenantIds('common', `${guidA}, ${guidB}`);
    const okB = parseMicrosoftIdToken(
      baseClaims({ tid: guidB, iss: `https://login.microsoftonline.com/${guidB}/v2.0`, email: 'b@corp.test', xms_edov: true }),
      { clientId, allowedTenantIds: commonAllowed, nowMs },
    );
    expect(okB.verifiedEmail).toBe('b@corp.test');
    expectReason(baseClaims(), commonAllowed, 'tid');
  });
});
