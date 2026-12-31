import { INestApplication, ValidationPipe } from '@nestjs/common';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import type { NextFunction, Request, Response } from 'express';
import helmet from 'helmet';

const DEFAULT_ALLOWED_ORIGINS = ['http://localhost:5173', 'http://127.0.0.1:5173'];

export function parseAllowedOrigins(raw?: string): string[] {
  const source = raw?.trim() ? raw : DEFAULT_ALLOWED_ORIGINS.join(',');
  return source
    .split(',')
    .map(origin => origin.trim())
    .filter(origin => origin.length > 0 && origin !== '*');
}

export function parseTrustProxy(raw?: string): boolean | number | string | undefined {
  const trimmed = raw?.trim();
  if (!trimmed) {
    return undefined;
  }
  const lower = trimmed.toLowerCase();
  if (lower === 'true') {
    return true;
  }
  if (lower === 'false') {
    return false;
  }
  if (/^\d+$/.test(trimmed)) {
    return Number(trimmed);
  }
  return trimmed;
}

export function configureApp(
  app: INestApplication,
  envConfig: NodeJS.ProcessEnv = process.env,
): void {
  const trustProxy = parseTrustProxy(envConfig.TRUST_PROXY);
  if (trustProxy !== undefined) {
    const httpInstance = app.getHttpAdapter().getInstance() as {
      set?: (setting: string, val: unknown) => void;
    };
    httpInstance?.set?.('trust proxy', trustProxy);
  }

  const enableSwagger = envConfig.ENABLE_SWAGGER?.trim().toLowerCase() !== 'false';

  app.use(helmet({ contentSecurityPolicy: false }));

  const apiCsp = helmet.contentSecurityPolicy({
    useDefaults: false,
    directives: {
      defaultSrc: ["'none'"],
      frameAncestors: ["'none'"],
      baseUri: ["'none'"],
      formAction: ["'none'"],
    },
  });

  const swaggerCsp = helmet.contentSecurityPolicy({
    useDefaults: false,
    directives: {
      defaultSrc: ["'self'"],
      scriptSrc: ["'self'"],
      styleSrc: ["'self'", "'unsafe-inline'"],
      imgSrc: ["'self'", 'data:'],
      fontSrc: ["'self'", 'data:'],
      connectSrc: ["'self'"],
      objectSrc: ["'none'"],
      baseUri: ["'self'"],
      formAction: ["'self'"],
      frameAncestors: ["'none'"],
    },
  });

  app.use((req: Request, res: Response, next: NextFunction) => {
    const reqPath = (req.path || req.url || '').split('?')[0];
    if (enableSwagger && (reqPath === '/docs' || reqPath.startsWith('/docs/'))) {
      swaggerCsp(req, res, next);
      return;
    }
    apiCsp(req, res, next);
  });

  const allowedOrigins = new Set(parseAllowedOrigins(envConfig.ALLOWED_ORIGINS));
  const expressApp = app.getHttpAdapter().getInstance() as {
    set?: (setting: string, val: unknown) => void;
  };
  expressApp?.set?.('fincheckAllowedOrigins', allowedOrigins);
  app.enableCors({
    origin: (
      origin: string | undefined,
      callback: (err: Error | null, allow?: boolean) => void,
    ) => {
      if (!origin || allowedOrigins.has(origin)) {
        callback(null, true);
        return;
      }
      callback(null, false);
    },
    credentials: true,
  });

  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: true,
      transform: true,
    }),
  );

  if (enableSwagger) {
    const swaggerConfig = new DocumentBuilder()
      .setTitle('Fincheck API')
      .setDescription('Fincheck Personal Finance & Copilot API')
      .setVersion('1.0.0')
      .addBearerAuth()
      .build();
    const document = SwaggerModule.createDocument(app, swaggerConfig);
    SwaggerModule.setup('docs', app, document);
  }
}
