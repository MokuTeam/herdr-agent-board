// The fake root's path rewriting (fake-root-prep.ts), whatever folder the root itself is in.
import { expect, test } from 'bun:test'
import { prepScript } from './fake-root-prep.ts'

const SCRIPT = [
  'PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin; export PATH',
  '[ -r /etc/os-release ] && cat /proc/meminfo /home/agent-board/.bun/bin/bun',
  'mv /var/tmp/x /var/lib/agent-board-relay/record; ls /run/user/900 /run/agent-board-node.lock /usr/lib/node',
].join('\n')

test.each([
  '/tmp/root-1',
  '/home/agent-board/.cache/tmp/root-1',
  '/var/tmp/root-1',
  '/run/user/1000/root-1',
  '/c/Users/me/root-1',
])('the paths of a script go into the root once: %s', R => {
  expect(prepScript(R, SCRIPT).split('\n')).toEqual([
    `PATH=${R}/bin:/usr/bin:/bin; export PATH`,
    `[ -r ${R}/etc/os-release ] && cat ${R}/proc/meminfo ${R}/home/agent-board/.bun/bin/bun`,
    `mv ${R}/var/tmp/x ${R}/var/lib/agent-board-relay/record; ls ${R}/run/user/900 ${R}/run/agent-board-node.lock /usr/lib/node`,
  ])
})
