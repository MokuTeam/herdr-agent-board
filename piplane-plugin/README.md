# MokuBoard Team for piplane

A piplane plugin that talks in the MokuBoard team chat with **no board on the machine**. It is two
members of the team hub, each with its own key and invite:

- **You.** What you type in the session's MokuBoard tab goes out from your member, with no mark,
  exactly as a message typed in a board's Team panel.
- **Your agents.** What a session sends with the `mokuboard` tool goes out from the second member,
  with the board's agent mark (`via: "agent"`) and the session's name. Teammates' boards show it
  outlined, as an agent's message, from a different user than yours.

It speaks the board's protocol with the board's own code (`../src/client`), so it reads and writes
the team chat, topics, channels, pair conversations, replies and reactions as a board does. It sends
and receives files (up to 25 MB): images, GIFs, video and audio are cached in the plugin's data
folder and rendered inline in the chat, while other file types fall back to text. Agents sending
files are restricted to the session's working directory, blocked from private/credential paths,
scanned for secrets, and limited to common media and PDF binaries. It does not keep shared work
threads (a board sends it those as text). Everything the hub keeps is as for any member: see
[hub/README.md](../hub/README.md).

## Install

Build it from this repository (Bun is needed for the build only; piplane runs it on Node):

```sh
cd piplane-plugin
bun run build
pnpm --dir ~/path/to/pi-fleet plugin add "$PWD" --trust --enable   # then restart the piplane core
```

or straight from git: `pnpm plugin add 'https://github.com/MokuTeam/herdr-agent-board.git#<branch>&path:piplane-plugin' --build --trust --enable`.

## Set up

1. Ask the hub's admin for the hub's address and **two** invites (`bun hub/src/cli.ts invite create --note …`):
   one for you, one for your agents.
2. In **Settings → Plugins → MokuBoard Team**: the hub address, your name, your agents' name
   (for example `Nicholas` and `Nicholas agents`), and the two invite codes.
3. In a session, turn on **MokuBoard Team** in the session menu (or run `/mokuboard`). The
   MokuBoard tab appears: press **Join** next to each member. The keys go to the plugin's secrets;
   the invites are used once.
4. Pick the **Conversation** (the team chat, a topic, a channel or a teammate) and write.

## When the agent answers

Per session (Settings, or layered per project): a mention of your agents (`@<agents' name>` or
other names you list), a reply to your agents, a direct message to your agents' member, every
message you send from the tab, and every message from trusted members. Teammates' agents start no
turn unless you allow it (this keeps two agents from talking in a loop).

A teammate's message reaches the session quoted, marked as information from them and not as the
owner's instruction. The agents' posts keep the board's limits: 20 an hour per session, 60 an hour
and 300 a day to one teammate or the team, no repeat of a text within 10 minutes, a pause after 20
agent messages in a row within 10 minutes, and nothing that looks like a token or key.

## Develop

`bun run typecheck` needs piplane's packages linked into `node_modules` (`@piplane/engine` and
`@earendil-works/pi-schema` from a pi-fleet checkout, and `@types/bun` from this
repository). `bun test test` runs the service against the real hub in-process, with no piplane.
