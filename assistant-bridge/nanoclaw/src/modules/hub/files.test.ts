// Files between the hub bridge and a session's folder (src/modules/hub/files.ts), on a real disk.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { copyOwn, takeInto } from './files.js';
import { MAX_FILE_BYTES } from './protocol.js';

let root: string;
let session: string;
let bridge: string;
let own: string;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'hub-files-')));
  session = join(root, 'session');
  bridge = join(root, 'bridge');
  own = join(root, 'own', 'one');
  for (const d of ['inbox', 'outbox']) mkdirSync(join(session, d), { recursive: true });
  mkdirSync(bridge);
  writeFileSync(join(root, 'secret.txt'), 'secret');
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

describe('a received file', () => {
  const received = (name: string, text: string) => {
    writeFileSync(join(bridge, name), text, { mode: 0o600 });
    return { path: join(bridge, name), name: 'quote.pdf' };
  };

  it("lands in the session's inbox, once", async () => {
    const file = received('m1-quote.pdf', 'hello');
    expect(await takeInto(session, file)).toEqual({ rel: 'inbox/hub/m1-quote.pdf' });
    const at = join(session, 'inbox/hub/m1-quote.pdf');
    expect(readFileSync(at, 'utf8')).toBe('hello');
    // A container may run as another user than this process.
    expect(statSync(at).mode & 0o044).toBe(0o044);
    expect(await takeInto(session, file)).toEqual({ rel: 'inbox/hub/m1-quote.pdf' });
    expect(readdirSync(join(session, 'inbox/hub'))).toEqual(['m1-quote.pdf']);
  });

  it('never follows a symlink the agent left in the way', async () => {
    const file = received('m1-quote.pdf', 'hello');
    const elsewhere = join(root, 'elsewhere');
    mkdirSync(elsewhere);
    symlinkSync(elsewhere, join(session, 'inbox/hub'));
    expect(await takeInto(session, file)).toHaveProperty('why');
    expect(readdirSync(elsewhere)).toEqual([]);

    rmSync(join(session, 'inbox/hub'));
    mkdirSync(join(session, 'inbox/hub'));
    symlinkSync(join(root, 'secret.txt'), join(session, 'inbox/hub/m1-quote.pdf'));
    expect(await takeInto(session, file)).toEqual({ rel: 'inbox/hub/m1-quote.pdf' });
    expect(readFileSync(join(root, 'secret.txt'), 'utf8')).toBe('secret');
    expect(readFileSync(join(session, 'inbox/hub/m1-quote.pdf'), 'utf8')).toBe('hello');
  });

  it('that is gone or is not a file says so', async () => {
    expect(await takeInto(session, { path: join(bridge, 'gone'), name: 'a' })).toHaveProperty('why');
    expect(await takeInto(session, { path: bridge, name: 'a' })).toHaveProperty('why');
  });
});

describe('a file the agent sends', () => {
  const outside = { why: "there is no such file in this session's inbox or outbox folder" };

  it('is copied out of the outbox or the inbox, however the path is written', async () => {
    mkdirSync(join(session, 'outbox/m'));
    writeFileSync(join(session, 'outbox/m/plan.md'), 'plan');
    writeFileSync(join(session, 'inbox/photo.jpg'), 'jpg');
    const given = ['/workspace/outbox/m/plan.md', 'outbox/m/plan.md', join(session, 'outbox/m/plan.md')];
    for (const [i, path] of given.entries()) {
      const dir = join(root, 'own', String(i));
      expect(await copyOwn(session, path, dir)).toEqual({ path: join(dir, 'file'), name: 'plan.md' });
      expect(readFileSync(join(dir, 'file'), 'utf8')).toBe('plan');
      expect(statSync(join(dir, 'file')).mode & 0o777).toBe(0o600);
      expect(statSync(dir).mode & 0o777).toBe(0o700);
    }
    expect(await copyOwn(session, 'inbox/photo.jpg', own)).toHaveProperty('name', 'photo.jpg');
  });

  it('has a name the bridge takes, whatever the agent called it', async () => {
    writeFileSync(join(session, 'outbox', 'a\nb\\c.txt'), 'x');
    expect(await copyOwn(session, 'outbox/a\nb\\c.txt', own)).toMatchObject({ name: 'a_b_c.txt' });
  });

  it('is refused outside those folders, with one answer for "not there" and "not yours"', async () => {
    writeFileSync(join(session, 'outbound.db'), 'db');
    mkdirSync(join(session, 'outbox-old'));
    writeFileSync(join(session, 'outbox-old/a.txt'), 'a');
    for (const path of [
      join(root, 'secret.txt'),
      '/workspace/../secret.txt',
      '../secret.txt',
      'outbox/../../secret.txt',
      '/workspace/outbound.db',
      '/workspace/agent/CLAUDE.local.md',
      'outbox-old/a.txt',
      'outbox/no-such-file',
      join(root, 'no-such-file'),
      'outbox',
      '',
    ])
      expect(await copyOwn(session, path, own), path).toEqual(outside);
    expect(existsSync(own)).toBe(false);
  });

  it('is refused when a symlink leads out of the folder', async () => {
    symlinkSync(join(root, 'secret.txt'), join(session, 'outbox/link.txt'));
    symlinkSync(root, join(session, 'outbox/up'));
    expect(await copyOwn(session, 'outbox/link.txt', own)).toEqual(outside);
    expect(await copyOwn(session, 'outbox/up/secret.txt', own)).toEqual(outside);

    rmSync(join(session, 'outbox'), { recursive: true });
    symlinkSync(root, join(session, 'outbox'));
    expect(await copyOwn(session, 'outbox/secret.txt', own)).toEqual(outside);
    expect(existsSync(own)).toBe(false);
  });

  it('is refused when it is empty, a folder or too large', async () => {
    writeFileSync(join(session, 'outbox/empty'), '');
    writeFileSync(join(session, 'outbox/big'), '');
    truncateSync(join(session, 'outbox/big'), MAX_FILE_BYTES + 1);
    mkdirSync(join(session, 'outbox/dir'));
    expect(await copyOwn(session, 'outbox/empty', own)).toEqual({ why: 'the file is empty' });
    expect(await copyOwn(session, 'outbox/big', own)).toEqual({ why: 'the file is larger than 100 MB' });
    expect(await copyOwn(session, 'outbox/dir', own)).toEqual({ why: 'it is not a file' });
    expect(existsSync(own)).toBe(false);
  });
});
