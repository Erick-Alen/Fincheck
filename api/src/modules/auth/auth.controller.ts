import {
  Body,
  Controller,
  ForbiddenException,
  Get,
  HttpCode,
  Logger,
  Param,
  Post,
  Query,
  Req,
  Res,
} from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import type { Request, Response } from 'express';
import { parseAllowedOrigins } from 'src/app.setup';
import { ActiveUserId } from 'src/shared/decorators/ActiveUserId';
import { SetPublic } from 'src/shared/decorators/SetPublic';
import {
  clearRefreshTokenCookie,
  isSecureCookieRequest,
  readCookie,
  REFRESH_TOKEN_COOKIE,
  setCookieHeader,
  setRefreshTokenCookie,
} from 'src/shared/http/cookies';
import { extractAuditContext } from 'src/shared/http/request-context';
import { AuditLogService } from '../audit-log/audit-log.service';
import { AuthService, OAUTH_NONCE_COOKIE } from './auth.service';
import { ForgotPasswordDto } from './dto/forgot-password.dto';
import { OAuthCallbackDto } from './dto/oauth-callback.dto';
import { OtpRequestDto } from './dto/otp-request.dto';
import { OtpVerifyDto } from './dto/otp-verify.dto';
import { ReactivateAccountDto } from './dto/reactivate-account.dto';
import { ResetPasswordDto } from './dto/reset-password.dto';
import { SigninDto } from './dto/signin.dto';
import { SignUpDto } from './dto/signup.dto';
import { VerifyEmailDto } from './dto/verify-email.dto';

const OAUTH_NONCE_MAX_AGE_SECONDS = 600;
const OAUTH_NONCE_PATH = '/auth/oauth';

function setOAuthNonceCookie(res: Response, nonce: string, secure: boolean): void {
  const parts = [
    `${OAUTH_NONCE_COOKIE}=${nonce}`,
    `Max-Age=${OAUTH_NONCE_MAX_AGE_SECONDS}`,
    `Path=${OAUTH_NONCE_PATH}`,
    'HttpOnly',
    'SameSite=Lax',
  ];
  if (secure) {
    parts.push('Secure');
  }
  setCookieHeader(res, OAUTH_NONCE_COOKIE, parts.join('; '));
}

export function clearOAuthNonceCookie(res: Response, secure: boolean): void {
  const parts = [
    `${OAUTH_NONCE_COOKIE}=`,
    'Max-Age=0',
    `Path=${OAUTH_NONCE_PATH}`,
    'HttpOnly',
    'SameSite=Lax',
  ];
  if (secure) {
    parts.push('Secure');
  }
  setCookieHeader(res, OAUTH_NONCE_COOKIE, parts.join('; '));
}

@SetPublic()
@Controller('auth')
export class AuthController {
  private readonly logger = new Logger(AuthController.name);

  constructor(
    private readonly authService: AuthService,
    private readonly auditLog: AuditLogService,
  ) {}

  private async assertCsrf(req: Request, route: string): Promise<void> {
    const audit = extractAuditContext(req);
    const csrfHeader = req.headers['x-fincheck-csrf'];
    if (csrfHeader !== '1') {
      this.logger.warn(JSON.stringify({ event: 'auth_csrf_rejected', route, reason: 'missing_header' }));
      await this.auditLog.record({
        action: 'AUTH_CSRF_REJECTED',
        outcome: 'FAILURE',
        resourceType: 'auth',
        clientIp: audit.clientIp,
        userAgent: audit.userAgent,
        metadata: { route, reason: 'missing_header' },
      });
      throw new ForbiddenException({
        code: 'CSRF_CHECK_FAILED',
        message: 'Missing or invalid CSRF header.',
      });
    }

    const originHeader = req.headers.origin;
    const origin = Array.isArray(originHeader) ? originHeader[0] : originHeader;
    if (origin) {
      const configuredOrigins = req.app?.get?.('fincheckAllowedOrigins') as Set<string> | undefined;
      const allowedOrigins =
        configuredOrigins instanceof Set
          ? configuredOrigins
          : new Set(parseAllowedOrigins(process.env.ALLOWED_ORIGINS));
      if (!allowedOrigins.has(origin)) {
        this.logger.warn(JSON.stringify({ event: 'auth_csrf_rejected', route, reason: 'disallowed_origin' }));
        await this.auditLog.record({
          action: 'AUTH_CSRF_REJECTED',
          outcome: 'FAILURE',
          resourceType: 'auth',
          clientIp: audit.clientIp,
          userAgent: audit.userAgent,
          metadata: { route, reason: 'disallowed_origin' },
        });
        throw new ForbiddenException({
          code: 'CSRF_CHECK_FAILED',
          message: 'Missing or invalid CSRF header.',
        });
      }
    }
  }

  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @Post('signin')
  @HttpCode(200)
  async signin(
    @Body() signinDto: SigninDto,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    const session = await this.authService.signin(signinDto, extractAuditContext(req));
    setRefreshTokenCookie(res, session.refreshToken, session.refreshMaxAgeSeconds, isSecureCookieRequest(req));
    return { accessToken: session.accessToken };
  }

  @Post('signup')
  signup(@Body() signUpDto: SignUpDto, @Req() req: Request) {
    const audit = extractAuditContext(req);
    return this.authService.signup(signUpDto, audit.clientIp ?? 'unknown', audit);
  }

