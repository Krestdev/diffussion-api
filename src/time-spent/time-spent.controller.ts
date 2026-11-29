import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Module,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiCookieAuth, ApiTags } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { IsInt, IsOptional, Matches, Max, Min } from 'class-validator';
import type { Request } from 'express';
import { AppAdmin, RequirePermissions } from '../auth/access/decorators';
import { PermissionsGuard } from '../auth/access/permissions.guard';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { AppAdminGuard } from '../auth/guards/app-admin.guard';
import { CoreAuthGuard } from '../auth/guards/core-auth.guard';
import { Permission } from '../auth/permissions';
import type {
  AuthUser,
  CoreRequestContext,
} from '../auth/types/auth-user.type';
import {
  TimeSpentService,
  type TimeSpentItem,
  type UserTimeSpent,
} from './time-spent.service';

const DAY = /^\d{4}-\d{2}-\d{2}$/;

export class HeartbeatDto {
  /** Active seconds since the tab's previous heartbeat (credited at most 60). */
  @Type(() => Number)
  @IsInt()
  @Min(0)
  @Max(3600)
  seconds!: number;
}

export class TimeSpentPeriodDto {
  /** First day included (YYYY-MM-DD, company time zone). */
  @IsOptional()
  @Matches(DAY)
  from?: string;

  /** Last day included. */
  @IsOptional()
  @Matches(DAY)
  to?: string;
}

/**
 * « Temps passé » (owner 2026-11-29). The tabs' heartbeat (any signed-in person, never counted
 * while a platform administrator signs in as them) and the company's figures, read with user.read
 * and audit.read: personal monitoring data, for the people who read the audit journal.
 */
@ApiTags('time-spent')
@ApiCookieAuth('creapp_access')
@UseGuards(CoreAuthGuard, PermissionsGuard)
@Controller()
export class TimeSpentController {
  constructor(private readonly timeSpent: TimeSpentService) {}

  @Post('me/activity')
  @HttpCode(HttpStatus.NO_CONTENT)
  async heartbeat(
    @Body() body: HeartbeatDto,
    @CurrentUser() user: AuthUser,
    @Req() req: Request & { core?: CoreRequestContext },
  ): Promise<void> {
    await this.timeSpent.heartbeat(
      user,
      req.core?.session.amr ?? [],
      body.seconds,
    );
  }

  @Get('time-spent')
  @RequirePermissions(Permission.USER_READ, Permission.AUDIT_READ)
  list(
    @Query() query: TimeSpentPeriodDto,
    @CurrentUser() user: AuthUser,
  ): Promise<{ items: TimeSpentItem[] }> {
    return this.timeSpent
      .ofCompany(user.companyId, query)
      .then((items) => ({ items }));
  }

  @Get('time-spent/users/:id')
  @RequirePermissions(Permission.USER_READ, Permission.AUDIT_READ)
  ofUser(
    @Param('id', ParseUUIDPipe) id: string,
    @Query() query: TimeSpentPeriodDto,
    @CurrentUser() user: AuthUser,
  ): Promise<UserTimeSpent> {
    return this.timeSpent.ofUser(user.companyId, id, query);
  }
}

/**
 * Contract C10, app-admin side (as EXPENZO's): every person's Diffusion time over the days, for
 * the core's users table and user sheet. Each app counts only its own tabs (no double count).
 */
@ApiTags('app-admin')
@ApiBearerAuth()
@AppAdmin()
@UseGuards(AppAdminGuard)
@Controller('app-admin')
export class TimeSpentAdminController {
  constructor(private readonly timeSpent: TimeSpentService) {}

  @Get('activity')
  list(
    @Query() query: TimeSpentPeriodDto,
    @CurrentUser() user: AuthUser,
  ): Promise<{ items: TimeSpentItem[] }> {
    return this.timeSpent
      .ofCompany(user.companyId, query)
      .then((items) => ({ items }));
  }

  @Get('users/:userId/activity')
  ofUser(
    @Param('userId') userId: string,
    @Query() query: TimeSpentPeriodDto,
    @CurrentUser() user: AuthUser,
  ): Promise<UserTimeSpent> {
    return this.timeSpent.ofUser(user.companyId, userId, query);
  }
}

@Module({
  controllers: [TimeSpentController, TimeSpentAdminController],
  providers: [TimeSpentService],
})
export class TimeSpentModule {}
