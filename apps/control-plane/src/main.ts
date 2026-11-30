import { Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module';
import { configureApp } from './app.setup';

async function bootstrap() {
  const app = await NestFactory.create(AppModule);
  configureApp(app);

  const configService = app.get(ConfigService);
  const port = configService.get<number>('port') ?? 4000;

  await app.listen(port);
  Logger.log(
    `Control Plane listening on http://127.0.0.1:${port} (Swagger: /docs)`,
    'Bootstrap',
  );
}

void bootstrap();
