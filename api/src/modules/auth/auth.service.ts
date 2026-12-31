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
import { Prisma, UserRole } from '@prisma/client';
import { compare, hash } from 'bcryptjs';
import * as crypto from 'node:crypto';
import { env } from 'src/shared/config/env';
import { PrismaService } from 'src/shared/database/prisma.service';
import { UsersRepository } from 'src/shared/database/repositories/users.repositories';
import type { AuditRequestContext } from 'src/shared/http/request-context';
import { AuditLogService } from '../audit-log/audit-log.service';
import { defaultCategories } from '../categories/default-categories';
import { ForgotPasswordDto } from './dto/forgot-password.dto';
import { OAuthCallbackDto } from './dto/oauth-callback.dto';
import { OtpRequestDto } from './dto/otp-request.dto';
import { OtpVerifyDto } from './dto/otp-verify.dto';
import { ReactivateAccountDto } from './dto/reactivate-account.dto';
import { ResetPasswordDto } from './dto/reset-password.dto';
import { SigninDto } from './dto/signin.dto';
import { SignUpDto } from './dto/signup.dto';
import { VerifyEmailDto } from './dto/verify-email.dto';
import { MicrosoftClaimsError, OAuthProviderRegistry, OAuthProviderSlug } from './oauth.providers';
import { PasswordResetMailer } from './password-reset.mailer';
import { RefreshTokenService } from './refresh-token.service';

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
const INVALID_VERIFICATION_CODE_MESSAGE = 'Invalid or expired verification code.';
const DEFAULT_MAIL_TIMING_FLOOR_MS = 150;

function resolveMailTimingFloorMs(environment: NodeJS.ProcessEnv = process.env): number {
  const raw = environment.AUTH_MAIL_TIMING_FLOOR_MS?.trim();
  if (raw !== undefined && raw !== '') {
    const parsed = Number(raw);
    if (Number.isFinite(parsed) && parsed >= 0) {
      return parsed;
    }
  }
  if ((environment.NODE_ENV ?? '').trim().toLowerCase() === 'test') {
    return 0;
  }
  return DEFAULT_MAIL_TIMING_FLOOR_MS;
}

async function waitUntilTimingFloor(startedAt: number, floorMs = resolveMailTimingFloorMs()): Promise<void> {
  if (floorMs <= 0) {
    return;
  }
  const remainingMs = floorMs - (Date.now() - startedAt);
  if (remainingMs > 0) {
    await new Promise<void>(resolve => setTimeout(resolve, remainingMs));
  }
}

export const OAUTH_NONCE_COOKIE = 'fincheck_oauth_nonce';

interface OAuthStatePayload {
  kind: 'oauth_state';
  provider: string;
  codeVerifier: string;
  redirectUri: string;
  nonceHash: string;
}

interface OAuthLinkStatePayload {
  kind: 'oauth_link_state';
  provider: string;
  codeVerifier: string;
  redirectUri: string;
  userId: string;
  nonceHash: string;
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

function hashNonce(nonce: string): string {
  return crypto.createHash('sha256').update(nonce).digest('base64url');
}

function digestsMatch(leftHex: string, rightHex: string): boolean {
  const left = Buffer.from(leftHex, 'hex');
  const right = Buffer.from(rightHex, 'hex');
  return left.length === right.length && crypto.timingSafeEqual(left, right);
}

function constantTimeStringMatch(left: string, right: string): boolean {
  const leftBuf = Buffer.from(left, 'utf8');
  const rightBuf = Buffer.from(right, 'utf8');
  return leftBuf.length === rightBuf.length && crypto.timingSafeEqual(leftBuf, rightBuf);
}

function providerDisplayName(provider: OAuthProviderSlug): string {
  return provider === 'google' ? 'Google' : 'Microsoft';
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
    private readonly refreshTokens: RefreshTokenService,
    private readonly auditLog: AuditLogService,
  ) {}

