import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module';
import { configureApp } from './app.setup';

async function bootstrap() {
  const app = await NestFactory.create(AppModule);
  configureApp(app, process.env);
  await app.listen(Number(process.env.PORT || 5000));
}
void bootstrap();
