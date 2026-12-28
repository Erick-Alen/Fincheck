import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  HttpStatus,
  Injectable,
  Logger,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { UserRole } from '@prisma/client';
import { compare, hash } from 'bcryptjs';
import * as crypto from 'node:crypto';
import { env } from 'src/shared/config/env';
import { PrismaService } from 'src/shared/database/prisma.service';
import { UsersRepository } from 'src/shared/database/repositories/users.repositories';
import { defaultCategories } from '../categories/default-categories';
import { ForgotPasswordDto } from './dto/forgot-password.dto';
import { OAuthCallbackDto } from './dto/oauth-callback.dto';
import { OtpRequestDto } from './dto/otp-request.dto';
import { OtpVerifyDto } from './dto/otp-verify.dto';
import { ReactivateAccountDto } from './dto/reactivate-account.dto';
import { ResetPasswordDto } from './dto/reset-password.dto';
import { SigninDto } from './dto/signin.dto';
import { SignUpDto } from './dto/signup.dto';
import { OAuthProviderRegistry } from './oauth.providers';
import { PasswordResetMailer } from './password-reset.mailer';

const RESET_TTL_MINUTES = 15;
const RESET_WINDOW_MS = RESET_TTL_MINUTES * 60_000;
const FORGOT_MAX_PER_WINDOW = 5;
const RESET_MAX_PER_WINDOW = 10;
const MAX_CODE_ATTEMPTS = 5;
const NEUTRAL_FORGOT_MESSAGE = 'If an account exists for that email, a 6-digit recovery code has been sent.';
const RESET_SUCCESS_MESSAGE = 'Password updated. You can now sign in.';
const INVALID_CODE_MESSAGE = 'Invalid or expired recovery code.';
const NEUTRAL_OTP_MESSAGE = 'If an account exists for that email, a 6-digit sign-in code has been sent.';
const INVALID_OTP_MESSAGE = 'Invalid or expired sign-in code.';

interface OAuthStatePayload {
  kind: 'oauth_state';
  provider: string;
  codeVerifier: string;
  redirectUri: string;
}