  private assertNotPurged(deletedAt: Date | null, scheduledPurgeAt: Date | null) {
    if (deletedAt !== null && (!scheduledPurgeAt || scheduledPurgeAt.getTime() <= Date.now())) {
      throw new ForbiddenException({
        message: 'Account deletion grace period has expired.',
        code: 'ACCOUNT_PENDING_DELETION',
        scheduledPurgeAt,
      });
    }
  }

  async signin(signInDto: SigninDto, audit?: AuditRequestContext) {
    const { email, password } = signInDto;
    const user = await this.usersRepo.findUnique({
      where: { email },
    });
    if (!user || !user.password) {
      await this.auditLog.record({
        userId: user?.id ?? null,
        action: 'AUTH_SIGNIN_FAILED',
        outcome: 'FAILURE',
        resourceType: 'auth',
        clientIp: audit?.clientIp,
        userAgent: audit?.userAgent,
        metadata: { reason: 'invalid_credentials' },
      });
      throw new UnauthorizedException('Invalid Credentials');
    }
    const matchPassword = await compare(password, user.password);
    if (!matchPassword) {
      await this.auditLog.record({
        userId: user.id,
        action: 'AUTH_SIGNIN_FAILED',
        outcome: 'FAILURE',
        resourceType: 'auth',
        clientIp: audit?.clientIp,
        userAgent: audit?.userAgent,
        metadata: { reason: 'invalid_credentials' },
      });
      throw new UnauthorizedException('Invalid Credentials');
    }
    try {
      return await this.prisma.$transaction(async tx => {
        const rows = await tx.$queryRaw<
          Array<{
            id: string;
            token_version: number;
            role: UserRole;
            deleted_at: Date | null;
            scheduled_purge_at: Date | null;
            email_verified_at: Date | null;
          }>
        >`
          SELECT id, token_version, role, deleted_at, scheduled_purge_at, email_verified_at
          FROM users
          WHERE id = ${user.id}::uuid
          FOR UPDATE
        `;
        const lockedUser = rows[0];
        if (!lockedUser || lockedUser.token_version !== user.tokenVersion) {
          throw new UnauthorizedException('Invalid Credentials');
        }
        this.assertNotPurged(lockedUser.deleted_at, lockedUser.scheduled_purge_at);
        if (lockedUser.email_verified_at === null) {
          this.logger.warn(JSON.stringify({ event: 'signin_rejected_unverified', userId: lockedUser.id }));
          throw new ForbiddenException({
            code: 'EMAIL_NOT_VERIFIED',
            message: 'Verify your email to continue.',
          });
        }
        const session = await this.refreshTokens.issueSession(
          {
            userId: lockedUser.id,
            tokenVersion: lockedUser.token_version,
            role: lockedUser.role,
            via: 'signin',
          },
          tx,
        );
        await this.auditLog.record(
          {
            userId: lockedUser.id,
            action: 'AUTH_SIGNIN_SUCCESS',
            outcome: 'SUCCESS',
            resourceType: 'session',
            resourceId: session.familyId,
            clientIp: audit?.clientIp,
            userAgent: audit?.userAgent,
            metadata: { via: 'signin', familyId: session.familyId },
          },
          tx,
        );
        return session;
      });
    } catch (err) {
      if (err instanceof ForbiddenException) {
        const response = err.getResponse();
        const code = typeof response === 'object' && response !== null && 'code' in response
          ? String((response as { code?: unknown }).code)
          : 'forbidden';
        await this.auditLog.record({
          userId: user.id,
          action: 'AUTH_SIGNIN_FAILED',
          outcome: 'FAILURE',
          resourceType: 'auth',
          clientIp: audit?.clientIp,
          userAgent: audit?.userAgent,
          metadata: { reason: code.toLowerCase() },
        });
      }
      throw err;
    }
  }

