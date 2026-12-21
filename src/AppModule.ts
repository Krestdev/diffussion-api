import { Module, NestModule, MiddlewareConsumer } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { ConfigModule } from '@nestjs/config';
import { ScheduleModule } from '@nestjs/schedule';
import { ThrottlerModule, ThrottlerGuard } from '@nestjs/throttler';
import { randomUUID } from 'crypto';
import { ClsModule, ClsMiddleware } from 'nestjs-cls';
import { ActivityModule } from './activity/activity.module';
import { AdministrationModule } from './administration/administration.module';
import { AnalysisModule } from './analysis/analysis.module';
import { AppController } from './app.controller';
import { RequestWithId, ResponseLike, NextFn } from './app.module';
import { AppService } from './app.service';
import { AuthModule } from './auth/auth.module';
import { AppConfigModule } from './config/app-config.service';
import { CoreModule } from './core/core.module';
import { SessionStoreModule } from './session-store/session-store.module';
import { AccessModule } from './auth/access/access.module';
import { LoggerMiddleware } from './common/middleware/logger.middleware';
import { DashboardModule } from './dashboard/dashboard.module';
import { DatabaseModule } from './database/database.module';
import { WorkflowModule } from './workflow/workflow.module';
import { DocumentsModule } from './documents/documents.module';
import { DomainModule } from './domain/domain.module';
import { InstructionsModule } from './instructions/instructions.module';
import { DbLogger } from './logging/db.logger';
import { MailModule } from './mail/mail.module';
import { McpModule } from './mcp/mcp.module';
import { NotificationsModule } from './notifications/notifications.module';
import { PortalModule } from './portal/portal.module';
// After the core and auth modules: the guards' imports resolve in that order (ESM cycle).
import { TimeSpentModule } from './time-spent/time-spent.controller';
import { RealtimeModule } from './realtime/realtime.module';
import { ReferentialsModule } from './referentials/referentials.module';
import { StorageModule } from './storage/storage.module';
import { SupportModule } from './support/support.module';

@Module({
  imports: [
    ClsModule.forRoot({
      middleware: { mount: false },
      global: true,
    }),
    ConfigModule.forRoot({ isGlobal: true }),
    // Timed jobs (@Cron): reminders of stalled validations, the 08:00 digest (as EXPENZO).
    ScheduleModule.forRoot(),
    // Global rate limiting: 100 requests per minute per IP by default.
    // Sensitive routes (auth) override this with a tighter @Throttle({...}).
    ThrottlerModule.forRoot([
      {
        ttl: 60_000, // 1-minute window (ms)
        limit: 100, // max requests per window per client IP
      },
    ]),
    DatabaseModule,
    WorkflowModule,
    // The CREAPP core: settings, shared session store, token checks and
    // the directory sync (companies = core tenants, people).
    AppConfigModule,
    SessionStoreModule,
    CoreModule,
    MailModule,
    // Global: every domain module can inject ActivityService directly to
    // record its own business events. The first record() call in a request
    // is automatically promoted to root in the audit-log view.
    ActivityModule,
    AuthModule,
    AccessModule,
    ReferentialsModule,
    InstructionsModule,
    DomainModule,
    AdministrationModule,
    NotificationsModule,
    DocumentsModule,
    StorageModule,
    AnalysisModule,
    DashboardModule,
    // The core's "Accueil du portail": what waits for the person (GET /api/v1/portal/summary, C6).
    PortalModule,
    // « Temps passé » (owner 2026-11-29): heartbeats, the users table, contract C10.
    TimeSpentModule,
    SupportModule,
    RealtimeModule,
    // The Whass AI assistant's door into the API (POST /api/v1/mcp), MCP_TOOL_LEVELS.
    McpModule,
  ],
  controllers: [AppController],
  providers: [
    AppService,
    DbLogger,
    // Register ThrottlerGuard globally so every route is rate-limited without
    // needing @UseGuards(ThrottlerGuard) on each controller.
    {
      provide: APP_GUARD,
      useClass: ThrottlerGuard,
    },
  ],
})
export class AppModule implements NestModule {
  // Authentication/authorization is enforced per-controller via
  // @UseGuards(CoreAuthGuard, PermissionsGuard) + @RequirePermissions(...)
  // rather than a global middleware, so each route can declare its own
  // permission requirement.
  configure(consumer: MiddlewareConsumer) {
    consumer
      .apply(
        (req: RequestWithId, res: ResponseLike, next: NextFn) => {
          const id = (req.headers['x-request-id'] as string) ?? randomUUID();
          res.setHeader('x-request-id', id);
          req.__requestId = id;
          next();
        },
        ClsMiddleware,
        LoggerMiddleware,
      )
      .forRoutes('*');
  }
}