  @Post('verify-email')
  @HttpCode(200)
  async verifyEmail(
    @Body() dto: VerifyEmailDto,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    const audit = extractAuditContext(req);
    const session = await this.authService.verifyEmail(dto, audit.clientIp ?? 'unknown', audit);
    setRefreshTokenCookie(res, session.refreshToken, session.refreshMaxAgeSeconds, isSecureCookieRequest(req));
    return { accessToken: session.accessToken };
  }

  @Post('forgot-password')
  @HttpCode(200)
  forgotPassword(@Body() dto: ForgotPasswordDto, @Req() req: Request) {
    const audit = extractAuditContext(req);
    return this.authService.forgotPassword(dto, audit.clientIp ?? 'unknown', audit);
  }

  @Post('reset-password')
  @HttpCode(200)
  async resetPassword(
    @Body() dto: ResetPasswordDto,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    const audit = extractAuditContext(req);
    const result = await this.authService.resetPassword(dto, audit.clientIp ?? 'unknown', audit);
    clearRefreshTokenCookie(res, isSecureCookieRequest(req));
    return result;
  }

  @Get('providers')
  listProviders() {
    return this.authService.listProviders();
  }

  @Get('oauth/:provider/start')
  async startOAuth(
    @Param('provider') provider: string,
    @Query('redirectUri') redirectUri: string,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    const { authorizationUrl, nonce } = await this.authService.startOAuth(provider, redirectUri);
    setOAuthNonceCookie(res, nonce, isSecureCookieRequest(req));
    return { authorizationUrl };
  }

  @Post('oauth/:provider/callback')
  @HttpCode(200)
  async completeOAuth(
    @Param('provider') provider: string,
    @Body() dto: OAuthCallbackDto,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    const secure = isSecureCookieRequest(req);
    const nonce = readCookie(req.headers.cookie, OAUTH_NONCE_COOKIE);
    clearOAuthNonceCookie(res, secure);
    const session = await this.authService.completeOAuth(provider, dto, nonce, extractAuditContext(req));
    setRefreshTokenCookie(res, session.refreshToken, session.refreshMaxAgeSeconds, secure);
    return { accessToken: session.accessToken };
  }

  @Post('otp/request')
  @HttpCode(200)
  requestOtp(@Body() dto: OtpRequestDto, @Req() req: Request) {
    const audit = extractAuditContext(req);
    return this.authService.requestEmailOtp(dto, audit.clientIp ?? 'unknown', audit);
  }

  @Post('otp/verify')
  @HttpCode(200)
  async verifyOtp(
    @Body() dto: OtpVerifyDto,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    const audit = extractAuditContext(req);
    const session = await this.authService.verifyEmailOtp(dto, audit.clientIp ?? 'unknown', audit);
    setRefreshTokenCookie(res, session.refreshToken, session.refreshMaxAgeSeconds, isSecureCookieRequest(req));
    return { accessToken: session.accessToken };
  }

  @Post('reactivate')
  @HttpCode(200)
  async reactivate(
    @Body() dto: ReactivateAccountDto,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    const audit = extractAuditContext(req);
    const session = await this.authService.reactivateAccount(dto, audit.clientIp ?? 'unknown', audit);
    setRefreshTokenCookie(res, session.refreshToken, session.refreshMaxAgeSeconds, isSecureCookieRequest(req));
    return { accessToken: session.accessToken };
  }

  @Throttle({ default: { limit: 30, ttl: 60_000 } })
  @Post('refresh')
  @HttpCode(200)
  async refresh(@Req() req: Request, @Res({ passthrough: true }) res: Response) {
    await this.assertCsrf(req, '/auth/refresh');
    const secure = isSecureCookieRequest(req);
    const rawToken = readCookie(req.headers.cookie, REFRESH_TOKEN_COOKIE);
    try {
      const session = await this.authService.refresh(rawToken, extractAuditContext(req));
      setRefreshTokenCookie(res, session.refreshToken, session.refreshMaxAgeSeconds, secure);
      return { accessToken: session.accessToken };
    } catch (err) {
      clearRefreshTokenCookie(res, secure);
      throw err;
    }
  }

  @Post('signout')
  @HttpCode(204)
  async signout(@Req() req: Request, @Res({ passthrough: true }) res: Response) {
    await this.assertCsrf(req, '/auth/signout');
    const rawToken = readCookie(req.headers.cookie, REFRESH_TOKEN_COOKIE);
    await this.authService.signout(rawToken, extractAuditContext(req));
    clearRefreshTokenCookie(res, isSecureCookieRequest(req));
  }
}

@Controller('auth/oauth')
export class OAuthLinkController {
  constructor(private readonly authService: AuthService) {}

  @Get(':provider/link/start')
  async startOAuthLink(
    @ActiveUserId() userId: string,
    @Param('provider') provider: string,
    @Query('redirectUri') redirectUri: string,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    const { authorizationUrl, nonce } = await this.authService.startOAuthLink(userId, provider, redirectUri);
    setOAuthNonceCookie(res, nonce, isSecureCookieRequest(req));
    return { authorizationUrl };
  }

  @Post(':provider/link/callback')
  @HttpCode(200)
  async completeOAuthLink(
    @ActiveUserId() userId: string,
    @Param('provider') provider: string,
    @Body() dto: OAuthCallbackDto,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    const secure = isSecureCookieRequest(req);
    const nonce = readCookie(req.headers.cookie, OAUTH_NONCE_COOKIE);
    clearOAuthNonceCookie(res, secure);
    return this.authService.completeOAuthLink(userId, provider, dto, nonce, extractAuditContext(req));
  }
}