  async signup(signUpDto: SignUpDto, clientIp = 'unknown', audit?: AuditRequestContext) {
    const startedAt = Date.now();
    const { email, name, password } = signUpDto;
    this.enforceRateLimit(this.otpRequestBuckets, FORGOT_MAX_PER_WINDOW, email, clientIp, startedAt);

    const emailTaken = await this.usersRepo.findUnique({
      where: { email },
      select: { id: true },
    });
    if (emailTaken) {
      await this.auditLog.record({
        action: 'AUTH_SIGNUP',
        outcome: 'FAILURE',
        resourceType: 'auth',
        clientIp: audit?.clientIp ?? clientIp,
        userAgent: audit?.userAgent,
        metadata: { reason: 'email_taken' },
      });
      await waitUntilTimingFloor(startedAt);
      throw new ConflictException('Email already in use');
    }
    const hashedPassword = await hash(password, 12);
    const user = await this.usersRepo.create({
      data: {
        name,
        email,
        password: hashedPassword,
        emailVerifiedAt: null,
        categories: {
          createMany: {
            data: defaultCategories,
          },
        },
      },
    });

    const code = String(crypto.randomInt(0, 1_000_000)).padStart(6, '0');
    const codeHash = hashResetCode(user.id, code);
    const now = new Date(startedAt);
    const expiresAt = new Date(startedAt + RESET_WINDOW_MS);

    const createdCode = await this.prisma.$transaction(async tx => {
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

    let delivered = true;
    try {
      await this.mailer.sendResetCode({
        to: user.email,
        code,
        expiresInMinutes: RESET_TTL_MINUTES,
        purpose: 'verify_email',
      });
    } catch {
      delivered = false;
      await this.prisma.emailOtpCode.update({
        where: { id: createdCode.id },
        data: { consumedAt: new Date() },
      });
      this.logger.error(JSON.stringify({ event: 'email_verification_delivery_failed', userId: user.id }));
    }

    this.logger.log(
      JSON.stringify({
        event: 'signup_verification_requested',
        userId: user.id,
        delivered,
      }),
    );

    await this.auditLog.record({
      userId: user.id,
      action: 'AUTH_SIGNUP',
      outcome: 'SUCCESS',
      resourceType: 'user',
      resourceId: user.id,
      clientIp: audit?.clientIp ?? clientIp,
      userAgent: audit?.userAgent,
      metadata: { delivered },
    });

    await waitUntilTimingFloor(startedAt);
    return { verificationRequired: true as const };
  }

  async verifyEmail(dto: VerifyEmailDto, clientIp: string, audit?: AuditRequestContext) {
    const startedAt = Date.now();
    this.enforceRateLimit(this.otpVerifyBuckets, RESET_MAX_PER_WINDOW, dto.email, clientIp, startedAt);

    const verifiedUser = await this.prisma.$transaction(async tx => {
      const user = await tx.user.findUnique({
        where: { email: dto.email },
        select: {
          id: true,
          password: true,
          emailVerifiedAt: true,
          tokenVersion: true,
          role: true,
          deletedAt: true,
          scheduledPurgeAt: true,
        },
      });
      if (!user || !user.password) {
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
      const codeMatches = digestsMatch(active.code_hash, candidateHash);
      const passwordMatches = await compare(dto.password, user.password);
      if (!codeMatches || !passwordMatches) {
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

      this.assertNotPurged(user.deletedAt, user.scheduledPurgeAt);

      await tx.emailOtpCode.update({
        where: { id: active.id },
        data: { consumedAt: now },
      });
      await tx.user.update({
        where: { id: user.id },
        data: {
          emailVerifiedAt: user.emailVerifiedAt ?? now,
        },
      });
      return user;
    });

    if (!verifiedUser) {
      this.logger.warn(JSON.stringify({ event: 'email_verification_rejected', elapsedMs: Date.now() - startedAt }));
      await this.auditLog.record({
        action: 'AUTH_EMAIL_VERIFIED',
        outcome: 'FAILURE',
        resourceType: 'auth',
        clientIp: audit?.clientIp ?? clientIp,
        userAgent: audit?.userAgent,
        metadata: { reason: 'invalid_code' },
      });
      throw new BadRequestException(INVALID_VERIFICATION_CODE_MESSAGE);
    }

    this.logger.log(
      JSON.stringify({
        event: 'email_verified',
        userId: verifiedUser.id,
        via: 'verify_email',
      }),
    );

    await this.auditLog.record({
      userId: verifiedUser.id,
      action: 'AUTH_EMAIL_VERIFIED',
      outcome: 'SUCCESS',
      resourceType: 'user',
      resourceId: verifiedUser.id,
      clientIp: audit?.clientIp ?? clientIp,
      userAgent: audit?.userAgent,
      metadata: { via: 'verify_email' },
    });

    return this.refreshTokens.issueSession({
      userId: verifiedUser.id,
      tokenVersion: verifiedUser.tokenVersion,
      role: verifiedUser.role,
      via: 'verify_email',
    });
  }

  async forgotPassword(dto: ForgotPasswordDto, clientIp: string, audit?: AuditRequestContext) {
    const startedAt = Date.now();
    this.enforceRateLimit(this.forgotBuckets, FORGOT_MAX_PER_WINDOW, dto.email, clientIp, startedAt);

    const user = await this.prisma.user.findUnique({
      where: { email: dto.email },
      select: { id: true, email: true },
    });

    if (!user) {
      this.logger.log(JSON.stringify({ event: 'password_reset_requested', matched: false, elapsedMs: Date.now() - startedAt }));
      await this.auditLog.record({
        action: 'AUTH_PASSWORD_RESET_REQUESTED',
        outcome: 'SUCCESS',
        resourceType: 'auth',
        clientIp: audit?.clientIp ?? clientIp,
        userAgent: audit?.userAgent,
        metadata: { matched: false },
      });
      await waitUntilTimingFloor(startedAt);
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
    await this.auditLog.record({
      userId: user.id,
      action: 'AUTH_PASSWORD_RESET_REQUESTED',
      outcome: 'SUCCESS',
      resourceType: 'user',
      resourceId: user.id,
      clientIp: audit?.clientIp ?? clientIp,
      userAgent: audit?.userAgent,
      metadata: { matched: true },
    });
    await waitUntilTimingFloor(startedAt);
    return { message: NEUTRAL_FORGOT_MESSAGE };
  }

  async resetPassword(dto: ResetPasswordDto, clientIp: string, audit?: AuditRequestContext) {
    const startedAt = Date.now();
    this.enforceRateLimit(this.resetBuckets, RESET_MAX_PER_WINDOW, dto.email, clientIp, startedAt);

    const outcome = await this.prisma.$transaction(async tx => {
      const user = await tx.user.findUnique({
        where: { email: dto.email },
        select: { id: true, password: true, emailVerifiedAt: true },
      });
      if (!user) {
        return { status: 'invalid' as const };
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
        return { status: 'invalid' as const };
      }
      if (active.expires_at.getTime() <= now.getTime() || active.attempts >= MAX_CODE_ATTEMPTS) {
        await tx.passwordResetCode.update({
          where: { id: active.id },
          data: { consumedAt: now },
        });
        return { status: 'invalid' as const };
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
        return { status: 'invalid' as const };
      }

      const samePassword = user.password ? await compare(dto.password, user.password) : false;
      if (samePassword) {
        return { status: 'same_password' as const };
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
          emailVerifiedAt: user.emailVerifiedAt ?? now,
        },
      });
      await this.refreshTokens.revokeAllForUser(user.id, tx, now);
      const newlyVerified = user.emailVerifiedAt === null;
      await this.auditLog.record(
        {
          userId: user.id,
          action: 'AUTH_PASSWORD_RESET_COMPLETED',
          outcome: 'SUCCESS',
          resourceType: 'user',
          resourceId: user.id,
          clientIp: audit?.clientIp ?? clientIp,
          userAgent: audit?.userAgent,
          metadata: { newlyVerified },
        },
        tx,
      );
      if (newlyVerified) {
        await this.auditLog.record(
          {
            userId: user.id,
            action: 'AUTH_EMAIL_VERIFIED',
            outcome: 'SUCCESS',
            resourceType: 'user',
            resourceId: user.id,
            clientIp: audit?.clientIp ?? clientIp,
            userAgent: audit?.userAgent,
            metadata: { via: 'reset_password' },
          },
          tx,
        );
      }
      return { status: 'updated' as const, userId: user.id, newlyVerified };
    });

    if (outcome.status === 'same_password') {
      this.logger.warn(JSON.stringify({ event: 'password_reset_rejected', reason: 'same_password', elapsedMs: Date.now() - startedAt }));
      await this.auditLog.record({
        action: 'AUTH_PASSWORD_RESET_FAILED',
        outcome: 'FAILURE',
        resourceType: 'auth',
        clientIp: audit?.clientIp ?? clientIp,
        userAgent: audit?.userAgent,
        metadata: { reason: 'same_password' },
      });
      throw new BadRequestException('New password must be different from your current password.');
    }

    if (outcome.status !== 'updated') {
      this.logger.warn(JSON.stringify({ event: 'password_reset_rejected', elapsedMs: Date.now() - startedAt }));
      await this.auditLog.record({
        action: 'AUTH_PASSWORD_RESET_FAILED',
        outcome: 'FAILURE',
        resourceType: 'auth',
        clientIp: audit?.clientIp ?? clientIp,
        userAgent: audit?.userAgent,
        metadata: { reason: 'invalid_code' },
      });
      throw new BadRequestException(INVALID_CODE_MESSAGE);
    }

    if (outcome.newlyVerified) {
      this.logger.log(
        JSON.stringify({
          event: 'email_verified',
          userId: outcome.userId,
          via: 'reset_password',
        }),
      );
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
    const nonce = crypto.randomBytes(32).toString('base64url');
    const nonceHash = hashNonce(nonce);

    return {
      adapter,
      redirectUri: parsedRedirect.toString(),
      codeVerifier,
      codeChallenge,
      nonce,
      nonceHash,
    };
  }

  async startOAuth(provider: string, redirectUri?: string) {
    const { adapter, redirectUri: validatedRedirectUri, codeVerifier, codeChallenge, nonce, nonceHash } =
      this.validateOAuthStart(provider, redirectUri);

    const state = await this.jwtService.signAsync(
      {
        kind: 'oauth_state',
        provider: adapter.provider,
        codeVerifier,
        redirectUri: validatedRedirectUri,
        nonceHash,
      } satisfies OAuthStatePayload,
      { secret: env.jwtSecret, expiresIn: '10m' },
    );

    return {
      authorizationUrl: adapter.buildAuthorizationUrl({
        state,
        codeChallenge,
        redirectUri: validatedRedirectUri,
      }),
      nonce,
    };
  }

  async startOAuthLink(userId: string, provider: string, redirectUri?: string) {
    const { adapter, redirectUri: validatedRedirectUri, codeVerifier, codeChallenge, nonce, nonceHash } =
      this.validateOAuthStart(provider, redirectUri);

    const state = await this.jwtService.signAsync(
      {
        kind: 'oauth_link_state',
        provider: adapter.provider,
        codeVerifier,
        redirectUri: validatedRedirectUri,
        userId,
        nonceHash,
      } satisfies OAuthLinkStatePayload,
      { secret: env.jwtSecret, expiresIn: '10m' },
    );

    return {
      authorizationUrl: adapter.buildAuthorizationUrl({
        state,
        codeChallenge,
        redirectUri: validatedRedirectUri,
      }),
      nonce,
    };
  }

  async completeOAuthLink(
    userId: string,
    provider: string,
    dto: OAuthCallbackDto,
    nonce?: string,
    audit?: AuditRequestContext,
  ) {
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
      this.logOAuthStateRejected(adapter.provider, 'signature', 'link');
      throw new BadRequestException('Invalid or expired OAuth link state.');
    }

    if (statePayload.kind !== 'oauth_link_state') {
      this.logOAuthStateRejected(adapter.provider, 'kind', 'link');
      throw new BadRequestException('Invalid or expired OAuth link state.');
    }
    if (statePayload.provider !== adapter.provider || statePayload.redirectUri !== dto.redirectUri) {
      this.logOAuthStateRejected(adapter.provider, 'redirect', 'link');
      throw new BadRequestException('Invalid or expired OAuth link state.');
    }
    if (statePayload.userId !== userId) {
      this.logOAuthStateRejected(adapter.provider, 'user_mismatch', 'link');
      throw new BadRequestException('Invalid or expired OAuth link state.');
    }
    if (!nonce) {
      this.logOAuthStateRejected(adapter.provider, 'nonce_missing', 'link');
      throw new BadRequestException('Invalid or expired OAuth link state.');
    }
    if (!statePayload.nonceHash || !constantTimeStringMatch(statePayload.nonceHash, hashNonce(nonce))) {
      this.logOAuthStateRejected(adapter.provider, 'nonce_mismatch', 'link');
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
      this.logOAuthExchangeFailure(adapter.provider, err);
      throw new ServiceUnavailableException(`Could not verify ${provider} sign-in.`);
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
      await this.auditLog.record(
        {
          userId,
          action: 'AUTH_OAUTH_LINKED',
          outcome: 'SUCCESS',
          resourceType: 'oauth_account',
          resourceId: adapter.provider,
          clientIp: audit?.clientIp,
          userAgent: audit?.userAgent,
          metadata: { provider: adapter.provider },
        },
        tx,
      );
      return 'linked' as const;
    });

    if (outcome === 'conflict') {
      this.logger.warn(JSON.stringify({ event: 'oauth_account_link_conflict', provider: adapter.provider, userId }));
      await this.auditLog.record({
        userId,
        action: 'AUTH_OAUTH_LINKED',
        outcome: 'FAILURE',
        resourceType: 'oauth_account',
        resourceId: adapter.provider,
        clientIp: audit?.clientIp,
        userAgent: audit?.userAgent,
        metadata: { provider: adapter.provider, reason: 'conflict' },
      });
      throw new ConflictException(`This ${adapter.provider} account is already linked to another Fincheck user.`);
    }

    this.logger.log(JSON.stringify({ event: 'oauth_account_linked', provider: adapter.provider, userId }));
    return { linked: true, provider: adapter.provider };
  }

  async completeOAuth(
    provider: string,
    dto: OAuthCallbackDto,
    nonce?: string,
    audit?: AuditRequestContext,
  ) {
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
      this.logOAuthStateRejected(adapter.provider, 'signature', 'login');
      throw new BadRequestException('Invalid or expired OAuth state.');
    }

    if (statePayload.kind !== 'oauth_state') {
      this.logOAuthStateRejected(adapter.provider, 'kind', 'login');
      throw new BadRequestException('Invalid or expired OAuth state.');
    }
    if (statePayload.provider !== adapter.provider || statePayload.redirectUri !== dto.redirectUri) {
      this.logOAuthStateRejected(adapter.provider, 'redirect', 'login');
      throw new BadRequestException('Invalid or expired OAuth state.');
    }
    if (!nonce) {
      this.logOAuthStateRejected(adapter.provider, 'nonce_missing', 'login');
      throw new BadRequestException('Invalid or expired OAuth state.');
    }
    if (!statePayload.nonceHash || !constantTimeStringMatch(statePayload.nonceHash, hashNonce(nonce))) {
      this.logOAuthStateRejected(adapter.provider, 'nonce_mismatch', 'login');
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
      this.logOAuthExchangeFailure(adapter.provider, err);
      throw new ServiceUnavailableException(`Could not verify ${provider} sign-in.`);
    }

    let result:
      | {
          kind: 'ok';
          user: {
            id: string;
            tokenVersion: number;
            role: UserRole;
            deletedAt: Date | null;
            scheduledPurgeAt: Date | null;
          };
          createdUser: boolean;
        }
      | { kind: 'unverified_email' }
      | { kind: 'existing_account' };

    try {
      result = await this.prisma.$transaction(async tx => {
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
          return { kind: 'ok' as const, user: existingLink.user, createdUser: false };
        }

        if (!profile.verifiedEmail) {
          return { kind: 'unverified_email' as const };
        }

        const existingUser = await tx.user.findUnique({
          where: { email: profile.verifiedEmail },
          select: { id: true },
        });
        if (existingUser) {
          return { kind: 'existing_account' as const };
        }

        const now = new Date();
        const createdUser = await tx.user.create({
          data: {
            name: profile.name.trim() || profile.verifiedEmail.split('@')[0],
            email: profile.verifiedEmail,
            password: null,
            emailVerifiedAt: now,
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
          kind: 'ok' as const,
          user: { ...createdUser, deletedAt: null as Date | null, scheduledPurgeAt: null as Date | null },
          createdUser: true,
        };
      });
    } catch (err) {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
        result = { kind: 'existing_account' };
      } else {
        throw err;
      }
    }

    if (result.kind === 'unverified_email') {
      await this.auditLog.record({
        action: 'AUTH_OAUTH_LOGIN_FAILED',
        outcome: 'FAILURE',
        resourceType: 'oauth_account',
        resourceId: adapter.provider,
        clientIp: audit?.clientIp,
        userAgent: audit?.userAgent,
        metadata: { provider: adapter.provider, reason: 'unverified_email' },
      });
      throw new BadRequestException('Verified email is required for social sign-in.');
    }

    if (result.kind === 'existing_account') {
      this.logger.warn(
        JSON.stringify({
          event: 'oauth_login_rejected_existing_account',
          provider: adapter.provider,
        }),
      );
      await this.auditLog.record({
        action: 'AUTH_OAUTH_LOGIN_FAILED',
        outcome: 'FAILURE',
        resourceType: 'oauth_account',
        resourceId: adapter.provider,
        clientIp: audit?.clientIp,
        userAgent: audit?.userAgent,
        metadata: { provider: adapter.provider, reason: 'existing_account' },
      });
      throw new ConflictException({
        code: 'OAUTH_ACCOUNT_EXISTS',
        message: `An account with this email already exists. Sign in with your password or an email code, then connect ${providerDisplayName(adapter.provider)} from Connected accounts.`,
      });
    }

    this.assertNotPurged(result.user.deletedAt, result.user.scheduledPurgeAt);

    this.logger.log(
      JSON.stringify({
        event: 'oauth_login_completed',
        provider: adapter.provider,
        userId: result.user.id,
        createdUser: result.createdUser,
      }),
    );
    const session = await this.refreshTokens.issueSession({
      userId: result.user.id,
      tokenVersion: result.user.tokenVersion,
      role: result.user.role,
      via: 'oauth',
    });
    await this.auditLog.record({
      userId: result.user.id,
      action: 'AUTH_OAUTH_LOGIN_COMPLETED',
      outcome: 'SUCCESS',
      resourceType: 'oauth_account',
      resourceId: adapter.provider,
      clientIp: audit?.clientIp,
      userAgent: audit?.userAgent,
      metadata: {
        provider: adapter.provider,
        createdUser: result.createdUser,
        linkedExisting: false,
        familyId: session.familyId,
      },
    });
    return session;
  }

  async requestEmailOtp(dto: OtpRequestDto, clientIp: string, audit?: AuditRequestContext) {
    const startedAt = Date.now();
    this.enforceRateLimit(this.otpRequestBuckets, FORGOT_MAX_PER_WINDOW, dto.email, clientIp, startedAt);

    const user = await this.prisma.user.findUnique({
      where: { email: dto.email },
      select: { id: true, email: true },
    });

    if (!user) {
      this.logger.log(JSON.stringify({ event: 'otp_requested', matched: false, elapsedMs: Date.now() - startedAt }));
      await this.auditLog.record({
        action: 'AUTH_OTP_REQUESTED',
        outcome: 'SUCCESS',
        resourceType: 'auth',
        clientIp: audit?.clientIp ?? clientIp,
        userAgent: audit?.userAgent,
        metadata: { matched: false },
      });
      await waitUntilTimingFloor(startedAt);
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
    await this.auditLog.record({
      userId: user.id,
      action: 'AUTH_OTP_REQUESTED',
      outcome: 'SUCCESS',
      resourceType: 'user',
      resourceId: user.id,
      clientIp: audit?.clientIp ?? clientIp,
      userAgent: audit?.userAgent,
      metadata: { matched: true },
    });
    await waitUntilTimingFloor(startedAt);
    return { message: NEUTRAL_OTP_MESSAGE };
  }

  async verifyEmailOtp(dto: OtpVerifyDto, clientIp: string, audit?: AuditRequestContext) {
    const startedAt = Date.now();
    this.enforceRateLimit(this.otpVerifyBuckets, RESET_MAX_PER_WINDOW, dto.email, clientIp, startedAt);

    const verifiedUser = await this.prisma.$transaction(async tx => {
      const user = await tx.user.findUnique({
        where: { email: dto.email },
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
      await this.auditLog.record({
        action: 'AUTH_OTP_FAILED',
        outcome: 'FAILURE',
        resourceType: 'auth',
        clientIp: audit?.clientIp ?? clientIp,
        userAgent: audit?.userAgent,
        metadata: { reason: 'invalid_code' },
      });
      throw new BadRequestException(INVALID_OTP_MESSAGE);
    }
    this.assertNotPurged(verifiedUser.deletedAt, verifiedUser.scheduledPurgeAt);

    this.logger.log(JSON.stringify({ event: 'otp_verified', userId: verifiedUser.id, elapsedMs: Date.now() - startedAt }));
    const session = await this.refreshTokens.issueSession({
      userId: verifiedUser.id,
      tokenVersion: verifiedUser.tokenVersion,
      role: verifiedUser.role,
      via: 'otp',
    });
    await this.auditLog.record({
      userId: verifiedUser.id,
      action: 'AUTH_OTP_VERIFIED',
      outcome: 'SUCCESS',
      resourceType: 'session',
      resourceId: session.familyId,
      clientIp: audit?.clientIp ?? clientIp,
      userAgent: audit?.userAgent,
      metadata: { via: 'otp', familyId: session.familyId },
    });
    return session;
  }

  async reactivateAccount(dto: ReactivateAccountDto, clientIp: string, audit?: AuditRequestContext) {
    const startedAt = Date.now();
    this.enforceRateLimit(this.otpVerifyBuckets, RESET_MAX_PER_WINDOW, dto.email, clientIp, startedAt);

    const reactivated = await this.prisma.$transaction(async tx => {
      const user = await tx.user.findUnique({
        where: { email: dto.email },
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
    await this.auditLog.record({
      userId: reactivated.id,
      action: 'USER_ACCOUNT_REACTIVATED',
      outcome: 'SUCCESS',
      resourceType: 'user',
      resourceId: reactivated.id,
      clientIp: audit?.clientIp ?? clientIp,
      userAgent: audit?.userAgent,
      metadata: { via: 'otp' },
    });
    return this.refreshTokens.issueSession({
      userId: reactivated.id,
      tokenVersion: reactivated.tokenVersion,
      role: reactivated.role,
      via: 'reactivate',
    });
  }

  refresh(rawToken: string | undefined, audit?: AuditRequestContext) {
    return this.refreshTokens.rotateRefreshToken(rawToken, audit);
  }

  signout(rawToken: string | undefined, audit?: AuditRequestContext) {
    return this.refreshTokens.revokeFamilyByRawToken(rawToken, audit);
  }

  private logOAuthStateRejected(
    provider: OAuthProviderSlug,
    reason: 'signature' | 'kind' | 'redirect' | 'nonce_missing' | 'nonce_mismatch' | 'user_mismatch',
    flow: 'login' | 'link',
  ) {
    this.logger.warn(
      JSON.stringify({
        event: 'oauth_state_rejected',
        provider,
        reason,
        flow,
      }),
    );
  }

  private logOAuthExchangeFailure(provider: OAuthProviderSlug, err: unknown) {
    if (err instanceof MicrosoftClaimsError) {
      this.logger.warn(
        JSON.stringify({
          event: 'oauth_microsoft_claims_rejected',
          reason: err.reason,
        }),
      );
      return;
    }
    this.logger.warn(
      JSON.stringify({
        event: 'oauth_exchange_failed',
        provider,
        reason: err instanceof Error ? err.message : 'unknown',
      }),
    );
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
}
