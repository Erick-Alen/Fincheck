import { Body, Controller, Get, HttpCode, Param, Post, Query, Req } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import type { Request } from 'express';
import { ActiveUserId } from 'src/shared/decorators/ActiveUserId';
import { SetPublic } from 'src/shared/decorators/SetPublic';
import { AuthService } from './auth.service';
import { ForgotPasswordDto } from './dto/forgot-password.dto';
import { OAuthCallbackDto } from './dto/oauth-callback.dto';
import { OtpRequestDto } from './dto/otp-request.dto';
import { OtpVerifyDto } from './dto/otp-verify.dto';
import { ReactivateAccountDto } from './dto/reactivate-account.dto';
import { ResetPasswordDto } from './dto/reset-password.dto';
import { SigninDto } from './dto/signin.dto';
import { SignUpDto } from './dto/signup.dto';

function extractClientIp(req: Request): string {
  const forwarded = req.headers['x-forwarded-for'];
  const first = Array.isArray(forwarded) ? forwarded[0] : forwarded?.split(',')[0];
  return first?.trim() || req.ip || req.socket?.remoteAddress || 'unknown';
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
  signup(@Body() signUpDto: SignUpDto) {
    return this.authService.signup(signUpDto);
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
  startOAuth(@Param('provider') provider: string, @Query('redirectUri') redirectUri: string) {
    return this.authService.startOAuth(provider, redirectUri);
  }

  @Post('oauth/:provider/callback')
  @HttpCode(200)
  completeOAuth(@Param('provider') provider: string, @Body() dto: OAuthCallbackDto) {
    return this.authService.completeOAuth(provider, dto);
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
  startOAuthLink(
    @ActiveUserId() userId: string,
    @Param('provider') provider: string,
    @Query('redirectUri') redirectUri: string,
  ) {
    return this.authService.startOAuthLink(userId, provider, redirectUri);
  }

  @Post(':provider/link/callback')
  @HttpCode(200)
  completeOAuthLink(
    @ActiveUserId() userId: string,
    @Param('provider') provider: string,
    @Body() dto: OAuthCallbackDto,
  ) {
    return this.authService.completeOAuthLink(userId, provider, dto);
  }
}
