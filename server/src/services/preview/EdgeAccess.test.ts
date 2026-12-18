import { describe, expect, it, vi } from 'vitest';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { EDGE_PASS_PATH, EdgeAccess } from './EdgeAccess.js';

const PASS = 'eyJhbGciOiJFZERTQSJ9.eyJzY29wZSI6ImVkZ2U6b3Blbi1ob3N0In0.c2ln';

describe('who previews are served to', () => {
  it('until the API has said: members only on someone\'s own computer, as it always was on a machine RunHQ runs', () => {
    expect(new EdgeAccess({ onOwnComputer: true }).membersOnly()).toBe(true);
    expect(new EdgeAccess({ onOwnComputer: false }).membersOnly()).toBe(false);
  });

  it('is what the API last said, wherever the workspace runs', () => {
    for (const onOwnComputer of [true, false]) {
      const access = new EdgeAccess({ onOwnComputer });
      access.noteCloudAnswer({ success: true, edge: { previews: 'open', pass: PASS } });
      expect(access.membersOnly()).toBe(false);
      expect(access.pass()).toBe(PASS);
      // The owner's plan lost public ports: closed within this one answer, and the pass is dropped.
      access.noteCloudAnswer({ success: true, edge: { previews: 'members', pass: null } });
      expect(access.membersOnly()).toBe(true);
      expect(access.pass()).toBeNull();
    }
  });

  it('an answer that does not say (an older API, a failed read there) changes nothing', () => {
    const access = new EdgeAccess({ onOwnComputer: true });
    access.noteCloudAnswer({ edge: { previews: 'open', pass: PASS } });
    for (const body of [null, {}, { edge: null }, { edge: { previews: 'everyone' } }, 'nonsense']) access.noteCloudAnswer(body);
    expect(access.membersOnly()).toBe(false);
    expect(access.pass()).toBe(PASS);
  });

  it('keeps no pass that is not a signed statement, and none while members-only', () => {
    const access = new EdgeAccess({ onOwnComputer: true });
    for (const pass of ['<script>', 'a.b', 42, `${'a'.repeat(5000)}.b.c`]) {
      access.noteCloudAnswer({ edge: { previews: 'open', pass } });
      expect(access.pass()).toBeNull();
    }
    access.noteCloudAnswer({ edge: { previews: 'members', pass: PASS } });
    expect(access.pass()).toBeNull();
  });

  it('closes every way in for a non-member while members-only — without even asking the check', () => {
    const access = new EdgeAccess({ onOwnComputer: true });
    const isPublic = vi.fn((port: number) => port === 3000);
    const gated = access.forNonMembers(isPublic);
    expect(gated(3000)).toBe(false);
    expect(isPublic).not.toHaveBeenCalled();
    access.noteCloudAnswer({ edge: { previews: 'open', pass: PASS } });
    expect(gated(3000)).toBe(true);
    expect(gated(3001)).toBe(false);
    access.noteCloudAnswer({ edge: { previews: 'members', pass: null } });
    expect(gated(3000)).toBe(false);
  });

  it('says when it changes — and only then', () => {
    const access = new EdgeAccess({ onOwnComputer: true });
    const changed = vi.fn();
    access.onChange(changed);
    access.noteCloudAnswer({ edge: { previews: 'members', pass: null } });
    expect(changed).not.toHaveBeenCalled();
    access.noteCloudAnswer({ edge: { previews: 'open', pass: PASS } });
    access.noteCloudAnswer({ edge: { previews: 'open', pass: PASS } });
    expect(changed).toHaveBeenCalledTimes(1);
    access.noteCloudAnswer({ edge: { previews: 'members', pass: null } });
    expect(changed).toHaveBeenCalledTimes(2);
  });
});

describe('the pass, as the edge reads it', () => {
  async function serve(access: EdgeAccess, path: string, method = 'GET') {
    const server = http.createServer((req, res) => {
      if (!access.servePass(req, res)) { res.writeHead(418); res.end('not the pass path'); }
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    try {
      const res = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}${path}`, { method });
      return { status: res.status, text: await res.text(), cache: res.headers.get('cache-control'), type: res.headers.get('content-type') };
    } finally {
      await new Promise((r) => server.close(r));
    }
  }

  it('is served at its well-known path, uncached, as text; 404 when there is none', async () => {
    const access = new EdgeAccess({ onOwnComputer: true });
    expect(await serve(access, EDGE_PASS_PATH)).toMatchObject({ status: 404, cache: 'no-store' });
    access.noteCloudAnswer({ edge: { previews: 'open', pass: PASS } });
    expect(await serve(access, EDGE_PASS_PATH)).toEqual({ status: 200, text: PASS, cache: 'no-store', type: 'text/plain; charset=utf-8' });
    expect(await serve(access, `${EDGE_PASS_PATH}?x=1`)).toMatchObject({ status: 200, text: PASS });
    expect((await serve(access, EDGE_PASS_PATH, 'POST')).status).toBe(405);
  });

  it('answers no other path', async () => {
    const access = new EdgeAccess({ onOwnComputer: true });
    for (const path of ['/', '/.well-known/other', `${EDGE_PASS_PATH}/x`, '/api/init']) {
      expect((await serve(access, path)).status).toBe(418);
    }
  });
});
