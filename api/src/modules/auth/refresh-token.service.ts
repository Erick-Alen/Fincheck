import {
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
  UnauthorizedException,
} from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Prisma, UserRole } from '@prisma/client';
import * as crypto from 'node:crypto';
import { PrismaService } from 'src/shared/database/prisma.service';
import type { AuditRequestContext } from 'src/shared/http/request-context';
import { AuditLogService } from '../audit-log/audit-log.service';

const DEFAULT_ACCESS_TOKEN_TTL = '15m';
const DEFAULT_REFRESH_TOKEN_TTL_SECONDS = 7 * 24 * 60 * 60;
const DEFAULT_REFRESH_SESSION_MAX_SECONDS = 30 * 24 * 60 * 60;
const CLEANUP_INTERVAL_MS = 6 * 60 * 60 * 1000;
const REVOKED_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const INVALID_REFRESH_MESSAGE = 'Invalid or expired refresh token.';

export type SessionIssueVia =
  | 'signin'
  | 'verify_email'
  | 'oauth'
  | 'otp'
  | 'reactivate'
  | 'set_password';

export interface IssueSessionInput {
  userId: string;
  tokenVersion: number;
  role: UserRole;
  authenticatedAt?: Date;
  via: SessionIssueVia;
}

export interface IssuedSession {
  accessToken: string;
  refreshToken: string;
  refreshMaxAgeSeconds: number;
  familyId: string;
}

interface LockedRefreshTokenRow {
  id: string;
  user_id: string;
  family_id: string;
  authenticated_at: Date;
  expires_at: Date;
  revoked_at: Date | null;
  replaced_by_id: string | null;
  created_at: Date;
}

export function getAccessTokenTtl(envConfig: NodeJS.ProcessEnv = process.env): string {
  const raw = envConfig.ACCESS_TOKEN_TTL?.trim();
  return raw && raw.length > 0 ? raw : DEFAULT_ACCESS_TOKEN_TTL;
}

function parsePositiveInt(raw: string | undefined, fallback: number): number {
  if (!raw) return fallback;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : fallback;
}

export function getRefreshTokenTtlSeconds(envConfig: NodeJS.ProcessEnv = process.env): number {
  return parsePositiveInt(envConfig.REFRESH_TOKEN_TTL_SECONDS, DEFAULT_REFRESH_TOKEN_TTL_SECONDS);
}

export function getRefreshSessionMaxSeconds(envConfig: NodeJS.ProcessEnv = process.env): number {
  return parsePositiveInt(envConfig.REFRESH_SESSION_MAX_SECONDS, DEFAULT_REFRESH_SESSION_MAX_SECONDS);
}

export function hashRefreshToken(rawToken: string): string {
  return crypto.createHash('sha256').update(rawToken).digest('hex');
}

