import { MiddlewareConsumer, Module, NestModule, RequestMethod } from '@nestjs/common';
import { JwtModule } from '@nestjs/jwt';
import type { NextFunction, Request, Response } from 'express';
import { env } from 'src/shared/config/env';
import { AuthController, clearOAuthNonceCookie, OAuthLinkController } from './auth.controller';
import { AuthService } from './auth.service';
import { OAuthProviderRegistry } from './oauth.providers';
import { configuredPasswordResetMailer, PasswordResetMailer } from './password-reset.mailer';

@Module({
  imports: [
    JwtModule.register({
      global: true,
      secret: env.jwtSecret,
      signOptions: { expiresIn: '1d' },
    }),
  ],
  controllers: [AuthController, OAuthLinkController],
  providers: [
    AuthService,
    {
      provide: OAuthProviderRegistry,
      useFactory: () => new OAuthProviderRegistry(),
    },
    {
      provide: PasswordResetMailer,
      useFactory: () => configuredPasswordResetMailer(process.env),
    },
  ],
  exports: [PasswordResetMailer, OAuthProviderRegistry],
})
export class AuthModule implements NestModule {
  configure(consumer: MiddlewareConsumer) {
    consumer
      .apply((req: Request, res: Response, next: NextFunction) => {
        clearOAuthNonceCookie(res, Boolean(req.secure));
        next();
      })
      .forRoutes(
        { path: 'auth/oauth/:provider/callback', method: RequestMethod.POST },
        { path: 'auth/oauth/:provider/link/callback', method: RequestMethod.POST },
      );
  }
}
