import {
  BadRequestException,
  HttpException,
  HttpStatus,
  Injectable,
  Logger,
  NotFoundException,
  OnModuleDestroy,
  OnModuleInit,
  ServiceUnavailableException,
} from '@nestjs/common';
import * as crypto from 'node:crypto';
import { PrismaService } from 'src/shared/database/prisma.service';
import { UsersRepository } from 'src/shared/database/repositories/users.repositories';
import { ConfirmAccountDeletionDto } from '../auth/dto/reactivate-account.dto';
import { PasswordResetMailer } from '../auth/password-reset.mailer';

const DELETION_CODE_TTL_MINUTES = 15;
const DELETION_CODE_WINDOW_MS = DELETION_CODE_TTL_MINUTES * 60_000;
const DELETION_REQUEST_MAX_PER_WINDOW = 5;
const DELETION_MAX_ATTEMPTS = 5;
const GRACE_PERIOD_MS = 30 * 24 * 60 * 60 * 1000;
const PURGE_INTERVAL_MS = 6 * 60 * 60 * 1000;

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
  private purgeTimer?: NodeJS.Timeout;

  constructor(
    private readonly usersRepo: UsersRepository,
    private readonly prisma: PrismaService,
    private readonly mailer: PasswordResetMailer,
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
      },
    });
  }

  async getAdminSummary() {
    const usersCount = await this.prisma.user.count();
    return { usersCount };
  }

  async exportUserData(userId: string) {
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

    return {
      exportedAt: new Date().toISOString(),
      user,
      bankAccounts,
      categories,
      transactions,
    };
  }

  async requestAccountDeletion(userId: string, clientIp: string) {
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
    return { message: 'A 6-digit account deletion confirmation code has been sent to your email.' };
  }

  async confirmAccountDeletion(userId: string, dto: ConfirmAccountDeletionDto) {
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

  async purgeExpiredDeletedAccounts(now = new Date()) {
    const result = await this.prisma.user.deleteMany({
      where: {
        deletedAt: { not: null },
        scheduledPurgeAt: { lte: now },
      },
    });
    if (result.count > 0) {
      this.logger.log(JSON.stringify({ event: 'account_purged', purgedCount: result.count }));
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
