import { INestApplication, ValidationPipe } from '@nestjs/common';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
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

  app.use(helmet());

  const allowedOrigins = new Set(parseAllowedOrigins(envConfig.ALLOWED_ORIGINS));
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

  const enableSwagger = envConfig.ENABLE_SWAGGER?.trim().toLowerCase() !== 'false';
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
