import { Body, Controller, Get, HttpCode, Param, Post, Query, Req, Res } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import type { Request, Response } from 'express';
import { ActiveUserId } from 'src/shared/decorators/ActiveUserId';
import { SetPublic } from 'src/shared/decorators/SetPublic';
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

function extractClientIp(req: Request): string {
  const forwarded = req.headers['x-forwarded-for'];
  const first = Array.isArray(forwarded) ? forwarded[0] : forwarded?.split(',')[0];
  return first?.trim() || req.ip || req.socket?.remoteAddress || 'unknown';
}

function readCookie(cookieHeader: string | undefined, name: string): string | undefined {
  if (!cookieHeader) {
    return undefined;
  }
  const pairs = cookieHeader.split(';');
  for (const pair of pairs) {
    const eqIndex = pair.indexOf('=');
    if (eqIndex === -1) continue;
    const key = pair.slice(0, eqIndex).trim();
    if (key === name) {
      const value = pair.slice(eqIndex + 1).trim();
      return value.length > 0 ? value : undefined;
    }
  }
  return undefined;
}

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
  res.setHeader('Set-Cookie', parts.join('; '));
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
  res.setHeader('Set-Cookie', parts.join('; '));
}

@SetPublic()
@Controller('auth')
export class AuthController {
  constructor(private readonly authService: AuthService) {}

  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @Post('signin')
  @HttpCode(200)
  signin(@Body() signinDto: SigninDto) {
    return this.authService.signin(signinDto);
  }

  @Post('signup')
  signup(@Body() signUpDto: SignUpDto, @Req() req: Request) {
    return this.authService.signup(signUpDto, extractClientIp(req));
  }

  @Post('verify-email')
  @HttpCode(200)
  verifyEmail(@Body() dto: VerifyEmailDto, @Req() req: Request) {
    return this.authService.verifyEmail(dto, extractClientIp(req));
  }

  @Post('forgot-password')
  @HttpCode(200)
  forgotPassword(@Body() dto: ForgotPasswordDto, @Req() req: Request) {
    return this.authService.forgotPassword(dto, extractClientIp(req));
  }

  @Post('reset-password')
  @HttpCode(200)
  resetPassword(@Body() dto: ResetPasswordDto, @Req() req: Request) {
    return this.authService.resetPassword(dto, extractClientIp(req));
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
    setOAuthNonceCookie(res, nonce, Boolean(req.secure));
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
    const nonce = readCookie(req.headers.cookie, OAUTH_NONCE_COOKIE);
    clearOAuthNonceCookie(res, Boolean(req.secure));
    return this.authService.completeOAuth(provider, dto, nonce);
  }

  @Post('otp/request')
  @HttpCode(200)
  requestOtp(@Body() dto: OtpRequestDto, @Req() req: Request) {
    return this.authService.requestEmailOtp(dto, extractClientIp(req));
  }

  @Post('otp/verify')
  @HttpCode(200)
  verifyOtp(@Body() dto: OtpVerifyDto, @Req() req: Request) {
    return this.authService.verifyEmailOtp(dto, extractClientIp(req));
  }

  @Post('reactivate')
  @HttpCode(200)
  reactivate(@Body() dto: ReactivateAccountDto, @Req() req: Request) {
    return this.authService.reactivateAccount(dto, extractClientIp(req));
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
    setOAuthNonceCookie(res, nonce, Boolean(req.secure));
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
    const nonce = readCookie(req.headers.cookie, OAUTH_NONCE_COOKIE);
    clearOAuthNonceCookie(res, Boolean(req.secure));
    return this.authService.completeOAuthLink(userId, provider, dto, nonce);
  }
}
