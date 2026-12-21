import { describe, it, expect } from 'vitest';
import { isAppRoute } from './appRoutes';

describe('isAppRoute', () => {
  it('knows the app’s pages', () => {
    for (const path of ['/', '/settings', '/task/0badf00d', '/job/abc', '/server/srv_1/project/p/jobs/job_1', '/admin/users']) {
      expect(isAppRoute(path), path).toBe(true);
    }
  });

  it('does not take a workspace file path for one', () => {
    for (const path of ['/home/user/projects/app/src/HttpServer.ts:3877', '/tmp/before-after.mp4', '/Users/me/project/a.ts']) {
      expect(isAppRoute(path), path).toBe(false);
    }
  });
});
