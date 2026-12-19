import './tracing';
import { ConfigService } from '@nestjs/config';
import { NestFactory } from '@nestjs/core';
import { NestExpressApplication } from '@nestjs/platform-express';
import helmet from 'helmet';
import { helmetOptions } from './common/security/helmet.config';
import { AppModule } from './app.module';
import { SwaggerModule } from '@nestjs/swagger';
import { buildOpenApiDocument, configureApiRouting } from './app.openapi';
import { createHttpMetricsMiddleware } from './metrics/http-metrics.middleware';
import { MetricsService } from './metrics/metrics.service';
import { LoggerService } from './common/services/logger.service';
import { configureApp } from './app.setup';
import { RedisIoAdapter } from './realtime/redis-io.adapter';
import { runProductionSafetyCheck } from './config/production-safety.check';
import { allowsWebSocketWithoutOrigin } from './common/security/cors';
import { validateHttpTimeouts } from './config/env.validation';

/**
 * JSON and urlencoded body size limit. Override with HTTP_BODY_LIMIT
 * (any value accepted by the body-parser `limit` option, e.g. "100kb").
 */
const DEFAULT_BODY_LIMIT = '100kb';

async function bootstrap() {
  // Refuse to start in production when unsafe settings are detected. This runs
  // before the Nest app is created so a misconfigured deployment fails fast
  // with a single error naming every offending setting.
  if (process.env.NODE_ENV === 'production') {
    const problems = runProductionSafetyCheck(process.env);
    if (problems.length > 0) {
      throw new Error(
        `Refusing to start in production due to unsafe configuration:\n- ${problems.join('\n- ')}`,
      );
    }
  }

  // Resolve and validate all HTTP timeout settings together before the app is
  // created so zero or reversed durations fail fast at startup.
  const {
    requestTimeoutMs,
    headersTimeoutMs,
    keepAliveTimeoutMs,
  } = validateHttpTimeouts(process.env);

  // Instantiate the Winston logger before the app so bootstrap messages
  // also go through it.
  const winstonLogger = new LoggerService();
  winstonLogger.log(
    `WebSocket connections without an Origin header are ${
      allowsWebSocketWithoutOrigin() ? 'allowed' : 'rejected'
    }`,
    'Bootstrap',
  );

  const app = await NestFactory.create<NestExpressApplication>(AppModule, {
    // Suppress Nest's default console logger; our Winston instance takes over.
    bufferLogs: true,
  });

  // Register Winston as the app-wide logger (replaces Nest's default).
  app.useLogger(winstonLogger);
  app.flushLogs();

  // Enable NestJS lifecycle shutdown hooks so SIGTERM/SIGINT trigger
  // onApplicationShutdown() on services that implement it (e.g.
  // InFlightSettlementTracker drains in-flight settlements before exit).
  app.enableShutdownHooks();

  // Explicit body parser limits. Requests above these sizes are rejected with
  // 413 before reaching any handler. Multipart uploads are handled separately
  // (see issue 27).
  const bodyLimit = process.env.HTTP_BODY_LIMIT || DEFAULT_BODY_LIMIT;
  app.useBodyParser('json', { limit: bodyLimit });
  app.useBodyParser('urlencoded', { limit: bodyLimit, extended: true });

  // Realtime events fan out through Redis when REDIS_URL is set, so every
  // instance can reach every connected player.
  const config = app.get(ConfigService);
  const ioAdapter = new RedisIoAdapter(app, config);
  const redisUrl = config.get<string>('REDIS_URL');
  if (redisUrl) await ioAdapter.connectToRedis(redisUrl);
  app.useWebSocketAdapter(ioAdapter);

  // HTTP metrics for every response, including guard and pipe rejections
  // and 404s, labelled by route template (#361). Registered before any route
  // so it sees every request.
  app.use(createHttpMetricsMiddleware(app.get(MetricsService)));

  // Global validation pipe and response serializer (shared with e2e tests)
  configureApp(app);

  // All API routes are served under /api/v1/... with URI versioning. Health
  // probes and the Swagger UI stay outside the prefix. Shared with
  // `npm run openapi:export` so the exported document has the same paths.
  configureApiRouting(app);

  // Behind a load balancer, set TRUST_PROXY (e.g. 1 for one hop) so rate
  // limiting sees the real client IP instead of the proxy's.
  if (process.env.TRUST_PROXY) {
    const hops = Number(process.env.TRUST_PROXY);
    app.set('trust proxy', Number.isNaN(hops) ? process.env.TRUST_PROXY : hops);
  }

  app.disable('x-powered-by');
  app.use(helmet(helmetOptions));

  // Swagger is opt-in via SWAGGER_ENABLED and defaults to off in production so
  // the API surface is not publicly documented unless explicitly intended.
  const swaggerEnabled =
    process.env.SWAGGER_ENABLED !== undefined
      ? process.env.SWAGGER_ENABLED === 'true'
      : process.env.NODE_ENV !== 'production';

  if (swaggerEnabled) {
    // Swagger UI — served at /api/docs (outside the versioned prefix)
    const document = buildOpenApiDocument(app);
    SwaggerModule.setup('api/docs', app, document, {
      swaggerOptions: {
        persistAuthorization: true,
      },
    });
  }

  // CORS is registered once by configureApp() above, which runs before the
  // server starts listening so the configuration is applied to the running
  // HTTP adapter.

  // Server timeouts. Slow clients that trickle headers or bodies are cut off
  // at requestTimeout / headersTimeout. keepAliveTimeout is deliberately set
  // above the load balancer's idle timeout (AWS ALB default 60s) to avoid
  // intermittent 502s from reusing sockets the server has already closed.
  // See docs/DEPLOYMENT.md for the recommended load balancer settings.
  const httpServer = app.getHttpServer();
  httpServer.requestTimeout = requestTimeoutMs;
  httpServer.headersTimeout = headersTimeoutMs;
  httpServer.keepAliveTimeout = keepAliveTimeoutMs;

  const port = process.env.PORT ?? 3000;
  // All interfaces by default: inside a container, localhost is only the
  // loopback interface, so the published port would receive nothing.
  const host = process.env.HOST || '0.0.0.0';
  await app.listen(port, host);

  // The address the server actually bound, not the one that was requested.
  winstonLogger.log(
    `Application is running on ${await app.getUrl()} (bound to ${host}:${port})`,
    'Bootstrap',
  );
}
bootstrap();
