/**
 * Files between the hub bridge and a session's own folder (agent-board #389).
 *
 * The bridge names files by path, on the machine both run on: a received file is copied from the
 * bridge's folder into the session's `inbox/hub/`, and a file the agent sends is copied from the
 * session's `inbox/` or `outbox/` into a folder of the host's own, which the bridge then reads. The
 * session's folder is the agent's to write to, so nothing in it is taken at its word: a symlink, a
 * path that leaves the folder and a path swapped while it is read are all refused.
 *
 * Only node imports here, so it runs in tests without NanoClaw.
 */
import { constants } from 'fs';
import { type FileHandle, lstat, mkdir, open, realpath, rm } from 'fs/promises';
import path from 'path';
import { type HandedFile, MAX_FILE_BYTES } from './protocol.js';

/** Where received files land, inside the session's folder. */
const INBOX = ['inbox', 'hub'];
/** The session's subfolders a file may be sent from: never its databases or the agent's own state. */
const SEND_FROM = ['inbox', 'outbox'];
const CHUNK = 1024 * 1024;

const NOT_THERE = "there is no such file in this session's inbox or outbox folder";
const TOO_LARGE = `the file is larger than ${MAX_FILE_BYTES / 1024 / 1024} MB`;

const READ = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
const CREATE = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW;

/** Copies an open file to a new one; removes what it wrote when it could not finish. */
async function copyTo(from: FileHandle, size: number, to: string, mode: number): Promise<void> {
  const out = await open(to, CREATE, mode);
  try {
    const buf = Buffer.allocUnsafe(Math.min(CHUNK, size));
    for (let at = 0; at < size; ) {
      const { bytesRead } = await from.read(buf, 0, Math.min(buf.length, size - at), at);
      if (bytesRead === 0) throw new Error('the file changed while it was read');
      await out.writeFile(buf.subarray(0, bytesRead));
      at += bytesRead;
    }
  } catch (err) {
    await rm(to, { force: true });
    throw err;
  } finally {
    await out.close();
  }
}

/**
 * Copies a received file into the session's `inbox/hub/`. The bridge's file name starts with the
 * message's id, so the same file handed twice (a frame sent again, a `hub_inbox` after it) lands
 * once. Returns its path relative to the session's folder.
 */
export async function takeInto(sessionDir: string, file: HandedFile): Promise<{ rel: string } | { why: string }> {
  const name = path.basename(file.path);
  if (name === '' || name === '.' || name === '..' || name.includes('\\'))
    return { why: 'its name is not a file name' };
  let source: FileHandle | undefined;
  try {
    source = await open(file.path, READ);
    const st = await source.stat();
    if (!st.isFile()) return { why: 'it is not a file' };
    if (st.size > MAX_FILE_BYTES) return { why: TOO_LARGE };

    let dir = await realpath(sessionDir);
    for (const part of INBOX) {
      dir = path.join(dir, part);
      await mkdir(dir).catch((err: NodeJS.ErrnoException) => {
        if (err.code !== 'EEXIST') throw err;
      });
      if (!(await lstat(dir)).isDirectory()) return { why: "the session's inbox is not a folder" };
    }
    const to = path.join(dir, name);
    const there = await lstat(to).catch(() => null);
    if (there?.isFile() && there.size === st.size) return { rel: path.join(...INBOX, name) };
    if (there) await rm(to, { force: true });
    await copyTo(source, st.size, to, 0o644);
    return { rel: path.join(...INBOX, name) };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    return { why: `it could not be copied into the session's inbox${code ? ` (${code})` : ''}` };
  } finally {
    await source?.close();
  }
}

/**
 * Copies a file the agent named into `privateDir` (made here, readable by this user only) and
 * returns that copy for the bridge. `given` is the path as the agent sees it: `/workspace/...` in a
 * container, the real path on the host, or relative to the session's folder.
 */
export async function copyOwn(
  sessionDir: string,
  given: string,
  privateDir: string,
): Promise<HandedFile | { why: string }> {
  const inside = given.startsWith('/workspace/') ? given.slice('/workspace/'.length) : given;
  let source: FileHandle | undefined;
  try {
    const root = await realpath(sessionDir);
    // One answer for "not there" and "not yours", so a path outside says nothing about that path.
    const real = await realpath(path.resolve(root, inside)).catch(() => null);
    if (!real || !SEND_FROM.some((d) => real.startsWith(path.join(root, d) + path.sep))) return { why: NOT_THERE };

    source = await open(real, READ);
    const st = await source.stat();
    if (!st.isFile()) return { why: 'it is not a file' };
    if (st.size === 0) return { why: 'the file is empty' };
    if (st.size > MAX_FILE_BYTES) return { why: TOO_LARGE };
    // A folder on the way could have become a symlink between the check and the open: what was
    // opened has to be the file that stands at the checked path.
    const again = await lstat(real);
    if ((await realpath(real)) !== real || again.ino !== st.ino || again.dev !== st.dev) return { why: NOT_THERE };

    await mkdir(privateDir, { recursive: true, mode: 0o700 });
    const copy = path.join(privateDir, 'file');
    await copyTo(source, st.size, copy, 0o600);
    // The bridge refuses a name with control characters or a backslash.
    return { path: copy, name: path.basename(real).replace(/[\p{C}\\]/gu, '_') };
  } catch {
    return { why: 'the file could not be read' };
  } finally {
    await source?.close();
  }
}
