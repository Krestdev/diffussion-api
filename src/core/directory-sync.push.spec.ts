import { HttpStatus, RequestMethod } from '@nestjs/common';
import {
  GUARDS_METADATA,
  HTTP_CODE_METADATA,
  METHOD_METADATA,
  PATH_METADATA,
} from '@nestjs/common/constants';
import { AppAdminController } from '../administration/role/app-admin.controller';
import { APP_ADMIN_KEY } from '../auth/access/decorators';
import { AppAdminGuard } from '../auth/guards/app-admin.guard';
import { DirectorySyncService } from './directory-sync.service';

/** The core's push and the sync status reports (owner 2026-12-01), as EXPENZO's. */

type Internals = { apply: (directory: unknown) => Promise<unknown> };

function setup(env: Record<string, unknown> = {}) {
  const core = {
    configured: true,
    directory: jest.fn().mockResolvedValue(null),
    reportSyncStatus: jest.fn().mockResolvedValue(undefined),
  };
  const config = {
    get: jest.fn(
      (key: string) =>
        ({ NODE_ENV: 'development', CORE_SYNC_SECONDS: 60, ...env })[key],
    ),
  };
  const service = new DirectorySyncService(
    {} as never,
    core as never,
    config as never,
    {} as never,
  );
  return { service, core };
}

const flush = async () => {
  for (let i = 0; i < 10; i++) await Promise.resolve();
};

describe('app-admin POST /directory/changed', () => {
  it('is guarded like the other app-admin routes, answers 202 and triggers a sync', () => {
    const handler = Object.getOwnPropertyDescriptor(
      AppAdminController.prototype,
      'directoryChanged',
    )?.value as () => unknown;
    expect(Reflect.getMetadata(APP_ADMIN_KEY, AppAdminController)).toBe(true);
    expect(Reflect.getMetadata(GUARDS_METADATA, AppAdminController)).toContain(
      AppAdminGuard,
    );
    expect(Reflect.getMetadata(PATH_METADATA, AppAdminController)).toBe(
      'app-admin',
    );
    expect(Reflect.getMetadata(PATH_METADATA, handler)).toBe(
      'directory/changed',
    );
    expect(Reflect.getMetadata(METHOD_METADATA, handler)).toBe(
      RequestMethod.POST,
    );
    expect(Reflect.getMetadata(HTTP_CODE_METADATA, handler)).toBe(
      HttpStatus.ACCEPTED,
    );
    const directory = { directoryChanged: jest.fn() };
    const controller = new AppAdminController({} as never, directory as never);
    expect(controller.directoryChanged()).toEqual({ accepted: true });
    expect(directory.directoryChanged).toHaveBeenCalledTimes(1);
  });
});

describe('DirectorySyncService push and status', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  it('syncs at once on a push, and once more after the gap when pushed again', async () => {
    const { service, core } = setup();
    service.directoryChanged();
    await flush();
    expect(core.directory).toHaveBeenCalledTimes(1);
    service.directoryChanged();
    service.directoryChanged();
    await flush();
    expect(core.directory).toHaveBeenCalledTimes(1);
    jest.advanceTimersByTime(5_000);
    await flush();
    expect(core.directory).toHaveBeenCalledTimes(2);
    service.onModuleDestroy();
  });

  it('reports each attempt to the core: unchanged, applied and failed', async () => {
    const { service, core } = setup();
    await service.sync();
    expect(core.reportSyncStatus).toHaveBeenLastCalledWith(
      expect.objectContaining({ ok: true, push: true, intervalSeconds: 60 }),
    );
    core.directory.mockResolvedValueOnce({ version: 'v9', tenants: [] });
    (service as unknown as Internals).apply = jest
      .fn()
      .mockResolvedValue({ applied: true, companies: 0, users: 0 });
    await service.sync();
    expect(core.reportSyncStatus).toHaveBeenLastCalledWith(
      expect.objectContaining({ ok: true, version: 'v9' }),
    );
    core.directory.mockRejectedValueOnce(new Error('directory: 500'));
    await expect(service.sync()).rejects.toThrow('directory: 500');
    expect(core.reportSyncStatus).toHaveBeenLastCalledWith(
      expect.objectContaining({ ok: false, error: 'directory: 500' }),
    );
    core.reportSyncStatus.mockRejectedValueOnce(new Error('core down'));
    await expect(service.sync()).resolves.toMatchObject({ applied: false });
    await flush();
  });

  it('never reports from the tests', async () => {
    const { service, core } = setup({ NODE_ENV: 'test' });
    await service.sync();
    expect(core.reportSyncStatus).not.toHaveBeenCalled();
  });
});
