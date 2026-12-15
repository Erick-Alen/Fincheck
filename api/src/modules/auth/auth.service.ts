import {
  BadRequestException,
  ConflictException,
  HttpException,
  HttpStatus,
  Injectable,
  Logger,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { compare, hash } from 'bcryptjs';
import * as crypto from 'node:crypto';
import { PrismaService } from 'src/shared/database/prisma.service';
import { UsersRepository } from 'src/shared/database/repositories/users.repositories';
import { defaultCategories } from '../categories/default-categories';
import { ForgotPasswordDto } from './dto/forgot-password.dto';
import { ResetPasswordDto } from './dto/reset-password.dto';
import { SigninDto } from './dto/signin.dto';
import { SignUpDto } from './dto/signup.dto';
import { PasswordResetMailer } from './password-reset.mailer';

const RESET_TTL_MINUTES = 15;
const RESET_WINDOW_MS = RESET_TTL_MINUTES * 60_000;
const FORGOT_MAX_PER_WINDOW = 5;
const RESET_MAX_PER_WINDOW = 10;
const MAX_CODE_ATTEMPTS = 5;
const NEUTRAL_FORGOT_MESSAGE = 'If an account exists for that email, a 6-digit recovery code has been sent.';
const RESET_SUCCESS_MESSAGE = 'Password updated. You can now sign in.';
const INVALID_CODE_MESSAGE = 'Invalid or expired recovery code.';

interface LockedResetRow {
  id: string;
  code_hash: string;
  attempts: number;
  expires_at: Date;
  consumed_at: Date | null;
}

function hashResetCode(userId: string, code: string): string {
  return crypto.createHash('sha256').update(`${userId}:${code}`).digest('hex');
}

function digestsMatch(leftHex: string, rightHex: string): boolean {
  const left = Buffer.from(leftHex, 'hex');
  const right = Buffer.from(rightHex, 'hex');
  return left.length === right.length && crypto.timingSafeEqual(left, right);
}

@Injectable()
export class AuthService {
  private readonly logger = new Logger(AuthService.name);
  private readonly forgotBuckets = new Map<string, number[]>();
  private readonly resetBuckets = new Map<string, number[]>();

  constructor(
    private readonly usersRepo: UsersRepository,
    private readonly prisma: PrismaService,
    private readonly jwtService: JwtService,
    private readonly mailer: PasswordResetMailer,
  ) {}

  async signin(signInDto: SigninDto) {
    const { email, password } = signInDto;
    const user = await this.usersRepo.findUnique({
      where: { email },
    });
    if (!user) {
      throw new UnauthorizedException('Invalid Credentials');
    }
    const matchPassword = await compare(password, user.password);
    if (!matchPassword) {
      throw new UnauthorizedException('Invalid Credentials');
    }
    const accessToken = await this.generateAccessToken(user.id, user.tokenVersion);
    return { accessToken };
  }

  async signup(signUpDto: SignUpDto) {
    const { email, name, password } = signUpDto;
    const emailTaken = await this.usersRepo.findUnique({
      where: { email },
      select: { id: true },
    });
    if (emailTaken) {
      throw new ConflictException('Email already in use');
    }
    const hashedPassword = await hash(password, 12);
    const user = await this.usersRepo.create({
      data: {
        name,
        email,
        password: hashedPassword,
        categories: {
          createMany: {
            data: defaultCategories,
          },
        },
      },
    });

    const accessToken = await this.generateAccessToken(user.id, user.tokenVersion);
    return { accessToken };
  }

  async forgotPassword(dto: ForgotPasswordDto, clientIp: string) {
    const startedAt = Date.now();
    const normalizedEmail = dto.email.trim().toLowerCase();
    this.enforceRateLimit(this.forgotBuckets, FORGOT_MAX_PER_WINDOW, normalizedEmail, clientIp, startedAt);

    const user = await this.prisma.user.findFirst({
      where: { email: { equals: normalizedEmail, mode: 'insensitive' } },
      select: { id: true, email: true },
    });

    if (!user) {
      this.logger.log(JSON.stringify({ event: 'password_reset_requested', matched: false, elapsedMs: Date.now() - startedAt }));
      return { message: NEUTRAL_FORGOT_MESSAGE };
    }

    const code = String(crypto.randomInt(0, 1_000_000)).padStart(6, '0');
    const codeHash = hashResetCode(user.id, code);
    const now = new Date(startedAt);
    const expiresAt = new Date(startedAt + RESET_WINDOW_MS);

    const created = await this.prisma.$transaction(async tx => {
      await tx.passwordResetCode.updateMany({
        where: { userId: user.id, consumedAt: null },
        data: { consumedAt: now },
      });
      return tx.passwordResetCode.create({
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
        expiresInMinutes: RESET_TTL_MINUTES,
      });
    } catch {
      await this.prisma.passwordResetCode.update({
        where: { id: created.id },
        data: { consumedAt: new Date() },
      });
      this.logger.error(JSON.stringify({ event: 'password_reset_delivery_failed', userId: user.id, elapsedMs: Date.now() - startedAt }));
      throw new ServiceUnavailableException('Could not send recovery code. Try again later.');
    }

    this.logger.log(JSON.stringify({ event: 'password_reset_requested', matched: true, userId: user.id, elapsedMs: Date.now() - startedAt }));
    return { message: NEUTRAL_FORGOT_MESSAGE };
  }

  async resetPassword(dto: ResetPasswordDto, clientIp: string) {
    const startedAt = Date.now();
    const normalizedEmail = dto.email.trim().toLowerCase();
    this.enforceRateLimit(this.resetBuckets, RESET_MAX_PER_WINDOW, normalizedEmail, clientIp, startedAt);

    const outcome = await this.prisma.$transaction(async tx => {
      const user = await tx.user.findFirst({
        where: { email: { equals: normalizedEmail, mode: 'insensitive' } },
        select: { id: true, password: true },
      });
      if (!user) {
        return 'invalid' as const;
      }

      const rows = await tx.$queryRaw<LockedResetRow[]>`
        SELECT id, code_hash, attempts, expires_at, consumed_at
        FROM password_reset_codes
        WHERE user_id = ${user.id}::uuid
        ORDER BY created_at DESC
        LIMIT 1
        FOR UPDATE
      `;
      const active = rows[0];
      const now = new Date();
      if (!active || active.consumed_at !== null) {
        return 'invalid' as const;
      }
      if (active.expires_at.getTime() <= now.getTime() || active.attempts >= MAX_CODE_ATTEMPTS) {
        await tx.passwordResetCode.update({
          where: { id: active.id },
          data: { consumedAt: now },
        });
        return 'invalid' as const;
      }

      const candidateHash = hashResetCode(user.id, dto.code);
      if (!digestsMatch(active.code_hash, candidateHash)) {
        const nextAttempts = active.attempts + 1;
        await tx.passwordResetCode.update({
          where: { id: active.id },
          data: {
            attempts: nextAttempts,
            ...(nextAttempts >= MAX_CODE_ATTEMPTS ? { consumedAt: now } : {}),
          },
        });
        return 'invalid' as const;
      }

      const samePassword = await compare(dto.password, user.password);
      if (samePassword) {
        return 'same_password' as const;
      }

      const hashedPassword = await hash(dto.password, 12);
      await tx.passwordResetCode.update({
        where: { id: active.id },
        data: { consumedAt: now },
      });
      await tx.user.update({
        where: { id: user.id },
        data: {
          password: hashedPassword,
          tokenVersion: { increment: 1 },
          passwordChangedAt: now,
        },
      });
      return 'updated' as const;
    });

    if (outcome === 'same_password') {
      this.logger.warn(JSON.stringify({ event: 'password_reset_rejected', reason: 'same_password', elapsedMs: Date.now() - startedAt }));
      throw new BadRequestException('New password must be different from your current password.');
    }

    if (outcome !== 'updated') {
      this.logger.warn(JSON.stringify({ event: 'password_reset_rejected', elapsedMs: Date.now() - startedAt }));
      throw new BadRequestException(INVALID_CODE_MESSAGE);
    }

    this.logger.log(JSON.stringify({ event: 'password_reset_completed', elapsedMs: Date.now() - startedAt }));
    return { message: RESET_SUCCESS_MESSAGE };
  }

  private enforceRateLimit(
    buckets: Map<string, number[]>,
    maxRequests: number,
    normalizedEmail: string,
    clientIp: string,
    nowMs: number,
  ) {
    const keys = [`email:${normalizedEmail}`, `ip:${clientIp}`];
    const cutoff = nowMs - RESET_WINDOW_MS;
    const prunedEntries = keys.map(key => {
      const recent = (buckets.get(key) ?? []).filter(ts => ts > cutoff);
      if (recent.length > 0) {
        buckets.set(key, recent);
      } else {
        buckets.delete(key);
      }
      return [key, recent] as const;
    });

    if (prunedEntries.some(([, recent]) => recent.length >= maxRequests)) {
      throw new HttpException('Too many recovery attempts. Try again later.', HttpStatus.TOO_MANY_REQUESTS);
    }

    for (const [key, recent] of prunedEntries) {
      recent.push(nowMs);
      buckets.set(key, recent);
    }
  }

  private generateAccessToken(userId: string, tokenVersion: number) {
    return this.jwtService.signAsync({ sub: userId, tokenVersion });
  }
}