@Injectable()
export class RefreshTokenService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(RefreshTokenService.name);
  private cleanupTimer?: NodeJS.Timeout;

  constructor(
    private readonly prisma: PrismaService,
    private readonly jwtService: JwtService,
    private readonly auditLog: AuditLogService,
  ) {}

  onModuleInit() {
    this.cleanupTimer = setInterval(() => {
      void this.cleanupExpiredTokens().catch(() => {});
    }, CLEANUP_INTERVAL_MS);
    this.cleanupTimer.unref();
  }

  onModuleDestroy() {
    if (this.cleanupTimer) {
      clearInterval(this.cleanupTimer);
    }
  }

  async createRefreshTokenRow(
    input: { userId: string; authenticatedAt?: Date; now?: Date },
    tx?: Prisma.TransactionClient,
  ): Promise<{ refreshToken: string; refreshMaxAgeSeconds: number; familyId: string; authenticatedAt: Date }> {
    const now = input.now ?? new Date();
    const authenticatedAt = input.authenticatedAt ?? now;
    const ttlSeconds = getRefreshTokenTtlSeconds();
    const maxSeconds = getRefreshSessionMaxSeconds();

    const rawToken = crypto.randomBytes(32).toString('base64url');
    const tokenHash = hashRefreshToken(rawToken);
    const familyId = crypto.randomUUID();
    const expiresAtMs = Math.min(
      now.getTime() + ttlSeconds * 1000,
      authenticatedAt.getTime() + maxSeconds * 1000,
    );
    const expiresAt = new Date(expiresAtMs);
    const refreshMaxAgeSeconds = Math.max(0, Math.floor((expiresAtMs - now.getTime()) / 1000));

    const client = tx ?? this.prisma;
    await client.refreshToken.create({
      data: {
        userId: input.userId,
        familyId,
        tokenHash,
        authenticatedAt,
        expiresAt,
        createdAt: now,
      },
    });

    return { refreshToken: rawToken, refreshMaxAgeSeconds, familyId, authenticatedAt };
  }

  async signAccessToken(input: {
    userId: string;
    tokenVersion: number;
    role: UserRole;
    authenticatedAt: Date;
  }): Promise<string> {
    const authTime = Math.floor(input.authenticatedAt.getTime() / 1000);
    return this.jwtService.signAsync(
      {
        sub: input.userId,
        tokenVersion: input.tokenVersion,
        role: input.role,
        authTime,
      },
      { expiresIn: getAccessTokenTtl() },
    );
  }

  async issueSession(
    input: IssueSessionInput,
    tx?: Prisma.TransactionClient,
  ): Promise<IssuedSession> {
    const row = await this.createRefreshTokenRow(
      {
        userId: input.userId,
        authenticatedAt: input.authenticatedAt,
        now: input.authenticatedAt,
      },
      tx,
    );

    const accessToken = await this.signAccessToken({
      userId: input.userId,
      tokenVersion: input.tokenVersion,
      role: input.role,
      authenticatedAt: row.authenticatedAt,
    });

    this.logger.log(
      JSON.stringify({
        event: 'session_issued',
        userId: input.userId,
        familyId: row.familyId,
        via: input.via,
      }),
    );

    return {
      accessToken,
      refreshToken: row.refreshToken,
      refreshMaxAgeSeconds: row.refreshMaxAgeSeconds,
      familyId: row.familyId,
    };
  }

  async rotateRefreshToken(
    rawToken: string | undefined,
    audit?: AuditRequestContext,
  ): Promise<{
    accessToken: string;
    refreshToken: string;
    refreshMaxAgeSeconds: number;
  }> {
    if (!rawToken) {
      this.logger.warn(JSON.stringify({ event: 'refresh_token_rejected', reason: 'missing' }));
      await this.auditLog.record({
        action: 'AUTH_REFRESH_FAILED',
        outcome: 'FAILURE',
        resourceType: 'session',
        clientIp: audit?.clientIp,
        userAgent: audit?.userAgent,
        metadata: { reason: 'missing' },
      });
      throw new UnauthorizedException(INVALID_REFRESH_MESSAGE);
    }

    const tokenHash = hashRefreshToken(rawToken);
    const ttlSeconds = getRefreshTokenTtlSeconds();
    const maxSeconds = getRefreshSessionMaxSeconds();

    const outcome = await this.prisma.$transaction(async tx => {
      const meta = await tx.refreshToken.findUnique({
        where: { tokenHash },
        select: { userId: true },
      });
      if (!meta) {
        return { status: 'rejected' as const, reason: 'not_found' as const };
      }

      // Serialize refresh mutations per user so rotate, reuse detection, signout, and revokeAllForUser cannot interleave.
      await tx.$executeRaw`SELECT id FROM users WHERE id = ${meta.userId}::uuid FOR UPDATE`;

      const rows = await tx.$queryRaw<LockedRefreshTokenRow[]>`
        SELECT id, user_id, family_id, authenticated_at, expires_at, revoked_at, replaced_by_id, created_at
        FROM refresh_tokens
        WHERE token_hash = ${tokenHash}
        FOR UPDATE
      `;
      const row = rows[0];
      const now = new Date();

      if (!row) {
        return { status: 'rejected' as const, reason: 'not_found' as const };
      }

      if (row.revoked_at !== null || row.replaced_by_id !== null) {
        const revoked = await tx.refreshToken.updateMany({
          where: { familyId: row.family_id, revokedAt: null },
          data: { revokedAt: now },
        });

        if (row.replaced_by_id !== null && revoked.count > 0) {
          await tx.user.update({
            where: { id: row.user_id },
            data: { tokenVersion: { increment: 1 } },
          });
          await this.auditLog.record(
            {
              userId: row.user_id,
              action: 'AUTH_REFRESH_REUSE_DETECTED',
              outcome: 'FAILURE',
              resourceType: 'session',
              resourceId: row.family_id,
              clientIp: audit?.clientIp,
              userAgent: audit?.userAgent,
              metadata: {
                familyId: row.family_id,
                revokedCount: revoked.count,
                tokenVersionBumped: true,
              },
            },
            tx,
          );
          return {
            status: 'reuse' as const,
            userId: row.user_id,
            familyId: row.family_id,
            revokedCount: revoked.count,
            tokenVersionBumped: true,
          };
        }

        if (row.replaced_by_id !== null) {
          await this.auditLog.record(
            {
              userId: row.user_id,
              action: 'AUTH_REFRESH_REUSE_DETECTED',
              outcome: 'FAILURE',
              resourceType: 'session',
              resourceId: row.family_id,
              clientIp: audit?.clientIp,
              userAgent: audit?.userAgent,
              metadata: {
                familyId: row.family_id,
                revokedCount: 0,
                tokenVersionBumped: false,
              },
            },
            tx,
          );
          return {
            status: 'reuse' as const,
            userId: row.user_id,
            familyId: row.family_id,
            revokedCount: 0,
            tokenVersionBumped: false,
          };
        }

        return {
          status: 'rejected' as const,
          reason: 'revoked' as const,
          userId: row.user_id,
          familyId: row.family_id,
        };
      }

      const absoluteExpiresAtMs = row.authenticated_at.getTime() + maxSeconds * 1000;
      if (row.expires_at.getTime() <= now.getTime() || now.getTime() >= absoluteExpiresAtMs) {
        await tx.refreshToken.update({
          where: { id: row.id },
          data: { revokedAt: now },
        });
        return {
          status: 'rejected' as const,
          reason: 'expired' as const,
          userId: row.user_id,
          familyId: row.family_id,
        };
      }

      const user = await tx.user.findUnique({
        where: { id: row.user_id },
        select: {
          id: true,
          tokenVersion: true,
          role: true,
          deletedAt: true,
          scheduledPurgeAt: true,
          passwordChangedAt: true,
        },
      });
      if (!user) {
        return { status: 'rejected' as const, reason: 'not_found' as const };
      }

      if (
        user.deletedAt !== null &&
        (!user.scheduledPurgeAt || user.scheduledPurgeAt.getTime() <= now.getTime())
      ) {
        await tx.refreshToken.updateMany({
          where: { familyId: row.family_id, revokedAt: null },
          data: { revokedAt: now },
        });
        return {
          status: 'rejected' as const,
          reason: 'account_purged' as const,
          userId: user.id,
          familyId: row.family_id,
        };
      }

      if (user.passwordChangedAt && row.created_at.getTime() < user.passwordChangedAt.getTime()) {
        await tx.refreshToken.updateMany({
          where: { familyId: row.family_id, revokedAt: null },
          data: { revokedAt: now },
        });
        return {
          status: 'rejected' as const,
          reason: 'password_changed' as const,
          userId: user.id,
          familyId: row.family_id,
        };
      }

      const nextRawToken = crypto.randomBytes(32).toString('base64url');
      const nextTokenHash = hashRefreshToken(nextRawToken);
      const nextExpiresAtMs = Math.min(now.getTime() + ttlSeconds * 1000, absoluteExpiresAtMs);
      const nextExpiresAt = new Date(nextExpiresAtMs);
      const refreshMaxAgeSeconds = Math.max(0, Math.floor((nextExpiresAtMs - now.getTime()) / 1000));

      const successor = await tx.refreshToken.create({
        data: {
          userId: user.id,
          familyId: row.family_id,
          tokenHash: nextTokenHash,
          authenticatedAt: row.authenticated_at,
          expiresAt: nextExpiresAt,
          createdAt: now,
        },
        select: { id: true },
      });

      await tx.refreshToken.update({
        where: { id: row.id },
        data: {
          revokedAt: now,
          replacedById: successor.id,
        },
      });

      await this.auditLog.record(
        {
          userId: user.id,
          action: 'AUTH_REFRESH_ROTATED',
          outcome: 'SUCCESS',
          resourceType: 'session',
          resourceId: row.family_id,
          clientIp: audit?.clientIp,
          userAgent: audit?.userAgent,
          metadata: { familyId: row.family_id },
        },
        tx,
      );

      return {
        status: 'rotated' as const,
        userId: user.id,
        tokenVersion: user.tokenVersion,
        role: user.role,
        familyId: row.family_id,
        authenticatedAt: row.authenticated_at,
        refreshToken: nextRawToken,
        refreshMaxAgeSeconds,
      };
    });

    if (outcome.status === 'reuse') {
      this.logger.warn(
        JSON.stringify({
          event: 'refresh_token_reuse_detected',
          userId: outcome.userId,
          familyId: outcome.familyId,
          revokedCount: outcome.revokedCount,
          tokenVersionBumped: outcome.tokenVersionBumped,
        }),
      );
      throw new UnauthorizedException(INVALID_REFRESH_MESSAGE);
    }

    if (outcome.status === 'rejected') {
      this.logger.warn(
        JSON.stringify({
          event: 'refresh_token_rejected',
          reason: outcome.reason,
          ...(outcome.userId ? { userId: outcome.userId } : {}),
          ...(outcome.familyId ? { familyId: outcome.familyId } : {}),
        }),
      );
      await this.auditLog.record({
        userId: outcome.userId,
        action: 'AUTH_REFRESH_FAILED',
        outcome: 'FAILURE',
        resourceType: 'session',
        resourceId: outcome.familyId,
        clientIp: audit?.clientIp,
        userAgent: audit?.userAgent,
        metadata: {
          reason: outcome.reason,
          ...(outcome.familyId ? { familyId: outcome.familyId } : {}),
        },
      });
      throw new UnauthorizedException(INVALID_REFRESH_MESSAGE);
    }

    const accessToken = await this.signAccessToken({
      userId: outcome.userId,
      tokenVersion: outcome.tokenVersion,
      role: outcome.role,
      authenticatedAt: outcome.authenticatedAt,
    });

    this.logger.log(
      JSON.stringify({
        event: 'refresh_token_rotated',
        userId: outcome.userId,
        familyId: outcome.familyId,
      }),
    );

    return {
      accessToken,
      refreshToken: outcome.refreshToken,
      refreshMaxAgeSeconds: outcome.refreshMaxAgeSeconds,
    };
  }

  async revokeFamilyByRawToken(
    rawToken: string | undefined,
    audit?: AuditRequestContext,
  ): Promise<void> {
    if (!rawToken) {
      return;
    }

    const tokenHash = hashRefreshToken(rawToken);
    const existing = await this.prisma.refreshToken.findUnique({
      where: { tokenHash },
      select: { userId: true, familyId: true },
    });
    if (!existing) {
      return;
    }

    const now = new Date();
    const result = await this.prisma.$transaction(async tx => {
      await tx.$executeRaw`SELECT id FROM users WHERE id = ${existing.userId}::uuid FOR UPDATE`;
      const updated = await tx.refreshToken.updateMany({
        where: { familyId: existing.familyId, revokedAt: null },
        data: { revokedAt: now },
      });
      if (updated.count > 0) {
        await this.auditLog.record(
          {
            userId: existing.userId,
            action: 'AUTH_SIGNOUT',
            outcome: 'SUCCESS',
            resourceType: 'session',
            resourceId: existing.familyId,
            clientIp: audit?.clientIp,
            userAgent: audit?.userAgent,
            metadata: { familyId: existing.familyId },
          },
          tx,
        );
      }
      return updated;
    });

    if (result.count > 0) {
      this.logger.log(
        JSON.stringify({
          event: 'session_signed_out',
          userId: existing.userId,
          familyId: existing.familyId,
        }),
      );
    }
  }

  async revokeAllForUser(
    userId: string,
    tx?: Prisma.TransactionClient,
    now = new Date(),
  ): Promise<number> {
    const run = async (client: Prisma.TransactionClient) => {
      await client.$executeRaw`SELECT id FROM users WHERE id = ${userId}::uuid FOR UPDATE`;
      const result = await client.refreshToken.updateMany({
        where: { userId, revokedAt: null },
        data: { revokedAt: now },
      });
      return result.count;
    };
    return tx ? run(tx) : this.prisma.$transaction(run);
  }

  async cleanupExpiredTokens(now = new Date()): Promise<{ deletedCount: number }> {
    const revokedCutoff = new Date(now.getTime() - REVOKED_RETENTION_MS);
    const result = await this.prisma.refreshToken.deleteMany({
      where: {
        OR: [
          { expiresAt: { lt: now } },
          { revokedAt: { lt: revokedCutoff } },
        ],
      },
    });
    return { deletedCount: result.count };
  }
}
