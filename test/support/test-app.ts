import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { AppModule } from '../../src/app.module';
import { configureApp } from '../../src/app.setup';

/**
 * Boots the real AppModule against the CI Postgres service.
 * No hand-built test module: missing providers or broken wiring fail here.
 *
 * Body-parser limits are NOT configured here: `configureApp` is the single
 * parser registration point shared with `src/main.ts`, so tests and
 * production always use the same effective JSON/form limits.
 */
export async function createTestApp(): Promise<INestApplication> {
  const moduleRef = await Test.createTestingModule({
    imports: [AppModule],
  }).compile();

  const app = moduleRef.createNestApplication();
  configureApp(app);
  await app.init();
  return app;
}

export async function closeTestApp(app: INestApplication): Promise<void> {
  await app.close();
}