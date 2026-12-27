import { Module } from '@nestjs/common';
import { JwtModule } from '@nestjs/jwt';
import { env } from 'src/shared/config/env';
import { AuthController, OAuthLinkController } from './auth.controller';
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
export class AuthModule {}
