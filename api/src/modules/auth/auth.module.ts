import { MiddlewareConsumer, Module, NestModule, RequestMethod } from '@nestjs/common';
import { JwtModule } from '@nestjs/jwt';
import type { NextFunction, Request, Response } from 'express';
import { env } from 'src/shared/config/env';
import { isSecureCookieRequest } from 'src/shared/http/cookies';
import { AuthController, clearOAuthNonceCookie, OAuthLinkController } from './auth.controller';
import { AuthService } from './auth.service';
import { OAuthProviderRegistry } from './oauth.providers';
import { configuredPasswordResetMailer, PasswordResetMailer } from './password-reset.mailer';
import { getAccessTokenTtl, RefreshTokenService } from './refresh-token.service';

@Module({
  imports: [
    JwtModule.register({
      global: true,
      secret: env.jwtSecret,
      signOptions: { expiresIn: getAccessTokenTtl() },
    }),
  ],
  controllers: [AuthController, OAuthLinkController],
  providers: [
    AuthService,
    RefreshTokenService,
    {
      provide: OAuthProviderRegistry,
      useFactory: () => new OAuthProviderRegistry(),
    },
    {
      provide: PasswordResetMailer,
      useFactory: () => configuredPasswordResetMailer(process.env),
    },
  ],
  exports: [PasswordResetMailer, OAuthProviderRegistry, RefreshTokenService],
})
export class AuthModule implements NestModule {
  configure(consumer: MiddlewareConsumer) {
    consumer
      .apply((req: Request, res: Response, next: NextFunction) => {
        clearOAuthNonceCookie(res, isSecureCookieRequest(req));
        next();
      })
      .forRoutes(
        { path: 'auth/oauth/:provider/callback', method: RequestMethod.POST },
        { path: 'auth/oauth/:provider/link/callback', method: RequestMethod.POST },
      );
  }
}
