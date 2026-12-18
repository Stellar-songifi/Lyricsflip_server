import { runtimeEnv } from '../src/config/runtime-env';
import { configureApp } from '../src/app.setup';
import { Test, TestingModule } from '@nestjs/testing';
import { INestApplication } from '@nestjs/common';
import * as request from 'supertest';
import { App } from 'supertest/types';
import { AppModule } from './../src/app.module';

describe('AppController (e2e)', () => {
  let app: INestApplication<App>;

  beforeEach(async () => {
    const moduleFixture: TestingModule = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();

    app = moduleFixture.createNestApplication();
    configureApp(app);
    await app.init();
  });

  it('/ (GET)', () => {
    return request(app.getHttpServer())
      .get('/')
      .expect(200)
      .expect('Hello World!');
  });

  describe('CORS', () => {
    const allowedOrigin = 'http://localhost:3000';
    const secondAllowedOrigin = 'http://localhost:4000';
    const disallowedOrigin = 'http://evil.example.com';

    beforeEach(async () => {
      runtimeEnv().FRONTEND_URL = `${allowedOrigin}, ${secondAllowedOrigin}`;
      await app.close();

      const moduleFixture: TestingModule = await Test.createTestingModule({
        imports: [AppModule],
      }).compile();

      app = moduleFixture.createNestApplication();
      configureApp(app);
      await app.init();
    });

    it('allows preflight requests from a configured origin', () => {
      return request(app.getHttpServer())
        .options('/')
        .set('Origin', allowedOrigin)
        .set('Access-Control-Request-Method', 'GET')
        .expect(204)
        .expect((res) => {
          const header = res.headers['access-control-allow-origin'];
          expect(typeof header).toBe('string');
          expect(header).toBe(allowedOrigin);
        });
    });

    it('allows preflight requests from the second configured origin', () => {
      return request(app.getHttpServer())
        .options('/')
        .set('Origin', secondAllowedOrigin)
        .set('Access-Control-Request-Method', 'GET')
        .expect(204)
        .expect((res) => {
          const header = res.headers['access-control-allow-origin'];
          expect(typeof header).toBe('string');
          expect(header).toBe(secondAllowedOrigin);
        });
    });

    it('does not allow requests from a disallowed origin', () => {
      return request(app.getHttpServer())
        .options('/')
        .set('Origin', disallowedOrigin)
        .set('Access-Control-Request-Method', 'GET')
        .expect((res) => {
          expect(res.headers['access-control-allow-origin']).toBeUndefined();
        });
    });
  });
});
