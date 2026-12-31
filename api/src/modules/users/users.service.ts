import {
  BadRequestException,
  ForbiddenException,
  HttpException,
  HttpStatus,
  Injectable,
  Logger,
  NotFoundException,
  OnModuleDestroy,
  OnModuleInit,
  ServiceUnavailableException,
} from '@nestjs/common';
import { compare, hash } from 'bcryptjs';
import * as crypto from 'node:crypto';
import { PrismaService } from 'src/shared/database/prisma.service';
import { UsersRepository } from 'src/shared/database/repositories/users.repositories';
import type { AuditRequestContext } from 'src/shared/http/request-context';
import { AuditLogService } from '../audit-log/audit-log.service';
import { ConfirmAccountDeletionDto } from '../auth/dto/reactivate-account.dto';
import { OAuthProviderRegistry } from '../auth/oauth.providers';
import { PasswordResetMailer } from '../auth/password-reset.mailer';
import { RefreshTokenService } from '../auth/refresh-token.service';
import { SetPasswordDto } from './dto/set-password.dto';

const DELETION_CODE_TTL_MINUTES = 15;
const DELETION_CODE_WINDOW_MS = DELETION_CODE_TTL_MINUTES * 60_000;
const DELETION_REQUEST_MAX_PER_WINDOW = 5;
const DELETION_MAX_ATTEMPTS = 5;
const GRACE_PERIOD_MS = 30 * 24 * 60 * 60 * 1000;
const PURGE_INTERVAL_MS = 6 * 60 * 60 * 1000;
const MAX_PASSWORD_ATTEMPTS = 5;
const PASSWORD_ATTEMPT_WINDOW_MS = 15 * 60_000;
const DEFAULT_REAUTH_WINDOW_SECONDS = 900;

function getReauthWindowSeconds(envConfig: NodeJS.ProcessEnv = process.env): number {
  const raw = envConfig.REAUTH_WINDOW_SECONDS;
  if (!raw) return DEFAULT_REAUTH_WINDOW_SECONDS;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : DEFAULT_REAUTH_WINDOW_SECONDS;
}

interface LockedDeletionRow {
  id: string;
  code_hash: string;
  attempts: number;
  expires_at: Date;
  consumed_at: Date | null;
}

function hashDeletionCode(userId: string, code: string): string {
  return crypto.createHash('sha256').update(`${userId}:${code}`).digest('hex');
}

function digestsMatch(leftHex: string, rightHex: string): boolean {
  const left = Buffer.from(leftHex, 'hex');
  const right = Buffer.from(rightHex, 'hex');
  return left.length === right.length && crypto.timingSafeEqual(left, right);
}