interface OAuthLinkStatePayload {
  kind: 'oauth_link_state';
  provider: string;
  codeVerifier: string;
  redirectUri: string;
  userId: string;
}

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
  private readonly otpRequestBuckets = new Map<string, number[]>();
  private readonly otpVerifyBuckets = new Map<string, number[]>();

  constructor(
    private readonly usersRepo: UsersRepository,
    private readonly prisma: PrismaService,
    private readonly jwtService: JwtService,
    private readonly mailer: PasswordResetMailer,
    private readonly oauthProviders: OAuthProviderRegistry,
  ) {}

  async signin(signInDto: SigninDto) {
    const { email, password } = signInDto;
    const user = await this.usersRepo.findUnique({
      where: { email },
    });
    if (!user || !user.password) {
      throw new UnauthorizedException('Invalid Credentials');
    }
    const matchPassword = await compare(password, user.password);
    if (!matchPassword) {
      throw new UnauthorizedException('Invalid Credentials');
    }
    if (user.deletedAt !== null) {
      throw new ForbiddenException({
        message: 'Account scheduled for deletion.',
        code: 'ACCOUNT_PENDING_DELETION',
        scheduledPurgeAt: user.scheduledPurgeAt,
      });
    }
    const accessToken = await this.generateAccessToken(user.id, user.tokenVersion, user.role);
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

    const accessToken = await this.generateAccessToken(user.id, user.tokenVersion, user.role);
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

      const samePassword = user.password ? await compare(dto.password, user.password) : false;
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

  listProviders() {
    return {
      oauth: this.oauthProviders.enabledProviders(),
      emailOtp: true,
    };
  }

  private validateOAuthStart(provider: string, redirectUri?: string) {
    const adapter = this.oauthProviders.get(provider);
    if (!adapter) {
      throw new BadRequestException(`Unsupported OAuth provider: ${provider}`);
    }
    if (!adapter.isConfigured()) {
      throw new ServiceUnavailableException(`OAuth provider ${provider} is not configured.`);
    }
    let parsedRedirect: URL;
    try {
      parsedRedirect = new URL(redirectUri ?? '');
    } catch {
      throw new BadRequestException('Valid redirectUri is required.');
    }
    if (parsedRedirect.protocol !== 'http:' && parsedRedirect.protocol !== 'https:') {
      throw new BadRequestException('Valid redirectUri is required.');
    }

    const codeVerifier = crypto.randomBytes(32).toString('base64url');
    const codeChallenge = crypto.createHash('sha256').update(codeVerifier).digest('base64url');

    return {
      adapter,
      redirectUri: parsedRedirect.toString(),
      codeVerifier,
      codeChallenge,
    };
  }

  async startOAuth(provider: string, redirectUri?: string) {
    const { adapter, redirectUri: validatedRedirectUri, codeVerifier, codeChallenge } =
      this.validateOAuthStart(provider, redirectUri);

    const state = await this.jwtService.signAsync(
      {
        kind: 'oauth_state',
        provider: adapter.provider,
        codeVerifier,
        redirectUri: validatedRedirectUri,
      } satisfies OAuthStatePayload,
      { secret: env.jwtSecret, expiresIn: '10m' },
    );

    return {
      authorizationUrl: adapter.buildAuthorizationUrl({
        state,
        codeChallenge,
        redirectUri: validatedRedirectUri,
      }),
    };
  }

  async startOAuthLink(userId: string, provider: string, redirectUri?: string) {
    const { adapter, redirectUri: validatedRedirectUri, codeVerifier, codeChallenge } =
      this.validateOAuthStart(provider, redirectUri);

    const state = await this.jwtService.signAsync(
      {
        kind: 'oauth_link_state',
        provider: adapter.provider,
        codeVerifier,
        redirectUri: validatedRedirectUri,
        userId,
      } satisfies OAuthLinkStatePayload,
      { secret: env.jwtSecret, expiresIn: '10m' },
    );

    return {
      authorizationUrl: adapter.buildAuthorizationUrl({
        state,
        codeChallenge,
        redirectUri: validatedRedirectUri,
      }),
    };
  }

  async completeOAuthLink(userId: string, provider: string, dto: OAuthCallbackDto) {
    const adapter = this.oauthProviders.get(provider);
    if (!adapter) {
      throw new BadRequestException(`Unsupported OAuth provider: ${provider}`);
    }
    if (!adapter.isConfigured()) {
      throw new ServiceUnavailableException(`OAuth provider ${provider} is not configured.`);
    }

    let statePayload: OAuthLinkStatePayload;
    try {
      statePayload = await this.jwtService.verifyAsync<OAuthLinkStatePayload>(dto.state, {
        secret: env.jwtSecret,
      });
    } catch {
      throw new BadRequestException('Invalid or expired OAuth link state.');
    }

    if (
      statePayload.kind !== 'oauth_link_state' ||
      statePayload.provider !== adapter.provider ||
      statePayload.redirectUri !== dto.redirectUri ||
      statePayload.userId !== userId
    ) {
      throw new BadRequestException('Invalid or expired OAuth link state.');
    }

    let profile;
    try {
      profile = await adapter.exchangeCode({
        code: dto.code,
        codeVerifier: statePayload.codeVerifier,
        redirectUri: dto.redirectUri,
      });
    } catch (err) {
      this.logger.warn(
        JSON.stringify({
          event: 'oauth_exchange_failed',
          provider,
          reason: err instanceof Error ? err.message : 'unknown',
        }),
      );
      throw new ServiceUnavailableException(`Could not verify ${provider} sign-in.`);
    }

    if (!profile.emailVerified) {
      throw new BadRequestException('Verified email is required to link a social account.');
    }

    const outcome = await this.prisma.$transaction(async tx => {
      const user = await tx.user.findUnique({
        where: { id: userId },
        select: { id: true, deletedAt: true },
      });
      if (!user || user.deletedAt !== null) {
        throw new UnauthorizedException('User account is not active.');
      }

      const existingLink = await tx.oAuthAccount.findUnique({
        where: {
          provider_providerAccountId: {
            provider: adapter.provider,
            providerAccountId: profile.providerAccountId,
          },
        },
        select: { userId: true },
      });

      if (existingLink) {
        if (existingLink.userId !== userId) {
          return 'conflict' as const;
        }
        return 'already_linked' as const;
      }

      await tx.oAuthAccount.create({
        data: {
          userId,
          provider: adapter.provider,
          providerAccountId: profile.providerAccountId,
        },
      });
      return 'linked' as const;
    });

    if (outcome === 'conflict') {
      this.logger.warn(JSON.stringify({ event: 'oauth_account_link_conflict', provider: adapter.provider, userId }));
      throw new ConflictException(`This ${adapter.provider} account is already linked to another Fincheck user.`);
    }

    this.logger.log(JSON.stringify({ event: 'oauth_account_linked', provider: adapter.provider, userId }));
    return { linked: true, provider: adapter.provider };
  }

  async completeOAuth(provider: string, dto: OAuthCallbackDto) {
    const adapter = this.oauthProviders.get(provider);
    if (!adapter) {
      throw new BadRequestException(`Unsupported OAuth provider: ${provider}`);
    }
    if (!adapter.isConfigured()) {
      throw new ServiceUnavailableException(`OAuth provider ${provider} is not configured.`);
    }

    let statePayload: OAuthStatePayload;
    try {
      statePayload = await this.jwtService.verifyAsync<OAuthStatePayload>(dto.state, {
        secret: env.jwtSecret,
      });
    } catch {
      throw new BadRequestException('Invalid or expired OAuth state.');
    }

    if (
      statePayload.kind !== 'oauth_state' ||
      statePayload.provider !== adapter.provider ||
      statePayload.redirectUri !== dto.redirectUri
    ) {
      throw new BadRequestException('Invalid or expired OAuth state.');
    }

    let profile;
    try {
      profile = await adapter.exchangeCode({
        code: dto.code,
        codeVerifier: statePayload.codeVerifier,
        redirectUri: dto.redirectUri,
      });
    } catch (err) {
      this.logger.warn(
        JSON.stringify({
          event: 'oauth_exchange_failed',
          provider,
          reason: err instanceof Error ? err.message : 'unknown',
        }),
      );
      throw new ServiceUnavailableException(`Could not verify ${provider} sign-in.`);
    }

    if (!profile.emailVerified) {
      throw new BadRequestException('Verified email is required for social sign-in.');
    }

    const normalizedEmail = profile.email.trim().toLowerCase();
    const result = await this.prisma.$transaction(async tx => {
      const existingLink = await tx.oAuthAccount.findUnique({
        where: {
          provider_providerAccountId: {
            provider: adapter.provider,
            providerAccountId: profile.providerAccountId,
          },
        },
        include: {
          user: { select: { id: true, tokenVersion: true, role: true, deletedAt: true, scheduledPurgeAt: true } },
        },
      });
      if (existingLink) {
        return { user: existingLink.user, linkedExisting: true };
      }

      const existingUser = await tx.user.findFirst({
        where: { email: { equals: normalizedEmail, mode: 'insensitive' } },
        select: { id: true, tokenVersion: true, role: true, deletedAt: true, scheduledPurgeAt: true },
      });
      if (existingUser) {
        await tx.oAuthAccount.create({
          data: {
            userId: existingUser.id,
            provider: adapter.provider,
            providerAccountId: profile.providerAccountId,
          },
        });
        return { user: existingUser, linkedExisting: true };
      }

      const createdUser = await tx.user.create({
        data: {
          name: profile.name.trim() || normalizedEmail.split('@')[0],
          email: normalizedEmail,
          password: null,
          categories: { createMany: { data: defaultCategories } },
          oauthAccounts: {
            create: {
              provider: adapter.provider,
              providerAccountId: profile.providerAccountId,
            },
          },
        },
        select: { id: true, tokenVersion: true, role: true },
      });
      return {
        user: { ...createdUser, deletedAt: null as Date | null, scheduledPurgeAt: null as Date | null },
        linkedExisting: false,
      };
    });

    if (result.user.deletedAt !== null) {
      throw new ForbiddenException({
        message: 'Account scheduled for deletion.',
        code: 'ACCOUNT_PENDING_DELETION',
        scheduledPurgeAt: result.user.scheduledPurgeAt,
      });
    }

    this.logger.log(
      JSON.stringify({
        event: 'oauth_login_completed',
        provider: adapter.provider,
        userId: result.user.id,
        linkedExisting: result.linkedExisting,
      }),
    );
    const accessToken = await this.generateAccessToken(
      result.user.id,
      result.user.tokenVersion,
      result.user.role,
    );
    return { accessToken };
  }

  async requestEmailOtp(dto: OtpRequestDto, clientIp: string) {
    const startedAt = Date.now();
    const normalizedEmail = dto.email.trim().toLowerCase();
    this.enforceRateLimit(this.otpRequestBuckets, FORGOT_MAX_PER_WINDOW, normalizedEmail, clientIp, startedAt);

    const user = await this.prisma.user.findFirst({
      where: { email: { equals: normalizedEmail, mode: 'insensitive' } },
      select: { id: true, email: true },
    });

    if (!user) {
      this.logger.log(JSON.stringify({ event: 'otp_requested', matched: false, elapsedMs: Date.now() - startedAt }));
      return { message: NEUTRAL_OTP_MESSAGE };
    }

    const code = String(crypto.randomInt(0, 1_000_000)).padStart(6, '0');
    const codeHash = hashResetCode(user.id, code);
    const now = new Date(startedAt);
    const expiresAt = new Date(startedAt + RESET_WINDOW_MS);

    const created = await this.prisma.$transaction(async tx => {
      await tx.emailOtpCode.updateMany({
        where: { userId: user.id, consumedAt: null },
        data: { consumedAt: now },
      });
      return tx.emailOtpCode.create({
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
        purpose: 'login',
      });
    } catch {
      await this.prisma.emailOtpCode.update({
        where: { id: created.id },
        data: { consumedAt: new Date() },
      });
      throw new ServiceUnavailableException('Could not send sign-in code. Try again later.');
    }

    this.logger.log(JSON.stringify({ event: 'otp_requested', matched: true, userId: user.id, elapsedMs: Date.now() - startedAt }));
    return { message: NEUTRAL_OTP_MESSAGE };
  }

  async verifyEmailOtp(dto: OtpVerifyDto, clientIp: string) {
    const startedAt = Date.now();
    const normalizedEmail = dto.email.trim().toLowerCase();
    this.enforceRateLimit(this.otpVerifyBuckets, RESET_MAX_PER_WINDOW, normalizedEmail, clientIp, startedAt);

    const verifiedUser = await this.prisma.$transaction(async tx => {
      const user = await tx.user.findFirst({
        where: { email: { equals: normalizedEmail, mode: 'insensitive' } },
        select: { id: true, tokenVersion: true, role: true, deletedAt: true, scheduledPurgeAt: true },
      });
      if (!user) {
        return null;
      }

      const rows = await tx.$queryRaw<LockedResetRow[]>`
        SELECT id, code_hash, attempts, expires_at, consumed_at
        FROM email_otp_codes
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
      if (active.expires_at.getTime() <= now.getTime() || active.attempts >= MAX_CODE_ATTEMPTS) {
        await tx.emailOtpCode.update({
          where: { id: active.id },
          data: { consumedAt: now },
        });
        return null;
      }

      const candidateHash = hashResetCode(user.id, dto.code);
      if (!digestsMatch(active.code_hash, candidateHash)) {
        const nextAttempts = active.attempts + 1;
        await tx.emailOtpCode.update({
          where: { id: active.id },
          data: {
            attempts: nextAttempts,
            ...(nextAttempts >= MAX_CODE_ATTEMPTS ? { consumedAt: now } : {}),
          },
        });
        return null;
      }

      await tx.emailOtpCode.update({
        where: { id: active.id },
        data: { consumedAt: now },
      });
      return user;
    });

    if (!verifiedUser) {
      this.logger.warn(JSON.stringify({ event: 'otp_rejected', elapsedMs: Date.now() - startedAt }));
      throw new BadRequestException(INVALID_OTP_MESSAGE);
    }
    if (verifiedUser.deletedAt !== null) {
      throw new ForbiddenException({
        message: 'Account scheduled for deletion.',
        code: 'ACCOUNT_PENDING_DELETION',
        scheduledPurgeAt: verifiedUser.scheduledPurgeAt,
      });
    }

    this.logger.log(JSON.stringify({ event: 'otp_verified', userId: verifiedUser.id, elapsedMs: Date.now() - startedAt }));
    const accessToken = await this.generateAccessToken(
      verifiedUser.id,
      verifiedUser.tokenVersion,
      verifiedUser.role,
    );
    return { accessToken };
  }

  async reactivateAccount(dto: ReactivateAccountDto, clientIp: string) {
    const startedAt = Date.now();
    const normalizedEmail = dto.email.trim().toLowerCase();
    this.enforceRateLimit(this.otpVerifyBuckets, RESET_MAX_PER_WINDOW, normalizedEmail, clientIp, startedAt);

    const reactivated = await this.prisma.$transaction(async tx => {
      const user = await tx.user.findFirst({
        where: { email: { equals: normalizedEmail, mode: 'insensitive' } },
        select: { id: true, tokenVersion: true, role: true, deletedAt: true, scheduledPurgeAt: true },
      });
      const now = new Date();
      if (
        !user ||
        user.deletedAt === null ||
        (user.scheduledPurgeAt !== null && user.scheduledPurgeAt.getTime() <= now.getTime())
      ) {
        return null;
      }

      const rows = await tx.$queryRaw<LockedResetRow[]>`
        SELECT id, code_hash, attempts, expires_at, consumed_at
        FROM email_otp_codes
        WHERE user_id = ${user.id}::uuid
        ORDER BY created_at DESC
        LIMIT 1
        FOR UPDATE
      `;
      const active = rows[0];
      if (!active || active.consumed_at !== null) {
        return null;
      }
      if (active.expires_at.getTime() <= now.getTime() || active.attempts >= MAX_CODE_ATTEMPTS) {
        await tx.emailOtpCode.update({
          where: { id: active.id },
          data: { consumedAt: now },
        });
        return null;
      }

      const candidateHash = hashResetCode(user.id, dto.code);
      if (!digestsMatch(active.code_hash, candidateHash)) {
        const nextAttempts = active.attempts + 1;
        await tx.emailOtpCode.update({
          where: { id: active.id },
          data: {
            attempts: nextAttempts,
            ...(nextAttempts >= MAX_CODE_ATTEMPTS ? { consumedAt: now } : {}),
          },
        });
        return null;
      }

      await tx.emailOtpCode.update({
        where: { id: active.id },
        data: { consumedAt: now },
      });
      return tx.user.update({
        where: { id: user.id },
        data: { deletedAt: null, scheduledPurgeAt: null },
        select: { id: true, tokenVersion: true, role: true },
      });
    });

    if (!reactivated) {
      throw new BadRequestException('Could not reactivate account with that code.');
    }

    this.logger.log(JSON.stringify({ event: 'account_reactivated', userId: reactivated.id }));
    const accessToken = await this.generateAccessToken(
      reactivated.id,
      reactivated.tokenVersion,
      reactivated.role,
    );
    return { accessToken };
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

  private generateAccessToken(userId: string, tokenVersion: number, role: UserRole) {
    return this.jwtService.signAsync({ sub: userId, tokenVersion, role });
  }
}
