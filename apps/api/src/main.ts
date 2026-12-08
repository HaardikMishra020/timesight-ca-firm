import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { FastifyAdapter, NestFastifyApplication } from '@nestjs/platform-fastify';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import { AppModule } from './app.module';
import { loadConfig } from './config';
import { configurePgTypes } from './database/pg-types';
import cookie from '@fastify/cookie';

async function bootstrap() {
  const config = loadConfig();
  configurePgTypes();
  const app = await NestFactory.create<NestFastifyApplication>(AppModule, new FastifyAdapter(), {
    logger: ['error', 'warn', 'log'],
  });
  await app.register(cookie);
  // Fastify's CORS default allows only GET/HEAD/POST; the web app also saves settings (PUT),
  // edits entries (PATCH) and deletes emails and aliases (DELETE).
  app.enableCors({
    origin: config.FRONTEND_ORIGIN,
    credentials: true,
    methods: ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE'],
  });
  app.enableShutdownHooks();
  const swagger = new DocumentBuilder().setTitle('Timesight API').setVersion('0.1.0').build();
  SwaggerModule.setup('/openapi', app, SwaggerModule.createDocument(app, swagger));
  await app.listen(config.PORT, '0.0.0.0');
}

bootstrap().catch((error) => {
  // Configuration errors are safe to print; secrets are never included.
  process.stderr.write(`${error instanceof Error ? error.message : 'Startup failed'}\n`);
  process.exitCode = 1;
});