@Injectable()
export class UsersService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(UsersService.name);
  private readonly deletionBuckets = new Map<string, number[]>();
  private readonly passwordAttemptBuckets = new Map<string, number[]>();
  private purgeTimer?: NodeJS.Timeout;

  constructor(
    private readonly usersRepo: UsersRepository,
    private readonly prisma: PrismaService,
    private readonly mailer: PasswordResetMailer,
    private readonly oauthProviders: OAuthProviderRegistry,
    private readonly refreshTokens: RefreshTokenService,
    private readonly auditLog: AuditLogService,
  ) {}

  onModuleInit() {
    this.purgeTimer = setInterval(() => {
      void this.purgeExpiredDeletedAccounts().catch(() => {});
    }, PURGE_INTERVAL_MS);
    this.purgeTimer.unref();
  }

  onModuleDestroy() {
    if (this.purgeTimer) {
      clearInterval(this.purgeTimer);
    }
  }

  getUserById(userId: string) {
    return this.usersRepo.findUnique({
      where: { id: userId },
      select: {
        name: true,
        email: true,
        role: true,
        deletedAt: true,
        scheduledPurgeAt: true,
      },
    });
  }

  async reactivateSelf(userId: string, audit?: AuditRequestContext) {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { id: true, deletedAt: true, scheduledPurgeAt: true },
    });
    if (!user) {
      throw new NotFoundException('User not found.');
    }
    if (user.deletedAt !== null) {
      await this.prisma.$transaction(async tx => {
        await tx.user.update({
          where: { id: userId },
          data: { deletedAt: null, scheduledPurgeAt: null },
        });
        await this.auditLog.record(
          {
            userId,
            action: 'USER_ACCOUNT_REACTIVATED',
            outcome: 'SUCCESS',
            resourceType: 'user',
            resourceId: userId,
            clientIp: audit?.clientIp,
            userAgent: audit?.userAgent,
            metadata: { via: 'reactivate' },
          },
          tx,
        );
      });
      this.logger.log(JSON.stringify({ event: 'account_reactivated_self', userId }));
    }
    return { message: 'Account reactivated successfully.' };
  }

  async getAdminSummary() {
    const usersCount = await this.prisma.user.count();
    return { usersCount };
  }

  async exportUserData(userId: string, audit?: AuditRequestContext) {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { id: true, name: true, email: true, role: true },
    });
    if (!user) {
      throw new NotFoundException('User not found.');
    }

    const [bankAccounts, categories, transactions] = await Promise.all([
      this.prisma.bankAccount.findMany({
        where: { userId },
        select: { id: true, name: true, initialBalance: true, type: true, color: true },
      }),
      this.prisma.category.findMany({
        where: { userId },
        select: { id: true, name: true, icon: true, type: true },
      }),
      this.prisma.transaction.findMany({
        where: { userId },
        select: { id: true, bankAccountId: true, categoryId: true, name: true, value: true, date: true, type: true },
        orderBy: { date: 'desc' },
      }),
    ]);

    this.logger.log(
      JSON.stringify({
        event: 'account_export_completed',
        userId,
        accountsCount: bankAccounts.length,
        transactionsCount: transactions.length,
      }),
    );

    await this.auditLog.record({
      userId,
      action: 'USER_DATA_EXPORTED',
      outcome: 'SUCCESS',
      resourceType: 'user',
      resourceId: userId,
      clientIp: audit?.clientIp,
      userAgent: audit?.userAgent,
      metadata: {
        accountsCount: bankAccounts.length,
        categoriesCount: categories.length,
        transactionsCount: transactions.length,
      },
    });

    return {
      exportedAt: new Date().toISOString(),
      user,
      bankAccounts,
      categories,
      transactions,
    };
  }

  async requestAccountDeletion(userId: string, clientIp: string, audit?: AuditRequestContext) {
    const startedAt = Date.now();
    this.enforceRateLimit(userId, clientIp, startedAt);

    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { id: true, email: true, deletedAt: true },
    });
    if (!user || user.deletedAt !== null) {
      throw new NotFoundException('User not found.');
    }

    const code = String(crypto.randomInt(0, 1_000_000)).padStart(6, '0');
    const codeHash = hashDeletionCode(user.id, code);
    const now = new Date(startedAt);
    const expiresAt = new Date(startedAt + DELETION_CODE_WINDOW_MS);

    const created = await this.prisma.$transaction(async tx => {
      await tx.accountDeletionCode.updateMany({
        where: { userId: user.id, consumedAt: null },
        data: { consumedAt: now },
      });
      return tx.accountDeletionCode.create({
        data: {
          userId: user.id,
          codeHash,
          attempts: 0,
          expiresAt,
        },
        select: { id: true },
      });
    });

    try {
      await this.mailer.sendResetCode({
        to: user.email,
        code,
        expiresInMinutes: DELETION_CODE_TTL_MINUTES,
        purpose: 'delete',
      });
    } catch {
      await this.prisma.accountDeletionCode.update({
        where: { id: created.id },
        data: { consumedAt: new Date() },
      });
      throw new ServiceUnavailableException('Could not send deletion confirmation code. Try again later.');
    }

    this.logger.log(
      JSON.stringify({
        event: 'account_deletion_requested',
        userId: user.id,
        elapsedMs: Date.now() - startedAt,
      }),
    );
    await this.auditLog.record({
      userId: user.id,
      action: 'USER_DELETION_REQUESTED',
      outcome: 'SUCCESS',
      resourceType: 'user',
      resourceId: user.id,
      clientIp: audit?.clientIp ?? clientIp,
      userAgent: audit?.userAgent,
    });
    return { message: 'A 6-digit account deletion confirmation code has been sent to your email.' };
  }

  async confirmAccountDeletion(userId: string, dto: ConfirmAccountDeletionDto, audit?: AuditRequestContext) {
    if (dto.confirmation !== 'DELETE') {
      throw new BadRequestException('Type DELETE to confirm account deletion');
    }

    const outcome = await this.prisma.$transaction(async tx => {
      const user = await tx.user.findUnique({
        where: { id: userId },
        select: { id: true, deletedAt: true },
      });
      if (!user || user.deletedAt !== null) {
        return null;
      }

      const rows = await tx.$queryRaw<LockedDeletionRow[]>`
        SELECT id, code_hash, attempts, expires_at, consumed_at
        FROM account_deletion_codes
        WHERE user_id = ${user.id}::uuid
        ORDER BY created_at DESC
        LIMIT 1
        FOR UPDATE
      `;
      const active = rows[0];
      const now = new Date();
      if (!active || active.consumed_at !== null) {
        return null;
      }
      if (active.expires_at.getTime() <= now.getTime() || active.attempts >= DELETION_MAX_ATTEMPTS) {
        await tx.accountDeletionCode.update({
          where: { id: active.id },
          data: { consumedAt: now },
        });
        return null;
      }

      const candidateHash = hashDeletionCode(user.id, dto.code);
      if (!digestsMatch(active.code_hash, candidateHash)) {
        const nextAttempts = active.attempts + 1;
        await tx.accountDeletionCode.update({
          where: { id: active.id },
          data: {
            attempts: nextAttempts,
            ...(nextAttempts >= DELETION_MAX_ATTEMPTS ? { consumedAt: now } : {}),
          },
        });
        return null;
      }

      const scheduledPurgeAt = new Date(now.getTime() + GRACE_PERIOD_MS);
      await tx.accountDeletionCode.update({
        where: { id: active.id },
        data: { consumedAt: now },
      });
      await tx.user.update({
        where: { id: user.id },
        data: {
          deletedAt: now,
          scheduledPurgeAt,
          tokenVersion: { increment: 1 },
        },
      });
      await this.refreshTokens.revokeAllForUser(user.id, tx, now);
      await this.auditLog.record(
        {
          userId: user.id,
          action: 'USER_DELETION_CONFIRMED',
          outcome: 'SUCCESS',
          resourceType: 'user',
          resourceId: user.id,
          clientIp: audit?.clientIp,
          userAgent: audit?.userAgent,
          metadata: { scheduledPurgeAt: scheduledPurgeAt.toISOString() },
        },
        tx,
      );
      return { scheduledPurgeAt };
    });

    if (!outcome) {
      throw new BadRequestException('Invalid or expired deletion confirmation code.');
    }

    this.logger.log(
      JSON.stringify({
        event: 'account_deletion_scheduled',
        userId,
        scheduledPurgeAt: outcome.scheduledPurgeAt.toISOString(),
      }),
    );

    return {
      message: 'Account scheduled for deletion. You can reactivate within 30 days.',
      scheduledPurgeAt: outcome.scheduledPurgeAt.toISOString(),
    };
  }

  async getConnections(userId: string) {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: {
        password: true,
        oauthAccounts: {
          select: { provider: true, createdAt: true },
          orderBy: { createdAt: 'asc' },
        },
      },
    });
    if (!user) {
      throw new NotFoundException('User not found.');
    }

    return {
      hasPassword: user.password !== null,
      enabledProviders: this.oauthProviders.enabledProviders(),
      linkedProviders: user.oauthAccounts.map(account => ({
        provider: account.provider,
        createdAt: account.createdAt.toISOString(),
      })),
    };
  }

  async unlinkOAuthProvider(userId: string, provider: string, audit?: AuditRequestContext) {
    const adapter = this.oauthProviders.get(provider);
    if (!adapter) {
      throw new BadRequestException(`Unsupported OAuth provider: ${provider}`);
    }

    await this.prisma.$transaction(async tx => {
      // L5: Serialize concurrent unlinks for the same user so two parallel requests
      // cannot remove the last remaining sign-in methods under READ COMMITTED.
      const lockedUsers = await tx.$queryRaw<{ id: string; password: string | null }[]>`
        SELECT id, password FROM users
        WHERE id = ${userId}::uuid
        FOR UPDATE
      `;
      const user = lockedUsers[0];
      if (!user) {
        throw new NotFoundException('User not found.');
      }

      const accounts = await tx.oAuthAccount.findMany({
        where: { userId },
        select: { id: true, provider: true },
      });
      const matching = accounts.filter(account => account.provider === adapter.provider);
      if (matching.length === 0) {
        throw new NotFoundException(`Provider ${adapter.provider} is not linked to this account.`);
      }

      const remainingCount = accounts.length - matching.length;
      if (user.password === null && remainingCount === 0) {
        throw new BadRequestException(
          'Cannot disconnect your last sign-in method. Set a password or link another provider first.',
        );
      }

      await tx.oAuthAccount.deleteMany({
        where: { userId, provider: adapter.provider },
      });
      await this.auditLog.record(
        {
          userId,
          action: 'AUTH_OAUTH_UNLINKED',
          outcome: 'SUCCESS',
          resourceType: 'oauth_account',
          resourceId: adapter.provider,
          clientIp: audit?.clientIp,
          userAgent: audit?.userAgent,
          metadata: { provider: adapter.provider },
        },
        tx,
      );
    });

    this.logger.log(JSON.stringify({ event: 'oauth_account_unlinked', provider: adapter.provider, userId }));
    return { unlinked: true, provider: adapter.provider };
  }

  async setPassword(
    userId: string,
    dto: SetPasswordDto,
    authTime?: number,
    audit?: AuditRequestContext,
  ) {
    try {
      this.assertPasswordAttemptsAllowed(userId, Date.now());
    } catch (err) {
      await this.auditLog.record({
        userId,
        action: 'USER_PASSWORD_CHANGE_FAILED',
        outcome: 'FAILURE',
        resourceType: 'user',
        resourceId: userId,
        clientIp: audit?.clientIp,
        userAgent: audit?.userAgent,
        metadata: { reason: 'rate_limited' },
      });
      throw err;
    }

    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { id: true, password: true },
    });
    if (!user) {
      throw new NotFoundException('User not found.');
    }

    const initial = user.password === null;
    if (initial) {
      const reauthWindowSeconds = getReauthWindowSeconds();
      const nowSeconds = Math.floor(Date.now() / 1000);
      if (typeof authTime !== 'number' || nowSeconds - authTime > reauthWindowSeconds) {
        this.logger.warn(JSON.stringify({ event: 'password_set_reauth_required', userId }));
        await this.auditLog.record({
          userId,
          action: 'USER_PASSWORD_CHANGE_FAILED',
          outcome: 'FAILURE',
          resourceType: 'user',
          resourceId: userId,
          clientIp: audit?.clientIp,
          userAgent: audit?.userAgent,
          metadata: { initial: true, reason: 'reauth_required' },
        });
        throw new ForbiddenException({
          code: 'REAUTH_REQUIRED',
          message: 'Please sign in again before setting a password.',
        });
      }
    } else {
      if (!dto.currentPassword) {
        throw new BadRequestException('Current password is required.');
      }
      const attemptTs = this.reservePasswordAttemptSlot(userId, Date.now());
      const matchesCurrent = await compare(dto.currentPassword, user.password!);
      if (!matchesCurrent) {
        await this.auditLog.record({
          userId,
          action: 'USER_PASSWORD_CHANGE_FAILED',
          outcome: 'FAILURE',
          resourceType: 'user',
          resourceId: userId,
          clientIp: audit?.clientIp,
          userAgent: audit?.userAgent,
          metadata: { initial: false, reason: 'wrong_current_password' },
        });
        throw new BadRequestException('Current password is incorrect.');
      }
      this.releasePasswordAttemptSlot(userId, attemptTs);
      const samePassword = await compare(dto.password, user.password!);
      if (samePassword) {
        await this.auditLog.record({
          userId,
          action: 'USER_PASSWORD_CHANGE_FAILED',
          outcome: 'FAILURE',
          resourceType: 'user',
          resourceId: userId,
          clientIp: audit?.clientIp,
          userAgent: audit?.userAgent,
          metadata: { initial: false, reason: 'same_password' },
        });
        throw new BadRequestException('New password must be different from your current password.');
      }
    }

    const hashedPassword = await hash(dto.password, 12);
    const txOutcome = await this.prisma.$transaction(async tx => {
      const now = new Date();
      const updatedUser = await tx.user.update({
        where: { id: userId },
        data: {
          password: hashedPassword,
          tokenVersion: { increment: 1 },
          passwordChangedAt: now,
        },
        select: { id: true, tokenVersion: true, role: true },
      });
      const sessionsRevokedCount = await this.refreshTokens.revokeAllForUser(userId, tx, now);
      const session = await this.refreshTokens.issueSession(
        {
          userId: updatedUser.id,
          tokenVersion: updatedUser.tokenVersion,
          role: updatedUser.role,
          authenticatedAt: now,
          via: 'set_password',
        },
        tx,
      );
      await this.auditLog.record(
        {
          userId: updatedUser.id,
          action: 'USER_PASSWORD_CHANGED',
          outcome: 'SUCCESS',
          resourceType: 'user',
          resourceId: updatedUser.id,
          clientIp: audit?.clientIp,
          userAgent: audit?.userAgent,
          metadata: { initial, sessionsRevokedCount },
        },
        tx,
      );
      return { session, sessionsRevokedCount };
    });

    this.passwordAttemptBuckets.delete(userId);
    this.logger.log(
      JSON.stringify({
        event: 'password_updated',
        userId,
        initial,
        sessionsRevokedCount: txOutcome.sessionsRevokedCount,
      }),
    );
    return {
      message: initial ? 'Password created successfully.' : 'Password updated successfully.',
      accessToken: txOutcome.session.accessToken,
      refreshToken: txOutcome.session.refreshToken,
      refreshMaxAgeSeconds: txOutcome.session.refreshMaxAgeSeconds,
    };
  }

  private assertPasswordAttemptsAllowed(userId: string, nowMs: number) {
    const cutoff = nowMs - PASSWORD_ATTEMPT_WINDOW_MS;
    const recent = (this.passwordAttemptBuckets.get(userId) ?? []).filter(ts => ts > cutoff);
    if (recent.length > 0) {
      this.passwordAttemptBuckets.set(userId, recent);
    } else {
      this.passwordAttemptBuckets.delete(userId);
    }
    if (recent.length >= MAX_PASSWORD_ATTEMPTS) {
      throw new HttpException('Too many password change attempts. Try again later.', HttpStatus.TOO_MANY_REQUESTS);
    }
    return recent;
  }

  private reservePasswordAttemptSlot(userId: string, nowMs: number): number {
    const recent = this.assertPasswordAttemptsAllowed(userId, nowMs);
    recent.push(nowMs);
    this.passwordAttemptBuckets.set(userId, recent);
    return nowMs;
  }

  private releasePasswordAttemptSlot(userId: string, attemptTs: number) {
    const recent = this.passwordAttemptBuckets.get(userId);
    if (!recent) return;
    const idx = recent.indexOf(attemptTs);
    if (idx !== -1) {
      recent.splice(idx, 1);
    }
    if (recent.length > 0) {
      this.passwordAttemptBuckets.set(userId, recent);
    } else {
      this.passwordAttemptBuckets.delete(userId);
    }
  }

  async purgeExpiredDeletedAccounts(now = new Date()) {
    const result = await this.prisma.user.deleteMany({
      where: {
        deletedAt: { not: null },
        scheduledPurgeAt: { lte: now },
      },
    });
    if (result.count > 0) {
      this.logger.log(JSON.stringify({ event: 'account_purged', purgedCount: result.count }));
      await this.auditLog.record({
        userId: null,
        action: 'USER_ACCOUNT_PURGED',
        outcome: 'SUCCESS',
        resourceType: 'user',
        metadata: { purgedCount: result.count },
      });
    }
    return { purgedCount: result.count };
  }

  private enforceRateLimit(userId: string, clientIp: string, nowMs: number) {
    const keys = [`user:${userId}`, `ip:${clientIp}`];
    const cutoff = nowMs - DELETION_CODE_WINDOW_MS;
    const pruned = keys.map(key => {
      const recent = (this.deletionBuckets.get(key) ?? []).filter(ts => ts > cutoff);
      if (recent.length > 0) {
        this.deletionBuckets.set(key, recent);
      } else {
        this.deletionBuckets.delete(key);
      }
      return [key, recent] as const;
    });

    if (pruned.some(([, recent]) => recent.length >= DELETION_REQUEST_MAX_PER_WINDOW)) {
      throw new HttpException('Too many deletion code requests. Try again later.', HttpStatus.TOO_MANY_REQUESTS);
    }

    for (const [key, recent] of pruned) {
      recent.push(nowMs);
      this.deletionBuckets.set(key, recent);
    }
  }
}
