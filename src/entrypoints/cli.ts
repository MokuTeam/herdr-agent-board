import { blocked, resumeArgs, scope, unavailable } from '../core/agent-policy.ts'
// `board`: how agents keep their card current. Prints one line, so a call costs next to nothing.
//   board                    show this session's card
//   board cat <id> [title]   set the category (lane); a new id with a title is added to the config
//   board doing <text>       what the session works on now
//   board wait <text>        what it waits for outside the chat (moves the card to "waiting")
//   board wait <text> --probe "<command>" [--every 10m] [--timeout 20s] [--silence 3d]
//                            with `watches` on in config.json: the board runs the command on the
//                            interval with no model and wakes the session when it exits 0
//                            (entrypoints/watch-cli.ts); doing, done, clear or a new wait end it
//   board ask <question>     needs the user: "Needs me" until the user's next prompt; while
//                            config.json turns decisions on (#487), also --option "<label>" (2 to
//                            4), --recommend <n>, --default-after <30m|2h> (needs --recommend)
//   board decisions [--done] what waits on the owner across lanes (decisions on), or the last
//                            ones closed
//   board done [text]        task finished: clears doing, wait and ask, keeps the result
//   board clear              clears doing, wait, ask and result
//   board favorite [off]     keeps the session in sight: first in its column, whole however long
//                            it idles or sleeps, left out of a tidy-up (off: back among the others)
//   board list               every session on the board, one line each
//   board tail <name|key> [-n <N>]   card status line and last N user/assistant turns of a session
//   board cats               the known categories
//   board remind <when> <text>   the board types "[board reminder] <text>" into the session then,
//                            waking it if it sleeps (when: in 30m, at 15:30, tomorrow 9:00, ...)
//   board every <cron> <text>    the same on a cron schedule (5 fields, quoted)
//   --idle (remind, every)   wait until the session is free; by default it arrives on time,
//                            queued into a running turn
//   board restart [text]     once this turn is over and the session is free, the board has
//                            herdr-wake put it to sleep and wake it again (MCP servers, settings,
//                            hooks and skills load anew, the conversation stays), then types
//                            "[board reminder; restarted as you asked] <text>" into it
//   board schedule [--all]   this session's entries (every session's); those parked with an
//                            archived session too, marked (--session finds one by its name or pane;
//                            on a node, from a terminal outside a session, another machine's too)
//   board schedule --move <id>   moves an entry parked with an archived session to this session
//                            (or --session's), into the schedule as Return would put it back
//   board unschedule <id|all>    removes an entry, a parked one too (all: every entry of this session)
//   board call-start --session <id> [--fork <id>] [--title "<title>"] --start <iso> [--call-id <stable-id>] [--harness claude|agy]
//                            tells the source session a fork of it went into a MokuPilot call, sets
//                            its card waiting on the call, and waits until it is free (waking it)
//   board call-end --call-id <stable-id> [--session <id>] [--reason discarded|no-report] [--harness claude|agy]
//                            closes a MokuPilot call that ended without a report, clears that call's
//                            wait on the card, and queues one short line once (idempotent by call-id)
//   board call-report --session <id> --file <report.md> [--report-id <stable-id>] [--call-id <stable-id>] [--harness claude|agy]
//                            a MokuPilot call's results (services/mokupilot.ts) for the
//                            session it was a fork of: the board types them in once the session
//                            is free, for its information, waking it if it sleeps
//   board archive --session <id|name|pane>   takes a finished session off the board: its pane
//                            closes, the user can bring it back from the board's archive (services/archive.ts)
//   board sleep <id|name|pane>...   puts those sessions to sleep at once through herdr-wake, a line
//                            for each: asleep, or kept up and why (services/sleep.ts); with
//                            --when-free the busy ones go to sleep once they are free; --self
//                            puts this session to sleep too, once its turn is over; pi sessions
//                            too, with the board's own wake (#178). `board sleep <pane>
//                            --pi-session <file>`: a pane where pi was stopped by hand, a shell
//                            now, taken as that pi session asleep there
//   board move <id|name|pane>... --device <id|local>   moves those sessions to another device
//                            through the running master board (#616, services/nodes/move-device.ts);
//                            --dry-run lists what would go, the uncommitted changes among it
//   board move <id|name|pane>... --profile <id> [--when-free]   moves those sessions to another
//                            Claude profile, keeping their conversation (#250, services/move.ts): put
//                            to sleep first when free (--when-free: the busy ones once they are),
//                            their conversation copied there, card and wake switched; a line each
//   board switch [<session>] --to agy|claude[:<profile>] [--model <name>] [--trust] [--allow-cut]   moves a live
//                            session to the other agent in its own pane, its whole conversation
//                            with it (#1117, entrypoints/switch-cli.ts, services/session-switch.ts);
//                            --give-up gives up a move the web board keeps as it is
//   board fork [--name <Name>] [note]   a fork of this session (or --session's): a new session in
//                            a new tab with a copy of its conversation, started by the web board as
//                            its Fork does (services/launch/fork.ts); the note is its first message
//   board tunnel [on|off|test]   the board through the owner's own domain (core/tunnel.ts): where
//                            the tunnel stands; on and off in config.json; test runs Test connection
//   board login link|reset   the board on its own server (core/on-server.ts): link prints the
//                            first login's one-time link (a fresh code) while no login is set, and
//                            exits 3 when one is; reset clears the password, the code and the
//                            passkeys, ends every login and prints a new link. Outside server mode
//                            both refuse
//   board node [token [--name <master>] | forget <id> | leave [<master id>]]   this board as a node
//                            (#498): its master door (server/node-listener.ts), on or off, its port
//                            and its masters by name and when last seen; token adds a master and
//                            prints its token once; forget takes one's token back; leave is the
//                            node's half of a revoke (#510): one master forgotten, or the only one.
//                            Until the install exists, for a node set up by hand; a board without
//                            `node` in config.json says it is none
//   board nodes [token <id> | key <id> | sync <id> [<profile>] | sync-functions [--dry-run] | update <id> [--force] | secret <id> <sink> | revoke <id> [--keep-running] [--forget]]   this board as a
//                            master (#499): its devices in order with their link's state, read from
//                            the running board; token stores a device's token read from stdin (never
//                            an argument, never echoed); key makes the device's ssh link key when
//                            missing and prints its public half; sync makes the device's profile
//                            bundle current now (#506); secret gives one of the device's sinks its
//                            values, each read from the terminal without echo (#507); revoke marks
//                            the device revoked and tells the node to sleep its sessions and forget
//                            this board, now or when it is back; --forget drops its token and key
//                            now without telling it (#510); update ships this board's commit to the
//                            device now, a call or a move there holds it without --force (#1024)
//   board doctor             what is set up on this computer, and what is missing (core/setup.ts)
//   board update [--force]   the board's update of itself from git (#617) now, through the running
//                            web board, whether or not Settings → Updates… turns it on: says what it
//                            did or why it skipped, and after an update waits for the board to come
//                            back on the new commit; a MokuPilot call or a session's move to another
//                            device the restart would cut holds it until it ends, --force does not
//                            wait (#1024, #1467)
//   board update [--ref <ref>]   on the board's own server (server-install.sh) instead: its code
//                            moved to the ref it came from, or this one (services/server-update.ts)
//   board presence [here|away|call]   whether the user is at the computer, away or on a call
//                            (core/presence.ts), the line every session's context has; with a
//                            state, the user's switch
//   board away [on|off]      the same switch: away (on, the default) or back at the computer (off).
//                            Both only while config.json turns presence on; never sent to a session
//   board journal [--since <when> | --away] [--json]   what changed on the board since the owner
//                            left (#489, entrypoints/journal-cli.ts), while config.json has `journal`
//   board ns-sessions list [--json]   the NetSuite session store's entries (#860,
//                            entrypoints/ns-sessions-cli.ts): metadata only, never a cookie value
//   board secret request --title <what for> [--sink <id>] [--field <name>[:shown][:once]]...
//                            [--param <name>=<value>]... [--global | --profile <id>] [--expires 30m]
//                            [--no-wait]   asks the owner for values the agent must not be handed in
//                            the chat (#273, entrypoints/secret-cli.ts): the owner fills a form on
//                            the board, the board writes the sink config.json defines, or, with
//                            none defined, keeps them in its own store (core/secret-store.ts) as
//                            variables for this session (or --profile's, or --global); waits, then
//                            prints ok, declined or expired, never a value.
//                            status <id> [--wait] | cancel <id> | requests | sinks
//   board secret set <NAME> [--profile <id> | --session <id|name|pane>]   the owner's secret for
//                            every session, a profile's or one session's (core/secret-store.ts);
//                            the value from stdin, or typed at a hidden prompt, never an argument
//   board secret list        the store's secrets: name, scope, when set, when last used (never a value)
//   board secret rm <NAME> [--profile <id> | --session <id|name|pane> | --global]   removes one
//   board secret get <NAME>  prints the value this session gets (its session's, profile's or the
//                            global one); for the calling session only
//   board secret file <NAME> the same in a file of the session's own (0600, in memory), its path printed
//   board todo add [--mine] [--ref <r>] [--why <w>] "<text>" | done <key> [--why <w>] | list
//                            tasks (#202, core/todos.ts): what the agent hands the user to do, or
//                            (--mine) a promise of its own it defers, printed with its key
//                            (<lane>-<session>-<n>, #319); done closes its own, and on the user's
//                            proposes it done for them to confirm (closes it with autoClose); list
//                            shows this session's open ones. Only while config.json turns tasks on
//                            with agents (`"todos": true`)
//   board compact [--at <300k|never>] [--clear]
//                            auto-compact (#1052, entrypoints/compact-cli.ts): sets
//                            CLAUDE_CODE_AUTO_COMPACT_WINDOW for new and resumed Claude sessions;
//                            never: not even Settings' default; --clear: Settings' default applies;
//                            no flags: shows it
//   board resume <session id> [--profile <id>] [--model <name>]   resumes that session here, in
//                            the profile its card says it ran in (else the one named): what herdr
//                            types into a restored pane for a session in another profile than the
//                            default one (core/resume.ts); Claude takes this process's place
//                            (Linux, macOS; on Windows it runs in the foreground as a child), the
//                            exit code its own; in the session's project folder, found from its
//                            transcript, when this folder is not it; with --model, on that model.
//                            Without a terminal, or in a pane where another session still runs, it
//                            starts nothing and names spawn-agent --resume (#1496)
//   board resume --pi <pi session id>   resumes a pi session wake put to sleep (#178) here: pi
//                            on its session file with the command line it had, without what would
//                            start another conversation, and the Claude account folder it had
//                            (core/wake/pi.ts); what wake types into its pane to wake it
//   board tg-key             the Telegram topic of this pane's herdr tab, which claude-tg puts in
//                            TG_KEY (core/wake/topics.ts keyFor); outside herdr, or with a herdr
//                            that does not answer within 5 s, the folder; always exits 0. For the
//                            launchers (core/wake/launchers.ts), so not in the usage line
//   board browser ask <text>    on the board's own server (core/desktop.ts): asks the owner to act
//                            in this session's own browser (sign in, a captcha, 2FA): the card goes
//                            under "Needs me" with the browser on it, which starts when it is not up
//   board browser profile [<name>]   that browser with a named profile, whose sign-ins stay for
//                            later sessions (a new name makes one); no name: the session's own
//   board browser open <url> [--ask <text>]   the address (http or https) in that browser, in a tab
//                            of its own, the browser started when it is not up; with --ask, then
//                            asked as by `board browser ask` (sign in there: the owner does it)
//   board browser run [--ask <text>] -- <program> [args...]   the program in this terminal with that
//                            browser's display (DISPLAY, XAUTHORITY) and the board's xdg-open first
//                            on its PATH and in BROWSER: an address it opens (a CLI's browser login:
//                            SuiteCloud's account:setup, gh auth login --web) goes to that browser
//                            through `board browser open`, with the ask when given; the browser kept
//                            up while it runs; exits with its code. Its arguments as they came
//   board browser login [--fields username,password,totp] [--enter] [--username <name>] [--site <domain>]
//                            [--no-wait]   on the board's own server with its password vault (core/login-fill.ts):
//                            the owner's login for the page that has the focus in this session's browser,
//                            typed into the focused field once the owner approves on the board (a Tab
//                            between the fields, Return after with --enter); waits and prints how it
//                            ended, never a value
//   board browser-mcp        the agent's browser as an MCP server (stdio; services/browser-mcp.ts):
//                            what the install puts in each Claude profile on the board's server
//   board launch <program> [args...]   runs the program (claude) with the secrets of its profile
//                            (CLAUDE_CONFIG_DIR) and session (--resume, --session-id) in its env,
//                            for MCP servers: what a profile's start command (an alias like cld-work)
//                            calls; exits with its code
//   board backup now | status | list [folder|server] | passphrase | folder <path> | folder off |
//                            test <folder|server>   the backup of the board's database (#233,
//                            services/backup.ts): a snapshot to every target now; how each stands;
//                            the snapshots a target holds; the passphrase (two lines on stdin, never
//                            an argument); the folder target; a real round trip to a target
//   board time add | edit | move | rm | restore | show | list | day | projects | import   time
//                            entries in the board's database (#233, entrypoints/time-cli.ts, where
//                            each is spelled out), written as this session, its lane the client
//   board cal list | sources | sync | add | edit | rm | push   the owner's calendar (#328,
//                            entrypoints/cal-cli.ts, where each is spelled out): every source's events,
//                            the board's own changed as this session; while config.json turns it on
//   board thread new | post | done | ask | set | show | list | changes | watch | unwatch | link | open | import
//                            threads (#379, entrypoints/thread-cli.ts, where each is spelled out):
//                            written as this session (or --session's), its watchers told in one line;
//                            while config.json turns them on
//   board db restore [--target folder|server] [--snapshot <name>] [--file <path>]
//                            [--passphrase-file <file> | --passphrase-stdin] [--replace-file]   the database back as a
//                            snapshot has it (the newest of the target when none is named); without
//                            a target, the snapshots each target holds
//   board db rekey --from <old> --to <new> [--dry-run] [--json]   rewrites master-relative session
//                            keys in board.db, schedule, watches and legacy move marks when the master
//                            changes devices (#696)
// --session <id|name|pane> targets another session's card (for coordinating sessions).

import '../services/held-folders.ts'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { homedir, hostname, userInfo } from 'node:os'
import { join, resolve } from 'node:path'
import tty from 'node:tty'
import { readAgyModel } from '../adapters/agy-model.ts'
import { readArchiveLog } from '../adapters/archive-store.ts'
import {
  callEndIdentity,
  callStartIdentity,
  enqueueReport,
  findCallStartByCallId,
  getReceipt,
  type Receipt,
  type ReportReceiptJson,
  readReport,
  reportHash,
  reportIdentity,
  reportReceiptJson,
} from '../adapters/call-receipts.ts'
import { allCards, changeTodos, noteCardGrant, readCard, writeCard } from '../adapters/cards.ts'
import { createClaudeHome, transcriptCwd } from '../adapters/claude-home.ts'
import { claimReply, isReply, peekReply, releaseReply, spendReply } from '../adapters/closed-store.ts'
import { codexStartArgs } from '../adapters/codex-flags.ts'
import { codexHomeOf } from '../adapters/codex-home.ts'
import {
  configFile,
  editCategories,
  inspectConfigFile,
  loadConfig,
  readProfilesConfig,
  setRemoteOn,
  setRemoteOwnerAdmin,
  setTunnelOn,
} from '../adapters/config-file.ts'
import { cygpath, takeGitBashArgs } from '../adapters/git-bash.ts'
import { agentGet, asSnapshot, type HerdrPane, herdr, paneProcesses, snapshot } from '../adapters/herdr.ts'
import { isRecord, readJson } from '../adapters/json-store.ts'
import { localFetch, readLocalKey } from '../adapters/local-key.ts'
import { readMasterFlags } from '../adapters/master-flags-store.ts'
import { runningCodexDay } from '../adapters/mokupilot-day.ts'
import { anyAnswerGrant, anyConfirmGrant, ownerServices } from '../adapters/owner-services.ts'
import { contextDir, secretStoreFile } from '../adapters/paths.ts'
import { findPiSession } from '../adapters/pi-home.ts'
import { currentPresence, setPresence } from '../adapters/presence-store.ts'
import { execHere, runHere } from '../adapters/process.ts'
import type { LiveHit } from '../adapters/profile-homes.ts'
import { loadProfiles } from '../adapters/profiles.ts'
import {
  addEntry,
  askRestart,
  endWatches,
  listEntries,
  listWatches,
  type NewEntry,
  removeEntry,
  removeWatch,
  schedulerRuns as schedulerRunsNow,
} from '../adapters/schedule-store.ts'
import { peekAgySleepers, peekPiSleepers, wakeCodexFile } from '../adapters/wake-files.ts'
import type { AgentView } from '../core/agent-send.ts'
import { AGY_AGENT, isAgyItem } from '../core/agy.ts'
import { agyWakeModel } from '../core/agy-model.ts'
import { formatListLines, laneList } from '../core/board-list.ts'
import { withBoardPaths } from '../core/board-paths.ts'
import {
  CALL_ID_RE,
  type CallHarness,
  parseCallEndInput,
  parseCallStartInput,
  parseHarnessFlag,
} from '../core/call-start.ts'
import { categoryFor, categoryInfo, itemLane, laneFor, subLanesIn } from '../core/categories.ts'
import { CLOSED_COMMANDS, type ClosedView, hasClosedProfile, ownLanes, visibleItems } from '../core/closed-view.ts'
import { CODEX_AGENT, isCodexItem, isCodexSession } from '../core/codex.ts'
import {
  cardDecisionOf,
  checkConfirm,
  DECISION_FLAGS,
  type DecisionView,
  decisionsConfig,
  isServiceFlag,
  masterHeld,
  orderQueue,
  PI_NO_CONFIRM,
  SERVICE_CONFIRM,
} from '../core/decisions.ts'
import { switchedOff } from '../core/feature-switch.ts'
import { translator } from '../core/i18n/translator.ts'
import { t, useLanguage } from '../core/lang.ts'
import { agyCommand, CLAUDE_AGENT, codexCommand } from '../core/launch/agents.ts'
import { withMasterFlags } from '../core/master-flags.ts'
import { BOARD_SLICES_PATH, RELAY_ERRORS } from '../core/master-relay.ts'
import { parseMoveAny } from '../core/move-device.ts'
import { keyName } from '../core/node-key.ts'
import { isKeptCall, UPLINK_REFUSED } from '../core/node-uplink.ts'
import {
  isNodeOnly,
  LOCAL,
  type NodesConfig,
  nodeConfig,
  nodeErrorLine,
  nodeKey,
  nodesConfig,
  parseNodeKey,
  type UpdateWait,
  updateWaitWords,
} from '../core/nodes.ts'
import { onServer, serverModeChecks, serverModeOf, serverModeProblems } from '../core/on-server.ts'
import { takeGrant } from '../core/owner-grants.ts'
import { isOwnerServiceKey } from '../core/owner-services.ts'
import { isPiSessionFile, piSessionId } from '../core/pi.ts'
import { isPresenceState, type PresenceState, presenceConfig, presenceLine } from '../core/presence.ts'
import { type ProfileSet, profileSet, resolveProfileDir, sessionProfile } from '../core/profiles.ts'
import { deskSteps, type RemoteView, remoteConfig } from '../core/remote.ts'
import {
  parseResume,
  projectFolderName,
  resumeDir,
  resumePlan,
  resumeProfileId,
  resumeProfileOf,
  withNodeEnv,
} from '../core/resume.ts'
import {
  clip,
  formatEveryOk,
  formatRemindOk,
  fromNow,
  parseEveryRest,
  parseRemindRest,
  scheduleParts,
  stamp,
  waitsPart,
} from '../core/schedule-cli.ts'
import { cleanName, MAX_REPORT, promptOf, type ScheduleEntry, type SessionRef } from '../core/schedule-rules.ts'
import { laneLabel, SUB_ID, splitLane, subId, subLanesOn } from '../core/sub-lanes.ts'
import { findTodo, numberTodos, sortTodos, type Todo, todoKey, todosConfig, todosOf } from '../core/todos.ts'
import { boardPorts, publicOrigin, type TestStep, tunnelChecks, tunnelConfig, tunnelProblems } from '../core/tunnel.ts'
import type { Item } from '../core/types.ts'
import { agyFallbackArgv, agyResumeArgv, parseAgyResumeArgs } from '../core/wake/agy.ts'
import { wakeConfig } from '../core/wake/config.ts'
import { parsePiResume, piResumeArgv, piResumeEnv } from '../core/wake/pi.ts'
import { RESUME_REFUSED } from '../core/wake/screens.ts'
import { keyFor, type TopicSnapshot } from '../core/wake/topics.ts'
import { isWatch, type WatchEntry, watchesConfig } from '../core/watches.ts'
import { scheduleZone } from '../core/when.ts'
import type { Party } from '../core/work-threads.ts'
import { checkWake, wakeAnswers, wakeSleepsAgy } from '../services/actions.ts'
import {
  askArchive,
  closeDue,
  dropHeld,
  dueAgain,
  getArchived,
  heldEntry,
  listArchive,
  moveHeld,
  profileDoubt,
} from '../services/archive.ts'
import { collect } from '../services/board.ts'
import {
  clearCallStartWaitForSession,
  enqueueCallEnd,
  enqueueCallStart,
  findCardCallWaitByCallId,
  formatCallStartReceiptJson,
} from '../services/call-start.ts'
import { adoptSelf, closedView } from '../services/closed-profile.ts'
import { threadsView, veiledEntry } from '../services/closed-veil.ts'
import { defaultDeps } from '../services/deps.ts'
import { type MoveOutcome, moveMany } from '../services/move.ts'
import { agyCallerOf, agySessionOf, codexCallerOf, codexSessionOf, ownSessionOf } from '../services/own-session.ts'
import { type SleepOutcome, sessionsFor, sleepMany } from '../services/sleep.ts'
import { currentWakeMode } from '../services/wake/mode.ts'
import { compactCli } from './compact-cli.ts'
import type { NodeUpdateFound } from './node-remote-cli.ts'
import type { ThreadCmdContext } from './thread-cli.ts'

const USAGE = `board [cat <id> ["<Title>"] | doing <text> | wait <text> | ask <question> [--option "<label>"]... [--recommend <n>] [--default-after <30m|2h>] [--service-ok | --service-confirm] | decisions [--done] [--json] | done [text] | clear | favorite [off] | list | agents [--json] | cats | remind <when> "<text>" [--idle] | lane-master <id[/sub]> [--master <session|->] [--backup <session|->] [--force] | send --lane <id[/sub]> "<text>" [--file <path>]... | send <name|key> "<text>" [--file <path>]... | tail <name|key> [-n <N>] | every "<cron>" "<text>" [--idle] | restart ["<note for after>"] | archive --session <id|name|pane> | sleep <id|name|pane>... [--when-free] [--self] | move <id|name|pane>... --profile <id> [--when-free] [--json] | move <id|name|pane>... --device <id|local> [--dry-run] [--json] | fork [--name "<Name>"] ["<note>"] | handoff [<session>] --to agy|codex|pi|claude[:profile] [--name "<Name>"] ["<note>"] | switch [<session>] --to agy|claude[:<profile>] [--model <name>] [--trust] [--allow-cut] [--json] | switch [<session>] --give-up | schedule [--all | --move <id>] | unschedule <id|all> | call-start --session <id> [--fork <id>] [--title "<title>"] --start <iso> [--call-id <stable-id>] [--harness claude|agy] | call-end --call-id <stable-id> [--session <id>] [--reason discarded|no-report] [--harness claude|agy] | call-report --session <id> --file <report.md> [--report-id <stable-id>] [--call-id <stable-id>] [--harness claude|agy] | remote [on | off | pwa on|off | owner-admin on|off | approve <id> | deny <id> | revoke <id> | desk <id> [off]] | tunnel [on | off | test] | login [link | reset] | node [token [--name <master>] | forget <id> | leave [<master id>]] | nodes [token <id> | key <id> | sync <id> [<profile>] | sync-functions [--dry-run] | update <id> [--force] | secret <id> <sink> | revoke <id> [--keep-running] [--forget]] | master [handover --to <device> [--dry-run] [--reverse-link <spec>] [--node-port <port>] [--allow-offline-nodes] [--json] | rollback [--id <id>] [--local-only] [--discard-since-commit] [--json] | status [--json]] | doctor | update [--force | --ref <ref>] | housekeeping [--dry-run | status | start-profile <name>] [--json] | presence [here | away | call] | journal [--since <when> | --away] [--json] | ns-sessions list [--json] | spend [--day <d> | --month <YYYY-MM> | --from <d> [--to <d>]] [--lane <id>] [--json] | team join <invite> --hub <ws://host:7443> --name <name> | team roster | team draft <name|peer-id> "<text>" | team post <name|peer-id|team> [--new "<title>"] [--link <url>] "<text>" | team reply <thread> "<text>" | team thread <thread> | team assign <thread> <session> | team release <thread> | team hide <thread> | team unhide <thread> | team listen [off] | team loop <name|peer-id|team> [<1-100>|default] | team channel delete <ref> | team channel leave <ref> | todo add [--mine] [--ref <r>] [--why "<w>"] "<text>" | todo done <key> [--why "<w>"] | todo list | compact [--at <300k|never>] [--clear] | away [on | off] | resume <session id> [--profile <id>] | resume --pi <pi session id> | resume --agy <conversation id> | resume --codex <conversation id> | browser ask <text> | browser profile [<name>] | browser open <url> [--ask <text>] | browser run [--ask <text>] -- <program> [args...] | browser login [--fields username,password,totp] [--enter] [--username <name>] [--site <domain>] [--no-wait] | secret request --title "<what for>" [--sink <id>] [--field <name>[:shown][:once]]... [--param <name>=<value>]... [--global | --profile <id>] [--expires 30m] [--no-wait] | secret status <id> [--wait] | secret cancel <id> | secret requests | secret sinks | secret set|list|rm|get|file [<NAME>] [--profile <id>] | launch <program> [args...] | cal list [--day <d> | --from <t> --to <t>] [--json] | cal add|edit|rm|sources|sync|push (board cal --help) | thread new|post|done|ask|set|show|list|changes|watch|unwatch|link|open|import|share (board thread --help) | workdesk workers link|unlink|complete|incomplete | mcp [--agents | --http] | backup now|status|list|passphrase|folder <path>|test <target> | db restore [--target <t>] [--snapshot <name>] [--file <path>] | db rekey --from <old> --to <new> [--dry-run] [--json]] [--session <id|name|pane>]`
/** The commands that print a help of their own for `--help` (#305). */
const OWN_HELP: ReadonlySet<string> = new Set(['thread', 'time', 'cal', 'spend'])

/**
 * `board <command> --help` (#305): the usage's alternatives for that command, one a line; all of
 * the usage for a command it does not name.
 */
/** `board wait`'s watch flags (#486), in the usage only while config.json turns watches on. */
const WATCH_FLAGS = '[--probe "<command>" [--every 10m] [--timeout 20s] [--silence 3d]]'
/**
 * The usage line as this board has it: with the watch flags while watches are on, and cat's
 * lane/sub while sub-lanes are on (#1251), else as before.
 */
const usageText = (): string => {
  // `--service-ok` (#1402) only where some owner service holds the answer grant.
  // `--service-confirm` (#1647) only where one holds the further grant.
  const all = anyConfirmGrant()
    ? USAGE
    : anyAnswerGrant()
      ? USAGE.replace(' | --service-confirm', '')
      : USAGE.replace(' [--service-ok | --service-confirm]', '')
  // `--grant` (#1668) only where there is an owner service to name.
  const named = ownerServices().length
    ? all.replace(' | decisions [--done]', ' [--grant answers|confirms --grant-service <name>] | decisions [--done]')
    : all
  const usage = watchesConfig(gate.watches) ? named.replace('| wait <text> |', `| wait <text> ${WATCH_FLAGS} |`) : named
  return subLanesOn(gate) ? usage.replace('[cat <id> ["<Title>"]', '[cat <id>[/<sub>] ["<Title>"]') : usage
}

function usageOf(command: string): string {
  const usage = usageText()
  const inner = usage.slice(usage.indexOf('[') + 1, usage.lastIndexOf('] [--session'))
  const alternatives: string[] = []
  let depth = 0
  let from = 0
  for (let i = 0; i < inner.length; i++) {
    if (inner[i] === '[') depth++
    else if (inner[i] === ']') depth--
    else if (depth === 0 && inner.startsWith(' | ', i)) {
      alternatives.push(inner.slice(from, i))
      from = i + 3
    }
  }
  alternatives.push(inner.slice(from))
  const own = alternatives.filter(a => a.split(' ')[0] === command)
  return own.length ? own.map(a => `usage: board ${a}`).join('\n') : usage
}

// Everything after the first `--` is the command's own words, as they are (#404): neither the
// board's flags below nor --help are read there. Started by the sh shim under Git Bash
// (core/install-plan.ts GIT_BASH_PATHS, #532), the arguments came as typed, so a text that starts
// with / stays itself; the file and folder words are converted here (core/board-paths.ts), as Git
// Bash did, and neither of the shim's variables goes on to what the board starts.
const argv = takeGitBashArgs() ? withBoardPaths(process.argv.slice(2), cygpath) : process.argv.slice(2)
const dashes = argv.indexOf('--')
const args = dashes < 0 ? argv : argv.slice(0, dashes)
let target: string | undefined
const si = args.indexOf('--session')
if (si >= 0) {
  target = args[si + 1]
  args.splice(si, 2)
}
// fork: the new session's name.
let forkName: string | undefined
const ni = args.indexOf('--name')
if (ni >= 0) {
  forkName = args[ni + 1]
  args.splice(ni, 2)
}
// remind, every: wait until the session is free instead of arriving on time, mid-turn if need be.
const ii = args.indexOf('--idle')
const idle = ii >= 0
if (idle) args.splice(ii, 1)
const mode = (): { idle?: true } => (idle ? { idle: true } : {})
// sleep: the ones that are busy now go to sleep once they are free, instead of staying up.
const wi = args.indexOf('--when-free')
const whenFree = wi >= 0
if (whenFree) args.splice(wi, 1)
// sleep: this session too, once it is free; a word of any other command's text stays.
const mi = args[0] === 'sleep' ? args.indexOf('--self') : -1
const self = mi >= 0
if (self) args.splice(mi, 1)
// sleep: a pane where pi was stopped by hand, taken as that session asleep there (#178).
let piSessionFile: string | undefined
const pi = args[0] === 'sleep' ? args.indexOf('--pi-session') : -1
if (pi >= 0) {
  piSessionFile = args[pi + 1] ?? ''
  args.splice(pi, 2)
}
// move, handoff, switch: the owner's or a session's yes to a conversation going into a closed profile (#1642).
const ci = ['move', 'handoff', 'switch'].includes(args[0] ?? '') ? args.indexOf('--into-closed') : -1
const intoClosed = ci >= 0
if (intoClosed) args.splice(ci, 1)
// `board -- x` is no command, as before: not the bare `board`.
const [cmd = dashes < 0 ? 'show' : '--', ...given] = args
// `ask --grant … --grant-service …` (#1668) are two fields beside the question, never its words.
const { words: flagWords, grant, error: grantError } = cmd === 'ask' ? takeGrant(given) : { words: given, grant: null }
/** The command's words, the `--` kept for the parsers that read it themselves (thread, time, cal). */
const rest = dashes < 0 ? flagWords : [...flagWords, ...argv.slice(dashes)]
/** The same without that `--`: what this file's commands take as their words and text. */
const words = dashes < 0 ? flagWords : [...flagWords, ...argv.slice(dashes + 1)]
// `ask --service-ok` and `--service-confirm` (#1402) are flags also where there is no question for a
// service to answer.
const said = cmd === 'ask' ? words.filter((w, i) => !isServiceFlag(w) || i >= flagWords.length) : words
const text = said.join(' ').replace(/\s+/g, ' ').trim()
/** `board <command> --help` or `-h`, a word of its own before any `--` (#305). */
const helpAsked = flagWords.includes('--help') || flagWords.includes('-h')
const startup = cmd === 'resume' ? inspectConfigFile() : undefined
const cfg = loadConfig(startup)
const deps = defaultDeps(cfg)
/**
 * What this board's gates read (#775): the config, and on a node the card-level features its master
 * has on (watches, tasks, decisions; core/master-flags.ts), which run here for this computer's
 * sessions. Without `node` it is `cfg` itself and nothing more is read. Never written back.
 */
const gate = withMasterFlags(cfg, nodeConfig(cfg.node) ? readMasterFlags() : null)
/** The owner's zone for the schedule's times (#806, core/when.ts scheduleZone), on a node its master's (#1570); undefined: this computer's. */
const zone = scheduleZone(gate.time)
/** Set in main() when a session of a closed profile runs this (#1642); null for everyone else. */
let closed: ClosedView | null = null

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** The session a command is about. */
interface Session {
  key: string
  cwd: string
  name?: string | undefined
  pane?: string | null | undefined
  device?: string | null | undefined
  remoteItem?: Record<string, unknown> | undefined
}

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}
const paneOf = async (pane: string): Promise<HerdrPane | undefined> => {
  try {
    return (await snapshot()).panes.find(x => x.pane_id === pane)
  } catch (err) {
    if (nodeConfig(cfg.node) && cfg.web !== false) {
      const body = await boardAnswer()
      const items = Array.isArray(body?.items) ? body.items : null
      const it = items?.find(x => isRecord(x) && !x.device && x.sleeping !== true && x.pane === pane)
      if (isRecord(it)) {
        const sid =
          typeof it.session === 'string' && it.session
            ? it.session
            : typeof it.key === 'string' && it.key && it.key !== `pane-${pane}`
              ? it.key
              : null
        const title =
          typeof it.name === 'string' && it.name
            ? it.name
            : typeof it.autoName === 'string' && it.autoName
              ? it.autoName
              : undefined
        return {
          pane_id: pane,
          agent: typeof it.agent === 'string' && it.agent ? it.agent : 'claude',
          ...(sid && { agent_session: { value: sid } }),
          ...(typeof it.cwd === 'string' && it.cwd && { cwd: it.cwd }),
          ...(title && { name: title, terminal_title_stripped: title }),
        }
      }
    }
    throw err
  }
}

// Which session this is (#488): one reading with spawn-agent --thread, services/own-session.ts.
/** A real Claude child has a new id; a root Codex can carry the Claude id its hook recorded. */
const codexCaller = (): boolean => codexCallerOf(process.env, readCard)

/** A Codex child inherits its parent's pane env; only the reported root session owns its card. */
function codexSession(p: HerdrPane | undefined): (Session & { name: string }) | null {
  return codexSessionOf(p, process.env)
}
/** A pane-less Codex day session matching MokuPilot's running day state on this device. */
function codexDaySession(id: string | undefined): (Session & { name: string }) | null {
  const day = runningCodexDay(id, { disabled: cfg.mokupilot === false })
  if (!day) return null
  const card = readCard(day.session)
  const name = (typeof card?.name === 'string' && card.name) || day.name || day.session.slice(0, 8)
  const cwd = day.cwd || process.cwd()
  return { key: day.session, cwd, name, pane: undefined }
}
const agyCaller = (): boolean => agyCallerOf(process.env, readCard)
function agySession(p: HerdrPane | undefined): (Session & { name: string }) | null {
  return agySessionOf(p, process.env, id => deps.agy.rootSession(id))
}
/**
 * The sessions running in every profile listed, hidden ones too, this env's own folder first (its
 * answer wins), as the board reads them (services/board.ts collect).
 */
const liveSessions = (): Map<string, LiveHit> => {
  const profiles = deps.profiles()
  return deps.homes.liveSessions([profiles.inheritedDir, ...profiles.list.map(p => p.dir)])
}

let cachedMasterNodes: NodesConfig | null | undefined
/** This board's `nodes` configuration when it is a master; null otherwise (cached per process). */
function masterNodes(): NodesConfig | null {
  if (cachedMasterNodes === undefined) cachedMasterNodes = cfg.nodes ? nodesConfig(cfg.nodes, hostname()) : null
  return cachedMasterNodes
}

type MasterHit =
  | { kind: 'remote'; key: string; device: string; name: string; cwd: string; item: Record<string, unknown> }
  | { kind: 'local'; key: string; name: string; cwd: string; pane: string | null }
  | { kind: 'ambiguous'; error: string }
  | { kind: 'none' }

/** Match `word` against the master board's payload (local and node sessions); returns `'none'` on non-masters. */
async function matchMasterSession(word: string): Promise<MasterHit> {
  const nodes = masterNodes()
  if (!nodes || nodeConfig(cfg.node)) return { kind: 'none' }
  const body = cfg.web === false ? null : await boardAnswer()
  if (!body) {
    const at = parseNodeKey(word.trim())
    if (at && at.device !== nodes.id) throw new Error(NO_BOARD)
    return { kind: 'none' }
  }
  const A = await import('../core/agent-send.ts')
  const own = A.ownDeviceOf(body) || nodes.id
  const rawItems = Array.isArray(body.items) ? body.items : []
  const hit =
    A.resolveTarget(A.targetsOf(rawItems, own), word, own) ??
    A.resolveTarget(A.targetsOf(rawItems, own, { includePaneless: true }), word, own)
  if (!hit) return { kind: 'none' }
  if ('error' in hit) return { kind: 'ambiguous', error: hit.error }
  if (hit.target.device !== null) {
    const raw = rawItems.find(i => isRecord(i) && i.key === hit.target.key)
    return {
      kind: 'remote',
      key: hit.target.key,
      device: hit.target.device,
      name: hit.target.name,
      cwd: hit.target.cwd,
      item: isRecord(raw) ? raw : {},
    }
  }
  return { kind: 'local', key: hit.target.key, name: hit.target.name, cwd: hit.target.cwd, pane: hit.target.pane }
}

async function resolveMasterSession(word: string): Promise<Exclude<MasterHit, { kind: 'ambiguous' }>> {
  const hit = await matchMasterSession(word)
  if (hit.kind === 'ambiguous') throw new Error(hit.error)
  return hit
}

function remoteLine(item: Record<string, unknown>, cwd: string): string {
  const cat = (typeof item.category === 'string' && item.category) || categoryFor(cfg, cwd)
  // Its sub-lane (#1251): an item has one only while sub-lanes are on.
  const sub = subLanesOn(gate) && item.category && typeof item.subLane === 'string' ? item.subLane : undefined
  const parts = [cat ? `${laneLabel(cat, sub)}${item.category ? '' : ' (guessed)'}` : 'category: not set']
  if (typeof item.doing === 'string' && item.doing) parts.push(`doing: ${item.doing}`)
  if (typeof item.wait === 'string' && item.wait) parts.push(`waiting: ${item.wait}`)
  if (typeof item.ask === 'string' && item.ask) parts.push(`asks the user: ${item.ask}`)
  if (typeof item.result === 'string' && item.result) parts.push(`done: ${item.result}`)
  if (item.favorite) parts.push('favorite')
  return parts.join(' · ')
}

async function postRemoteSession(
  key: string,
  action: string,
  body: Record<string, unknown>,
  device: string,
  name: string,
  /** What to say when the node has no such session (404), in place of its own words. */
  gone?: string,
): Promise<Record<string, unknown>> {
  const { boardCall, relayLine } = await import('./node-remote-cli.ts')
  const r = await boardCall(cfg.port, `/api/session/${encodeURIComponent(key)}/${action}`, {
    ask: localFetch(cfg),
    method: 'POST',
    body,
  })
  if (!r) throw new Error(NO_BOARD)
  const plain = relayLine(r)
  if (plain) throw new Error(`${name}: ${plain}`)
  if (r.status === 404 && gone) throw new Error(`${name}: ${gone}`)
  if (r.body.ok !== true) {
    const rawErr = typeof r.body.error === 'string' && r.body.error ? r.body.error : `HTTP ${r.status}`
    throw new Error(`${name}: ${nodeErrorLine(rawErr, device)}`)
  }
  return r.body
}

/**
 * { key, cwd } of the session the command is about. `archived`: a --session name or pane that
 * no session on the board has may be an archived one's (its entries wait in its record).
 */
async function resolveSession({ archived = false }: { archived?: boolean } = {}): Promise<Session> {
  // A closed profile (#1642) names only what it sees; anything else is as if it were not there.
  if (target && closed) {
    const item = await closedFind(closed, target)
    if (!item) throw new Error(`no session "${target}" on the board${archived ? ' or in its archive' : ''}`)
    return { key: item.key, cwd: item.cwd, name: item.name, pane: item.pane }
  }
  if (target) {
    if (!nodeConfig(cfg.node) && masterNodes()) {
      const hit = await resolveMasterSession(target)
      if (hit.kind === 'remote')
        return { key: hit.key, cwd: hit.cwd, name: hit.name, device: hit.device, remoteItem: hit.item }
      if (hit.kind === 'local') return { key: hit.key, cwd: hit.cwd, name: hit.name, pane: hit.pane }
    }
    if (UUID.test(target)) return { key: target, cwd: '' }
    const t = target.toLowerCase()
    const item = (await collect(deps)).find(i =>
      (nodeConfig(cfg.node)
        ? [i.name, i.autoName, i.pane, i.session, i.key]
        : [i.name, i.autoName, i.pane, i.session]
      ).some(v => v && v.toLowerCase() === t),
    )
    if (item) return { key: item.key, cwd: item.cwd, name: item.name, pane: item.pane }
    const r = archived
      ? listArchive().find(x => [x.name, x.autoName, x.pane, x.session, x.key].some(v => v && v.toLowerCase() === t))
      : undefined
    if (!r) throw new Error(`no session "${target}" on the board${archived ? ' or in its archive' : ''}`)
    return { key: r.key, cwd: r.cwd, name: r.name }
  }
  const pane = process.env.HERDR_PANE_ID
  const fromCodex = codexCaller()
  const fromAgy = !fromCodex && agyCaller()
  let reported: HerdrPane | undefined
  if (fromCodex && pane) {
    reported = await paneOf(pane)
    const codex = codexSession(reported)
    if (codex) return codex
  }
  if (fromCodex && !pane) {
    const day = codexDaySession(process.env.CODEX_THREAD_ID)
    if (day) return day
  }
  if (fromAgy && pane) {
    reported = await paneOf(pane)
    const agy = agySession(reported)
    if (agy) return agy
  }
  const own = process.env.CLAUDE_CODE_SESSION_ID
  if (isOwnerServiceKey(own)) {
    const service = ownerServices().find(s => s.key === own)
    if (!service) throw new Error('Owner service was revoked')
    return { ...service, cwd: process.cwd() }
  }
  if (own) {
    return {
      key: own,
      cwd: process.cwd(),
      name: liveSessions().get(own)?.session.name,
      pane: process.env.HERDR_PANE_ID,
    }
  }
  if (pane) {
    const p = fromCodex || fromAgy ? reported : await paneOf(pane)
    if (p?.agent) return { key: p.agent_session?.value ?? `pane-${pane}`, cwd: p.cwd ?? '', pane }
  }
  throw new Error('cannot tell which session this is: run it from a Claude session, or pass --session')
}

/** The sessions of this computer a closed caller sees (#1642). */
const closedItems = async (view: ClosedView): Promise<Item[]> =>
  visibleItems(
    view,
    (await collect(deps)).filter(i => !i.device),
  )

async function closedFind(view: ClosedView, name: string): Promise<Item | undefined> {
  const t = name.toLowerCase()
  return (await closedItems(view)).find(i =>
    [i.name, i.autoName, i.pane, i.session, i.key].some(v => v && v.toLowerCase() === t),
  )
}

/**
 * A command of a closed profile's session (#1642): refused unless core/closed-view.ts names it, and
 * the ones that show others held to what it sees. True: answered here.
 */
async function closedCommand(view: ClosedView): Promise<boolean> {
  const kind = Object.hasOwn(CLOSED_COMMANDS, cmd) ? CLOSED_COMMANDS[cmd] : undefined
  const refused = () => new Error(`board ${cmd}: not available to sessions of this profile`)
  if (!kind || kind === 'refused') throw refused()
  if (cmd === 'cats') {
    const list = laneList(ownLanes(cfg, view.lane), subLanesOn(gate))
    console.log(list || 'no lane set')
    return true
  }
  if (cmd === 'list') {
    const soonest = new Map<string, number>()
    for (const e of listEntries()) if (!soonest.has(e.key)) soonest.set(e.key, e.next)
    const items = await closedItems(view)
    for (const l of formatListLines(items, ownLanes(cfg, view.lane), { soonest, now: Date.now(), includeNote: true }))
      console.log(l)
    return true
  }
  // Its own lane only: none other is told apart from one that does not exist, and none is made.
  if (cmd === 'cat') {
    const [lane = ''] = (words[0] ?? '').toLowerCase().split('/')
    if (words.length !== 1 || !view.lane || lane !== view.lane) throw new Error(`no lane "${words[0] ?? ''}"`)
  }
  if (cmd === 'schedule' && (flagWords.includes('--all') || flagWords.includes('--move'))) throw refused()
  // On a node the master holds the threads: only one that says it filters them is asked.
  if (cmd === 'thread' && nodeConfig(cfg.node) && !readMasterFlags()?.closedRule)
    throw new Error("board thread: the main board's version cannot hold this profile to its own threads yet")
  // The relay speaks to the server as whoever its env or flag names; a closed session has no use for it.
  if (cmd === 'mcp' && (flagWords.includes('--http') || target !== undefined)) throw refused()
  // Itself and the sessions of its own profile; any other name is nobody's.
  if (cmd === 'sleep') {
    if (target !== undefined) throw refused()
    for (const [i, word] of words.entries()) {
      const item = await closedFind(view, word)
      if (!item) throw new Error(`no session "${word}" on the board`)
      words[i] = item.key
    }
  }
  // Another session of its own profile is shown as the list has it: a lane not its own is left out.
  if (cmd === 'show' && target !== undefined) {
    const item = await closedFind(view, target)
    if (!item) throw new Error(`no session "${target}" on the board`)
    if (item.key !== view.self) {
      const lines = formatListLines([item], ownLanes(cfg, view.lane), {
        soonest: new Map(),
        now: Date.now(),
        includeNote: true,
      })
      for (const l of lines) console.log(l)
      return true
    }
  }
  if (cmd === 'presence' && words.length > 0) throw refused()
  // A watch's command is the board's to run, outside this session's permissions: not for it.
  if (cmd === 'wait' && flagWords.includes('--probe')) throw refused()
  if (cmd === 'unschedule' && words[0] && words[0].toLowerCase() !== 'all') {
    const id = words[0].toLowerCase()
    const own = (await resolveSession()).key
    const mine =
      listEntries().some(e => e.id === id && e.key === own) ||
      listWatches().some(w => w.id === id && w.key === own) ||
      heldEntry(id)?.record.key === own
    if (!mine) throw new Error(`no entry "${words[0]}"; see board schedule`)
  }
  return false
}

/** The session running this command, { key, name }, or null outside one. */
function ownSession(): Promise<(SessionRef & { terminal?: string }) | null> {
  return ownSessionOf({
    env: process.env,
    paneOf,
    readCard,
    nameOf: key => liveSessions().get(key)?.session.name,
    codexDayOf: codexDaySession,
  })
}

/** The node session (key and lane) for forwarded commands; called only while `node` is configured. */
async function nodeCaller(): Promise<{ key: string; lane: string | null } | null> {
  const s = target ? await resolveSession().catch(() => null) : await ownSession().catch(() => null)
  if (!s) return null
  const card = readCard(s.key)
  const cwd = 'cwd' in s && typeof s.cwd === 'string' && s.cwd ? s.cwd : process.cwd()
  const lane = (typeof card?.category === 'string' && card.category) || categoryFor(cfg, cwd) || null
  return { key: s.key, lane }
}

/** Forward a read command (`cats`, `list`) from a node when the master answers; fall back locally when unreachable. */
async function tryNodeRead(cmd: 'cats' | 'list', fallbackNote: string): Promise<boolean> {
  if (!nodeConfig(cfg.node)) return false
  const caller = await nodeCaller()
  const { callBoard, callBoardAsOwner } = await import('./node-call.ts')
  const answer = caller?.key
    ? await callBoard(cfg.port)({ cmd, argv: [], session: caller.key, lane: null, files: [] })
    : await callBoardAsOwner(cfg.port)({ cmd, argv: [] })
  if (answer?.state === 'answered') {
    if (answer.code === UPLINK_REFUSED && answer.err.some(l => /is not taken from a node/i.test(l))) {
      console.error(
        `board ${cmd} is not supported by the board's computer yet: update the master board to a newer version`,
      )
      process.exitCode = 1
      return true
    }
    for (const l of answer.out) console.log(l)
    for (const l of answer.err) console.error(l)
    process.exitCode = answer.code
    return true
  }
  console.error(fallbackNote)
  return false
}

/**
 * The entries the master holds for a session of this node (#806, `board schedule`): its lines, and a
 * note for stderr when it could not say (unreachable, or a master from before it answered this).
 * Asked only while `node` is configured.
 */
async function masterSchedule(key: string): Promise<{ lines: string[]; note: string }> {
  const { callBoard } = await import('./node-call.ts')
  const answer = await callBoard(cfg.port)({ cmd: 'schedule', argv: [], session: key, lane: null, files: [] })
  if (answer?.state === 'answered' && answer.code === 0) return { lines: answer.out, note: '' }
  if (
    answer?.state === 'answered' &&
    answer.code === UPLINK_REFUSED &&
    answer.err.some(l => /is not taken from a node/i.test(l))
  )
    return {
      lines: [],
      note: "note: the board's computer runs an older version and does not list the entries it holds for this session",
    }
  if (answer?.state === 'answered') return { lines: [], note: answer.err.join(' ') }
  return {
    lines: [],
    note: "note: the board's computer is not reachable: the entries it holds for this session are not listed",
  }
}

/** `board unschedule all` on a node (#806): the master's entries for the session go too; its line, or why not. */
async function masterUnscheduleAll(key: string): Promise<void> {
  const { callBoard } = await import('./node-call.ts')
  const answer = await callBoard(cfg.port)({
    id: randomUUID(),
    cmd: 'unschedule',
    argv: ['all'],
    session: key,
    lane: null,
    files: [],
  })
  if (answer?.state === 'answered' && answer.code === 0) for (const l of answer.out) console.log(l)
  else if (answer?.state === 'answered' && answer.code === UPLINK_REFUSED)
    console.error("note: the board's computer runs an older version and kept the entries it holds for this session")
  else if (answer?.state === 'answered') for (const l of answer.err) console.error(l)
  else console.error("note: the board's computer is not reachable: the entries it holds for this session stay there")
}

/**
 * `board doing / done / clear` with decisions on: the card's open decision withdrawn. On a node
 * (#781) its master holds it: it leaves this card, and the master, seeing the card without it,
 * withdraws it there; this computer's database is not opened.
 */
async function withdraw(key: string, now: number): Promise<void> {
  if (!nodeConfig(cfg.node)) return (await import('./decisions-cli.ts')).withdrawDecision(key, now)
  if (readCard(key)?.decision !== undefined) writeCard(key, { decision: '' })
}

/**
 * `board ask` in a session on a node with decisions on (#781). With options its master holds the
 * question (the uplink's `ask`) and this card gets the decision it holds, which the master's board
 * shows and answers; a plain one is this card's ask, as without decisions. A master that is not
 * reachable, or does not take it yet: the question still goes on the card, without options, and
 * the line says so. What goes after the card's line.
 */
async function askOnNode(
  on: NonNullable<ReturnType<typeof decisionsConfig>>,
  s: Session,
  own: boolean,
  now: number,
): Promise<string> {
  const plain = (question: string, note = ''): string => {
    writeCard(s.key, { ask: question, askSince: now, by: 'agent', decision: '' })
    return note
  }
  if (!DECISION_FLAGS.some(f => flagWords.includes(f))) {
    if (!text) throw new Error('usage: board ask <question>')
    return plain(text)
  }
  const after = dashes < 0 ? [] : argv.slice(dashes + 1)
  const { DecisionError, parseAsk } = await import('../core/decisions.ts')
  // Read here first, so a question the master would refuse is refused without a call.
  const spec = parseAsk(flagWords, after, on)
  if (!own)
    throw new DecisionError(
      'other',
      "--option and --default-after are for the session's own question: ask another session's card without them",
    )
  const card = readCard(s.key)
  const lane = (typeof card?.category === 'string' && card.category) || categoryFor(cfg, s.cwd) || null
  const { callBoard } = await import('./node-call.ts')
  const answer = await callBoard(cfg.port)({
    cmd: 'ask',
    argv: [...flagWords, '--', ...after],
    session: s.key,
    lane,
    files: [],
    // Another session's was refused above.
    own: true,
  })
  if (answer?.state === 'answered' && answer.code === 0 && answer.decision) {
    writeCard(s.key, { ask: spec.question, askSince: now, by: 'agent', decision: masterHeld(answer.decision) })
    return answer.out.join(' ')
  }
  if (answer?.state === 'answered' && answer.code !== 0 && answer.code !== UPLINK_REFUSED)
    throw new Error(answer.err.join('\n') || "the board's computer did not take the question")
  const why = answer?.state === 'answered' ? 'does not take questions with options yet' : 'is not reachable'
  return plain(
    spec.question,
    ` · note: the board's computer ${why}, so this asks without options and no default will answer it`,
  )
}

/** Merge master and local node decisions on `board decisions [--done] [--json]` (#698). */
async function decisionsOnNode(args: readonly string[]): Promise<void> {
  const json = args.includes('--json')
  const wantDone = args.includes('--done')
  const unknown = args.filter(w => w !== '--json' && w !== '--done')
  if (unknown.length) throw new Error('usage: board decisions [--done] [--json]')
  const fail = (code: string, message: string, exit = 1): void => {
    if (json) console.log(JSON.stringify({ ok: false, error: code, message }))
    else console.error(message)
    process.exitCode = exit
  }
  const caller = await nodeCaller()
  const argv = [...(wantDone ? ['--done'] : []), '--json']
  const { callBoard, callBoardAsOwner } = await import('./node-call.ts')
  // Outside a session (#780): the owner's, up the relay.
  const answer = caller?.key
    ? await callBoard(cfg.port)({ cmd: 'decisions', argv, session: caller.key, lane: null, files: [] })
    : await callBoardAsOwner(cfg.port)({ cmd: 'decisions', argv })
  const now = Date.now()
  const localOn = decisionsConfig(cfg.decisions) !== null
  const [cliMod, svcMod] = await Promise.all([import('./decisions-cli.ts'), import('../services/decisions.ts')])
  type Row = import('../adapters/decision-store.ts').DecisionRow
  const cards = allCards()
  // A plain ask stays on this node. Its display name may be known only to the running board (#1344).
  const itemNames = new Map<string, string>()
  if (!wantDone && cfg.web !== false && [...cards.values()].some(c => c.ask && !c.name && !c.decision)) {
    const { boardItemsOf } = await import('./node-remote-cli.ts')
    for (const item of boardItemsOf((await boardAnswer())?.items)) {
      const name = cleanName(item.name) || cleanName(item.autoName)
      if (!item.device && name) itemNames.set(item.key, name)
    }
  }
  const localOpen: DecisionView[] = svcMod.decisionsFromCards(cards, now, itemNames)
  const localDone: Row[] = svcMod.decisionsDone({ limit: 20 })

  if (answer?.state !== 'answered') {
    if (!localOn && !localOpen.length && !localDone.length)
      return fail(
        answer ? 'unreachable' : 'board',
        answer ? "the board's computer is not reachable" : 'the board does not run on this computer: nothing was sent',
      )
    console.error("note: the board's computer is not reachable; showing this node's decisions only")
    const lines = wantDone
      ? cliMod.formatDecisionsDone(localDone, now, json)
      : cliMod.formatDecisionItems(localOpen, now, json)
    for (const l of lines) console.log(l)
    return
  }
  if (answer.code !== 0) {
    if (answer.code === UPLINK_REFUSED && answer.err.some(l => /is not taken from a node/i.test(l)))
      return fail(
        'master_outdated',
        "board decisions is not supported by the board's computer yet: update the master board to a newer version",
      )
    const parsed = (() => {
      try {
        return JSON.parse(answer.out.join('\n')) as { error?: unknown; message?: unknown }
      } catch {
        return null
      }
    })()
    if (parsed?.error === 'off' && (localOn || localOpen.length || localDone.length)) {
      const lines = wantDone
        ? cliMod.formatDecisionsDone(localDone, now, json)
        : cliMod.formatDecisionItems(localOpen, now, json)
      for (const l of lines) console.log(l)
      return
    }
    if (json && answer.out.length) {
      for (const l of answer.out) console.log(l)
      process.exitCode = answer.code
      return
    }
    if (parsed && typeof parsed.message === 'string')
      return fail(String(parsed.error ?? 'failed'), parsed.message, answer.code)
    for (const l of answer.out) console.log(l)
    for (const l of answer.err) console.error(l)
    process.exitCode = answer.code
    return
  }

  let remote: Record<string, unknown> | null = null
  try {
    remote = JSON.parse(answer.out.join('\n')) as Record<string, unknown>
  } catch {}
  if (wantDone) {
    const byId = new Map<string, Row>()
    const remoteRows = Array.isArray(remote?.done) ? (remote.done as Row[]) : []
    for (const r of remoteRows) byId.set(r.id, r)
    for (const r of localDone) if (!byId.has(r.id)) byId.set(r.id, r)
    const merged = [...byId.values()]
      .sort((a, b) => (b.answeredAt ?? b.askedAt ?? 0) - (a.answeredAt ?? a.askedAt ?? 0))
      .slice(0, 20)
    for (const l of cliMod.formatDecisionsDone(merged, now, json)) console.log(l)
    return
  }
  const byKey = new Map<string, DecisionView>()
  const keyOf = (d: DecisionView): string => (d.id ? `id:${d.id}` : `card:${d.key}\u0000${d.question}`)
  const remoteItems = Array.isArray(remote?.items) ? (remote.items as DecisionView[]) : []
  for (const d of remoteItems) byKey.set(keyOf(d), d)
  for (const d of localOpen) {
    const k = keyOf(d)
    if (!byKey.has(k)) byKey.set(k, d)
  }
  for (const l of cliMod.formatDecisionItems(orderQueue([...byKey.values()]), now, json)) console.log(l)
}

/**
 * Where an entry is for: the session, and its pane and folder, which find it again after /clear
 * gives it a new id. The folder is the pane's as herdr sees it (what the scheduler compares
 * with), not this shell's, which a `cd` may have moved; `from` is who set it, when that is
 * another session.
 */
async function entryFor(s: Session) {
  const setter = target ? await ownSession() : null
  if (s.device) {
    return {
      key: s.key,
      name: s.name ?? '',
      ...(setter && setter.key !== s.key && { from: setter }),
    }
  }
  let cwd = ''
  try {
    if (s.pane) cwd = (await paneOf(s.pane))?.cwd ?? ''
  } catch {}
  cwd ||= liveSessions().get(s.key)?.session.cwd || s.cwd || ''
  return {
    key: s.key,
    name: s.name ?? '',
    ...(s.pane && { pane: s.pane }),
    ...(cwd && { cwd }),
    ...(setter && setter.key !== s.key && { from: setter }),
  }
}

/** One fresh fetch of the web board's payload, else null. */
async function fetchBoard(port: unknown): Promise<Record<string, unknown> | null> {
  try {
    const res = await localFetch(cfg)(`http://127.0.0.1:${Number(port) || 12422}/api/board`, {
      signal: AbortSignal.timeout(1500),
    })
    const body: unknown = await res.json()
    return isRecord(body) ? body : null
  } catch {
    return null
  }
}

/** The web board's payload when it answers now (asked once), else null. */
let webBoard: Promise<Record<string, unknown> | null> | undefined
function boardAnswer(): Promise<Record<string, unknown> | null> {
  webBoard ??= fetchBoard(cfg.port)
  return webBoard
}

/** Whether a board that runs the schedule answers now. */
const schedulerRuns = (
  c: typeof cfg = cfg,
  board: () => Promise<Record<string, unknown> | null> = boardAnswer,
): Promise<boolean> => schedulerRunsNow(c.web !== false, board)

/**
 * The profiles with the board's own: the folder the running web board says its env points to
 * (its payload's `inherited` profile). This command runs in a session's env, which may be another
 * profile's than the board's (and herdr's); with no board answering, it is the best there is.
 */
async function boardProfiles(): Promise<ProfileSet> {
  const set = deps.profiles()
  const body = cfg.web === false ? null : await boardAnswer()
  const listed = Array.isArray(body?.profiles) ? body.profiles : []
  const own = listed.find(p => isRecord(p) && p.inherited === true)
  return isRecord(own) && typeof own.dir === 'string' ? profileSet(set.list, own.dir) : set
}

/**
 * `board send`, and for a closed profile's answer (#1642): its address is used up only once the send
 * was taken, and a refusal says nothing of who it was to.
 */
async function runSend(...args: Parameters<typeof sendOnce>): ReturnType<typeof sendOnce> {
  if (args[2]?.lane) return sendOnce(...args)
  const word = args[0].trim()
  // Looked up by the session the address was given to: a closed one by who it is, never by --session.
  const self = !isReply(word) ? null : closed ? closed.self : (await resolveSession()).key
  if (self === null || peekReply(word, self) === null) return sendOnce(...args)
  // One send at a time goes by an address.
  if (!claimReply(word))
    return { code: 1, out: [], err: ['board send: not sent: this address is being answered already'] }
  const r = await sendOnce(...args).catch(err => {
    releaseReply(word)
    throw err
  })
  if (r.code === 0) {
    spendReply(word)
    return r
  }
  releaseReply(word)
  // A session that is not closed may read who it is.
  if (!closed) return r
  // What the board says of itself names nobody; anything else may, and is not repeated.
  const own = r.err.filter(l => l.startsWith('the board '))
  const err = 'board send: not sent: check the text and the files; the address still works'
  return { code: r.code, out: [], err: [...own, err] }
}

/** A closed session on a node (#1642) answers an address it was given; nothing the master says of others comes back. */
async function replyFromNode(
  to: string,
  message: string,
  session: string,
  config: typeof cfg,
): Promise<{ code: number; out: string[]; err: string[] }> {
  const failed = { code: 1, out: [], err: ['board send: not sent; this profile answers an address it was given, once'] }
  if (!isReply(to)) return failed
  const { callBoard } = await import('./node-call.ts')
  // An address this computer made answers a session of its own; any other one is the master's.
  const argv = [peekReply(to, session) ?? to, message]
  const answer = await callBoard(config.port)({ cmd: 'send', argv, session, lane: null, files: [], closed: true })
  return answer?.state === 'answered' && answer.code === 0 ? { code: 0, out: ['ok · reply queued'], err: [] } : failed
}

async function closedFolder(view: ClosedView): Promise<string> {
  const item = (await closedItems(view)).find(i => i.key === view.self)
  if (!item) throw new Error('attachment unavailable')
  const { launchFolder } = await import('../adapters/incoming.ts')
  return launchFolder(item)
}

/** Shared implementation of `board send` (#619, #1035, #1126) and MCP `SendMessage` (#628). */
async function sendOnce(
  to: string,
  message: string,
  {
    files = [],
    fresh = false,
    config = cfg,
    now: urgent = false,
    lane = false,
  }: { files?: readonly string[]; fresh?: boolean; config?: typeof cfg; now?: boolean; lane?: boolean } = {},
): Promise<{ code: number; out: string[]; err: string[] }> {
  if (!to.trim() || !message.trim())
    return { code: 1, out: [], err: ['usage: board send <name|key> "<text>" [--file <path>]...'] }
  const s = lane ? await ownSession() : await resolveSession()
  if (!s || (lane && (target || isOwnerServiceKey(s.key))))
    return { code: 1, out: [], err: ['Use --lane from your own session'] }
  const { nodeConfig } = await import('../core/nodes.ts')
  const node = nodeConfig(config.node)
  // A closed profile (#1642) answers an address it was given, once, or writes to its own profile.
  let answers: string | null = null
  if (closed) {
    if (lane && (closed.self !== s.key || closed.lane !== to.split('/')[0] || !closed.profile))
      return { code: 1, out: [], err: ['Category unavailable to this profile'] }
    if (files.length) {
      try {
        const { stageFiles } = await import('../adapters/incoming.ts')
        files = stageFiles(files, await closedFolder(closed))
      } catch {
        return { code: 1, out: [], err: ['board send: attachment unavailable'] }
      }
    }
    // On a node the master holds the addresses and the sessions: it is asked only when it says it
    // holds this profile to its own.
    if (!lane && node && isReply(to.trim()) && !files.length)
      return replyFromNode(to.trim(), message, closed.self, config)
    if (node && !readMasterFlags()?.closedRule)
      return { code: 1, out: [], err: ["board send: the main board's version cannot hold this profile to its own yet"] }
    if (!lane && !node) answers = peekReply(to.trim(), closed.self)
  } else if (!lane && !node && isReply(to.trim())) {
    // A session whose profile the board could not tell got an address too (closedRecipient): it works.
    answers = peekReply(to.trim(), s.key)
  }
  if (node) {
    const { callBoard } = await import('./node-call.ts')
    if (lane) {
      const { statSendFiles } = await import('../adapters/send-files.ts')
      const stated = files.length ? statSendFiles(files) : { items: [] }
      if ('error' in stated) return { code: 1, out: [], err: [stated.error] }
      const answer = await callBoard(config.port)({
        cmd: 'lane-send',
        argv: ['--lane', to, '--', message],
        session: s.key,
        lane: null,
        files: stated.items.map(i => i.abs),
        ...(closed && { closed: true }),
      })
      return answer?.state === 'answered'
        ? answer
        : { code: 1, out: [], err: ['No confirmation from the main board. Check before retrying.'] }
    }
    let argv: string[] = urgent ? ['--now', '--', to, message] : [to, message]
    let absFiles: string[] = []
    if (files.length) {
      const [{ statSendFiles }, A] = await Promise.all([
        import('../adapters/send-files.ts'),
        import('../core/agent-send.ts'),
      ])
      const stated = statSendFiles(files)
      if ('error' in stated) return { code: 1, out: [], err: [stated.error] }
      const checked = await callBoard(config.port)({
        cmd: 'agents',
        argv: ['--json'],
        session: s.key,
        lane: null,
        files: [],
      })
      let sameDevice = false
      if (checked?.state === 'answered' && checked.code === 0) {
        try {
          const hits = A.matching(JSON.parse(checked.out.join('\n')) as AgentView[], to).filter(
            t => !t.self && t.key !== `@${node.id}:${s.key}`,
          )
          sameDevice = hits.length === 1 && hits[0]?.device === node.id && !hits[0]?.closed && !closed
        } catch {}
      }
      const paths = stated.items.map(i => i.abs)
      // Only the master knows whether this recipient can take the message now. A held
      // attachment must survive a move of its source, even on the sender's own node.
      if (sameDevice && !config.codexOnly) {
        argv = [...(urgent ? ['--now'] : []), '--', to, A.appendSendFiles(message, paths)]
      } else {
        const msgErr = A.checkSendFilesMessage(message)
        if (msgErr) return { code: 1, out: [], err: [msgErr] }
        absFiles = paths
        argv = [...(urgent ? ['--now'] : []), ...absFiles.flatMap(f => ['--file', f]), '--', to, message]
      }
    }
    const answer = await callBoard(config.port)({
      ...(absFiles.length && { id: randomUUID() }),
      cmd: 'send',
      argv,
      session: s.key,
      lane: null,
      files: absFiles,
      ...(closed && { closed: true }),
    })
    if (!answer) return { code: 1, out: [], err: ['the board does not run on this computer: nothing was sent'] }
    // Not reachable, or no answer in time: the master may have queued it all the same.
    if (answer.state !== 'answered')
      return {
        code: 1,
        out: [],
        err: ["the board's computer did not answer: it may not have been sent; check before sending it again"],
      }
    return { code: answer.code, out: answer.out, err: answer.err }
  }
  const board = async (): Promise<Record<string, unknown> | null> =>
    config.web === false ? null : fresh ? fetchBoard(config.port) : boardAnswer()
  const body = await board()
  if (!body) return { code: 1, out: [], err: ['the board does not run: nothing was sent (open it first)'] }
  const A = await import('../core/agent-send.ts')
  const own = A.ownDeviceOf(body)
  if (lane) {
    const { queueLane } = await import('../services/lane-master.ts')
    const staged = files.length && !closed ? (await import('../adapters/incoming.ts')).stageFiles(files) : files
    return queueLane(
      to,
      message,
      s.key,
      Array.isArray(body.items) ? body.items : [],
      own,
      A.offlineDevices(body),
      !!closed,
      staged,
    )
  }
  let targets = A.targetsOf(body.items, own)
  const from = { key: s.key, name: targets.find(t => t.key === s.key)?.name ?? s.name ?? '', device: null }
  if (closed) {
    const seen = new Set((await closedItems(closed)).map(i => i.key))
    targets = targets.filter(t => (answers ? t.key === answers : seen.has(t.key)))
  } else if (answers) targets = targets.filter(t => t.key === answers)
  const now = Date.now()
  const make = (msg: string) => A.planSend({ targets, to: answers ?? to, message: msg, from, own, now })
  let plan = make(message)
  if ('error' in plan) return { code: 1, out: [], err: [plan.error] }
  let attachments: string[] | undefined
  const recipientItem = config.codexOnly ? toItem(body, plan.target.key) : undefined
  const held = blocked(scope(config), plan.target.agent, recipientItem)
  if (files.length && (held || toItem(body, plan.target.key)?.closed)) {
    const msgErr = A.checkSendFilesMessage(message)
    if (msgErr) return { code: 1, out: [], err: [msgErr] }
    try {
      const { stageFiles } = await import('../adapters/incoming.ts')
      attachments = closed ? [...files] : stageFiles(files)
    } catch {
      return { code: 1, out: [], err: ['board send: attachment unavailable'] }
    }
  } else if (files.length) {
    const { packSendBundle, postUpload, statSendFiles } = await import('../adapters/send-files.ts')
    let delivered: string[]
    let slot = ''
    if (plan.target.device === null) {
      const stated = statSendFiles(files)
      if ('error' in stated) return { code: 1, out: [], err: [stated.error] }
      delivered = stated.items.map(i => i.abs)
    } else {
      if (A.offlineDevices(body).has(plan.target.device))
        return { code: 1, out: [], err: [`node ${plan.target.device} is offline: files could not be delivered`] }
      const msgErr = A.checkSendFilesMessage(message)
      if (msgErr) return { code: 1, out: [], err: [msgErr] }
      const packed = packSendBundle(files)
      if ('error' in packed) return { code: 1, out: [], err: [packed.error] }
      const port = typeof config.port === 'number' ? config.port : 12422
      const pushed = await postUpload(
        localFetch(config),
        `http://127.0.0.1:${port}/api/upload?key=${encodeURIComponent(plan.target.key)}`,
        'send.tar',
        packed.bytes,
        { 'x-unpack': 'tar' },
      )
      if (!pushed.ok) return { code: 1, out: [], err: [pushed.error] }
      slot = pushed.path
      delivered = pushed.paths ?? [pushed.path]
    }
    plan = make(A.appendSendFiles(message, delivered, slot || undefined))
    if ('error' in plan) return { code: 1, out: [], err: [plan.error] }
  }
  if (attachments) Object.assign(plan.entry, { attachments })
  const recipient = plan.target.key
  // The one answering an address hears nothing of who it was; one writing to a closed session, that it is.
  const sent = answers ? () => 'ok · reply queued' : (line: string) => line + closedWarning(body, recipient, s.key)
  if (held) {
    addEntry(plan.entry)
    return { code: 0, out: [sent(`${unavailable} Message held.`)], err: [] }
  }
  if (urgent && !answers) {
    const [{ deliverUrgent }, { promptOf }] = await Promise.all([
      import('../adapters/send-urgent.ts'),
      import('../core/schedule-rules.ts'),
    ])
    const to = plan.target
    const prompt = promptOf(veiledEntry({ ...plan.entry, id: '' }, toItem(body, to.key)), now)
    const port = typeof config.port === 'number' ? config.port : 12422
    const r = await deliverUrgent({
      target: plan.target,
      prompt,
      port,
      ...(attachments && { attachments }),
      offline: A.offlineDevices(body),
      fetchFn: localFetch(config),
    })
    if (r.ok) return { code: 0, out: [sent(A.typedNowLine(plan.target, own))], err: [] }
    if (!r.queue) return { code: 1, out: [], err: [r.error] }
    addEntry(plan.entry)
    const note = (await schedulerRuns(config, async () => body))
      ? ''
      : ' · note: no board with the scheduler is running now; this goes out once one runs (late, with a note)'
    return { code: 0, out: [`${sent(A.queuedFallbackLine(plan.target, own, r.why))}${note}`], err: [] }
  }
  addEntry(plan.entry)
  const note = (await schedulerRuns(config, async () => body))
    ? ''
    : ' · note: no board with the scheduler is running now; this goes out once one runs (late, with a note)'
  return { code: 0, out: [`${sent(plan.line)}${note}`], err: [] }
}

/** The board payload's item by its key, for what is known of a recipient. */
const toItem = (body: Record<string, unknown>, key: string): Item | undefined =>
  (Array.isArray(body.items) ? (body.items as Item[]) : []).find(i => i.key === key)

/**
 * Said to a sender whose recipient runs in a closed profile (#1642) and who does not itself: the text
 * goes as written, so it is the sender's to keep other names out of it.
 */
function closedWarning(body: Record<string, unknown>, to: string, from: string): string {
  const shut = closedKeys(body.items)
  return shut.has(to) && !shut.has(from)
    ? ' · note: the recipient\'s profile is closed: it reads your text as written, from "the board"; name no other lane, client or session in it'
    : ''
}

/**
 * `board send [--now] <name|key> "<text>" [--file <path>]...` (#619, #1035, #1126, core/agent-send.ts):
 * a message to a session on the board, this computer's or a node's, typed in even while it works
 * (core/agent-send.ts waitsUntilFree) and waking it first if it sleeps; the answer comes back the
 * same way. With `--now`, types directly into a Claude Code pane even mid-turn (falling back to the queue if not possible). A name two
 * sessions share takes the ref the list shows ("Name [1a2b3c4d]"). On a node it goes to the master,
 * which holds the board (services/nodes/uplink.ts), and is not kept when the master is not there.
 */
async function sendCmd(): Promise<void> {
  const { parseSendArgs } = await import('../core/agent-send.ts')
  const parsed = parseSendArgs(rest)
  if ('error' in parsed) throw new Error(parsed.error)
  const r = await runSend(parsed.to, parsed.message, {
    files: parsed.files,
    ...(parsed.lane && { lane: true }),
    ...(parsed.now && { now: true }),
  })
  for (const l of r.out) console.log(l)
  if (r.code !== 0) {
    // Preserve direct CLI error format (`board: ...`) for local errors, while keeping master lines verbatim.
    const { nodeConfig } = await import('../core/nodes.ts')
    if (!nodeConfig(cfg.node) && r.err.length === 1) throw new Error(r.err[0])
    if (
      r.err.length === 1 &&
      (r.err[0]?.startsWith('the board does not run') || r.err[0]?.startsWith("the board's computer"))
    )
      throw new Error(r.err[0])
    for (const l of r.err) console.error(l)
    process.exitCode = r.code
  }
}

/** Shared implementation of `board agents [--json]` and MCP `ListAgents` (#628). */
async function runAgents({
  json = false,
  fresh = false,
  config = cfg,
}: {
  json?: boolean
  fresh?: boolean
  config?: typeof cfg
} = {}): Promise<{ code: number; out: string[]; err: string[] }> {
  let selfKey = ''
  try {
    const s = target ? await resolveSession() : await ownSession()
    selfKey = s?.key ?? ''
  } catch {}
  if (closed) {
    const A = await import('../core/agent-send.ts')
    const targets = A.targetsOf(await closedItems(closed), '')
    if (json)
      return { code: 0, out: [JSON.stringify(A.agentViewsOf(targets, { selfKey, offline: new Set() }))], err: [] }
    const lines = A.formatAgentLines(targets, { selfKey, offline: new Set(), own: '', now: Date.now() })
    return { code: 0, out: lines.length ? lines : ['no sessions on the board'], err: [] }
  }
  // On a node whose master gave no list: what was said instead, '' when it did not answer.
  let refused: string | null = null
  if (nodeConfig(config.node)) {
    const { callBoard, callBoardAsOwner } = await import('./node-call.ts')
    const argv = json ? ['--json'] : []
    const answer = selfKey
      ? await callBoard(config.port)({ cmd: 'agents', argv, session: selfKey, lane: null, files: [] })
      : await callBoardAsOwner(config.port)({ cmd: 'agents', argv })
    if (answer?.state === 'answered' && answer.code === 0) return { code: 0, out: answer.out, err: answer.err }
    refused = answer?.state === 'answered' ? answer.err.join('; ') : ''
  }
  const body = config.web === false ? null : fresh ? await fetchBoard(config.port) : await boardAnswer()
  const items = body ? body.items : await collect(fresh ? defaultDeps(config) : deps)
  const A = await import('../core/agent-send.ts')
  const own = body ? A.ownDeviceOf(body) : ''
  const targets = A.targetsOf(items, own)
  const offline = body ? A.offlineDevices(body) : new Set<string>()
  const away = refused === ''
  const err: string[] = []
  if (refused !== null) {
    // This board's own list (#1578): the other machines' sessions in it are the ones its master last gave.
    const { name, heardAt, ownNodes } = A.mainComputerOf(body)
    const why = refused || `${name || "the board's computer"} did not answer`
    const what = heardAt
      ? `the other machines' sessions are as of ${stamp(heardAt, zone)}${away ? ', messages to them have to wait' : ''}`
      : ownNodes
        ? 'this list has this computer and its own nodes only'
        : "the other machines' sessions are not in this list"
    err.push(`note: ${why}: ${what}`)
  }
  if (json) {
    const shut = closedKeys(items)
    const views = A.agentViewsOf(targets, { selfKey, offline }).map(v => (shut.has(v.key) ? { ...v, closed: true } : v))
    return { code: 0, out: [JSON.stringify(views)], err }
  }
  const lines = A.formatAgentLines(targets, {
    selfKey,
    offline,
    own,
    now: Date.now(),
    unkept: away,
    closed: closedKeys(items),
  })
  return { code: 0, out: lines.length ? lines : ['no sessions on the board'], err }
}

/** The keys of the sessions in a closed profile (#1642), as the board's items say it. */
function closedKeys(items: unknown): Set<string> {
  const list = Array.isArray(items) ? (items as Item[]) : []
  return new Set(list.filter(i => i.closed).map(i => i.key))
}

/** `board agents [--json]` (#628): every reachable session on the board, with its ref and agent kind. */
async function agentsCmd(): Promise<void> {
  const json = flagWords.includes('--json')
  const r = await runAgents({ json })
  for (const l of r.out) console.log(l)
  for (const l of r.err) console.error(l)
  process.exitCode = r.code
}

/** `board tail <name|key> [-n <N>]` (#765): card status line and last N user/assistant turns via GET /api/session/<key>. */
async function tailCmd(): Promise<void> {
  const [{ formatTail, parseTailArgs }, A, { boardCall, relayLine }] = await Promise.all([
    import('../core/tail.ts'),
    import('../core/agent-send.ts'),
    import('./node-remote-cli.ts'),
  ])
  const parsed = parseTailArgs(rest)
  if ('error' in parsed) throw new Error(parsed.error)
  const body = cfg.web === false ? null : await boardAnswer()
  if (!body) throw new Error(NO_BOARD)
  const resolveLocal = (items: unknown, own: string) =>
    A.resolveTarget(A.targetsOf(items, own), parsed.to, own) ??
    A.resolveTarget(A.targetsOf(items, own, { includePaneless: true }), parsed.to, own)
  let key = ''
  let device: string | undefined
  const node = nodeConfig(cfg.node)
  if (closed) {
    const item = await closedFind(closed, parsed.to)
    if (!item) throw new Error(`no session "${parsed.to}" on the board`)
    key = item.key
  } else if (!node) {
    const own = A.ownDeviceOf(body) || masterNodes()?.id || ''
    const hit = resolveLocal(body.items, own)
    if (!hit) throw new Error(`no session "${parsed.to}" on the board`)
    if ('error' in hit) throw new Error(hit.error)
    key = hit.target.key
    device = hit.target.device ?? undefined
  } else {
    const at = parseNodeKey(parsed.to)
    const hit = resolveLocal(body.items, node.id)
    if (hit && 'error' in hit) throw new Error(hit.error)
    const { ref } = A.parseTo(at ? at.key : parsed.to)
    if (hit && (ref.length < 8 || (hit.target.session ?? hit.target.key).toLowerCase().startsWith(ref))) {
      key = hit.target.key
      device = hit.target.device ?? undefined
    } else {
      const look = await foreignBoardLookup(node.id, (await nodeCaller())?.key)
      const m = look.match(parsed.to)
      if (m && 'error' in m) throw new Error(m.error)
      if (!m) throw new Error(`no session "${parsed.to}" on the board`)
      key = m.key
      device = parseNodeKey(m.key)?.device
    }
  }
  const r = await boardCall(cfg.port, `/api/session/${encodeURIComponent(key)}?tail=${parsed.turns}`, {
    ask: localFetch(cfg),
    ms: 15_000,
  })
  if (!r) throw new Error(NO_BOARD)
  if (r.status !== 200) {
    const relayed = relayLine(r)
    if (relayed) throw new Error(relayed)
    const err = typeof r.body.error === 'string' && r.body.error ? r.body.error : `HTTP ${r.status}`
    const dev = typeof r.body.device === 'string' && r.body.device ? r.body.device : (device ?? '')
    throw new Error(nodeErrorLine(err, dev))
  }
  // Another lane's name is not a closed session's to read (#1642).
  if (closed && isRecord(r.body.item) && r.body.item.category !== closed.lane) r.body.item.category = ''
  console.log(formatTail(r.body, { turns: parsed.turns, ...(device && { device }) }))
}

/** A note for the agent when no board with the scheduler runs to send it. */
async function schedulerNote(): Promise<string> {
  if (await schedulerRuns()) return ''
  return ' · note: no board with the scheduler is running now; this goes out once one runs (late, with a note)'
}

// Times for agents: unambiguous, in local time.
const pad = (n: number): string => String(n).padStart(2, '0')

/** How far a restart got, for its line; a sleep (no steps) how it waits. */
function restartState(e: ScheduleEntry): string {
  if (e.failed) return `did not happen (${String(e.failed)}), tells the session once it is free`
  if (e.step === 'note') return 'restarted, the note goes in once the session is free'
  if (e.step) return 'under way'
  const HELD: Record<string, string> = {
    tasks: 'background tasks run',
    draft: 'unsent text in its input box',
    dialog: 'a dialog is open',
    gone: 'the session is not on the board',
  }
  const why = typeof e.why === 'string' ? e.why : ''
  const held = Object.hasOwn(HELD, why) ? HELD[why] : undefined
  const refused = e.attempts && why && why !== 'busy' ? ` (${wakeName()} refused, tries again: ${why})` : ''
  return `once the session is free${held ? ` (waits: ${held})` : refused}`
}

/** The wake the board talks to, as its lines name it: the board's own (#119), else the separate herdr-wake plugin, as before. */
const wakeName = (): string => (currentWakeMode(cfg).kind === 'new' ? 'wake' : 'herdr-wake')

function entryLine(stored: ScheduleEntry, now: number, withSession: boolean, parked = false): string {
  // A closed session (#1642) reads its own entries without the names of others.
  const e = closed ? veiledEntry(stored, { key: closed.self, profile: closed.profile }) : stored
  const parts =
    e.kind === 'restart' || e.kind === 'sleep'
      ? [e.id, `${e.kind}, asked ${stamp(e.created ?? e.next, zone)}`, restartState(e)]
      : scheduleParts(e, now, zone)
  if (withSession) parts.push(e.name || e.key)
  if (parked) parts.push('parked in the archive')
  if (e.kind !== 'restart' && e.kind !== 'sleep' && waitsPart(e)) parts.push(waitsPart(e, zone))
  if (e.text) parts.push(clip(e.text, 80))
  return parts.join(' · ')
}

/**
 * The lines of entries that wait with archived sessions: due as Return would put them back
 * (services/archive.ts dueAgain), then what else can be done with them.
 */
function parkedLines(held: ScheduleEntry[], now: number, withSession: boolean): string[] {
  if (!held.length) return []
  return [
    ...held.map(e => entryLine({ ...e, next: dueAgain(e, now, zone) ?? e.next }, now, withSession, true)),
    'parked entries come back with their session; board schedule --move <id> moves one to this session (--session <id|name|pane>: to that one), board unschedule <id> removes it',
  ]
}

function line(key: string, cwd: string): string {
  const card = readCard(key) ?? {}
  // Sub-lanes (#1251): the card's own with its lane, else the folder's with the folder's lane.
  const subsOn = subLanesOn(gate)
  const guess = subsOn ? laneFor(gate, cwd) : { lane: categoryFor(cfg, cwd) }
  const cat = card.category || guess.lane
  const sub = !subsOn ? undefined : card.category ? subId(card.subLane) : guess.sub
  const parts = [cat ? `${laneLabel(cat, sub)}${card.category ? '' : ' (guessed)'}` : 'category: not set']
  // Another session's lane that is not the closed caller's own is not said to it (#1642).
  if (hiddenLane(key, cat)) parts.length = 0
  if (card.doing) parts.push(`doing: ${card.doing}`)
  if (card.wait) parts.push(`waiting: ${card.wait}`)
  if (card.ask) parts.push(`asks the user: ${card.ask}`)
  if (card.result) parts.push(`done: ${card.result}`)
  if (card.favorite) parts.push('favorite')
  return parts.join(' · ')
}

/** A lane a closed caller (#1642) is not told: that of a session not its own, in another lane. */
const hiddenLane = (key: string, cat: string | null | undefined): boolean =>
  !!closed && key !== closed.self && !!cat && cat !== closed.lane

/**
 * `board todo add [--mine] [--ref <r>] [--why <w>] "<text>" | done <key> [--why <w>] | list` (#202,
 * #319): the agent's side of the tasks, on this session's card, under its lock (adapters/cards.ts
 * changeTodos). A task is named by its key, its number or its id. Done on the user's own task
 * proposes it done for the user to confirm, or closes it where config.json's `autoClose` says so.
 * Refused while tasks are off, or on for the user's pins only.
 */
function todo(key: string): void {
  const usage =
    'usage: board todo add [--mine] [--ref <ticket|file|link>] [--why "<what it waits on>"] "<text>" | board todo done <key> [--why "<what settled it>"] | board todo list'
  const conf = todosConfig(gate.todos)
  if (!conf) throw new Error(t('todo.err.off'))
  if (!conf.agents) throw new Error(t('todo.err.agentsOff'))
  const [sub = 'list', ...args] = rest
  // --ref and --why with their values, --mine; the rest is the text (add) or the task (done), and
  // all of it after a `--`.
  const flags: Record<string, string> = {}
  const words: string[] = []
  let mine = false
  for (let i = 0; i < args.length; i++) {
    const a = args[i] ?? ''
    if (a === '--') {
      words.push(...args.slice(i + 1))
      break
    }
    if ((a === '--ref' || a === '--why') && i + 1 < args.length) flags[a.slice(2)] = args[++i] ?? ''
    else if (a === '--mine') mine = true
    else words.push(a)
  }
  const card = () => readCard(key)
  const listed = (): Todo[] => {
    const c = card()
    return numberTodos(todosOf(c?.todos), Number(c?.todoSeq) || 0).list
  }
  const keyOf = (x: Todo): string => todoKey(card() ?? {}, x)
  if (sub === 'list') {
    const open = sortTodos(listed()).filter(x => !x.done)
    if (!open.length) {
      console.log('no open tasks for this session')
      return
    }
    for (const x of open) {
      const whose = x.owner === 'agent' ? 'yours' : x.proposed ? "the user's, proposed done" : "the user's"
      console.log([keyOf(x), whose, x.text, ...(x.ref ? [`ref ${x.ref}`] : [])].join(' · '))
    }
    return
  }
  if (sub === 'add') {
    const text = words.join(' ').trim()
    if (!text) throw new Error(usage)
    const r = changeTodos(key, {
      op: 'add',
      text,
      owner: mine ? 'agent' : 'user',
      by: 'agent',
      ...(flags.ref !== undefined && { ref: flags.ref }),
      ...(flags.why !== undefined && { why: flags.why }),
    })
    if (!r.ok) throw new Error(t(r.error))
    console.log(`ok · task ${r.todo ? keyOf(r.todo) : ''} · ${mine ? 'yours' : "the user's"}`)
    return
  }
  if (sub === 'done' && words[0]) {
    const found = findTodo(listed(), words[0])
    if (!found) throw new Error(t('todo.err.gone'))
    const r = changeTodos(key, {
      op: 'done',
      id: found.id,
      by: 'agent',
      ...(flags.why !== undefined && { why: flags.why }),
      ...(conf.autoClose && { auto: true }),
    })
    if (!r.ok) throw new Error(t(r.error))
    const x = r.todo ?? found
    console.log(
      x.done ? `ok · task ${keyOf(x)} done` : `ok · task ${keyOf(x)} proposed done: the user confirms it on the board`,
    )
    return
  }
  throw new Error(usage)
}

/**
 * `board presence [here|away|call]` and `board away [on|off]`: the user's presence (#172), read or
 * switched in its file, so with the board closed too; the board shows a switch at its next look.
 * While config.json has no `presence` it is off, and a switch is refused: no file appears.
 */
async function presence(): Promise<void> {
  if (nodeConfig(cfg.node)) {
    const caller = await nodeCaller()
    const { forwardNodeCall } = await import('./node-call.ts')
    process.exitCode = await forwardNodeCall({
      cmd: cmd === 'away' ? 'away' : 'presence',
      argv: [...words],
      session: caller?.key ?? null,
      port: cfg.port,
    })
    return
  }
  const word = (words[0] ?? '').toLowerCase()
  const state: PresenceState | null =
    cmd === 'away'
      ? word === '' || word === 'on'
        ? 'away'
        : word === 'off'
          ? 'here'
          : null
      : word === ''
        ? null
        : isPresenceState(word)
          ? word
          : null
  if (word && !state)
    throw new Error(cmd === 'away' ? 'usage: board away [on|off]' : 'usage: board presence [here|away|call]')
  if (!presenceConfig(cfg.presence)) {
    if (!state) {
      console.log('presence is off (no "presence" in config.json; Settings → Presence turns it on)')
      return
    }
    throw new Error(t('err.presenceOff'))
  }
  if (!state) {
    console.log(presenceLine(currentPresence()))
    return
  }
  const { presence: p, changed } = setPresence(state, 'user', process.env.HERDR_PANE_ID ? 'agent' : 'cli')
  console.log(`ok · ${changed ? '' : 'already '}${p.state}`)
}

const TEAM_USAGE =
  'usage: board team join <invite> --hub <ws://host:7443> --name <name> | board team roster | board team draft <name|peer-id> "<text>" | board team post <name|peer-id|team|@name.agent> [--new "<title>"] [--link <url>] [--file <path>] "<text>" | board team reply <thread> [--to <message>] [--file <path>] "<text>" | board team react <thread> <message> <emoji> [--remove] | board team thread <thread> [--last <n>] [--since <message>] [--json] [--read] | board team drafts | board team inbox [--unread] [--json] | board team watch [--json] [--every <seconds>] | board team wait [--timeout <seconds>] [--json] | board team assign <thread> <session> | board team release <thread> | board team hide <thread> | board team unhide <thread> | board team listen [off] | board team loop <name|peer-id|team> [<1-100>|default] | board team agents [<name|peer-id>] | board team mark-master [off] | board team channel delete <ref> | board team channel leave <ref>'
/** The `board team` ops of agents talking through the hub (#216), in entrypoints/team-agents-cli.ts. */
const TEAM_AGENT_OPS = [
  'post',
  'reply',
  'react',
  'thread',
  'drafts',
  'assign',
  'release',
  'hide',
  'unhide',
  'listen',
  'loop',
  'agents',
  'mark-master',
]
/** What came in, read only (#355), in entrypoints/team-inbox-cli.ts. */
const TEAM_INBOX_OPS = ['inbox', 'watch', 'wait']

/**
 * When the board's port answered, but not as this install's board would (#356): the process that
 * holds it, in a line (pid, folder, when it started, what /api/hello says). Null when it is this
 * install's board after all, or the system does not say.
 */
async function strangerOnPort(port: number): Promise<string | null> {
  const { whoHoldsPort } = await import('../adapters/port-owner.ts')
  const { describeOwner } = await import('../core/board-port.ts')
  const { ROOT } = await import('../adapters/paths.ts')
  const { owner, says, why } = await whoHoldsPort(port, ROOT, localFetch(cfg))
  if (!owner || !why) return null
  const who = describeOwner(owner, says, why, Date.now())
  return `port ${port} is held by a process that is not this install's board (${ROOT}): ${who}. Stop it (often an old board server from another checkout) and open the board again`
}

/**
 * `board team join <invite> --hub <url> --name <name>` and `board team roster` (#231). Join makes
 * this board's key (kept only once the hub has said welcome), joins with the invite and writes
 * `team` into config.json; the running board connects within seconds. --name is read off the
 * global parse above (forkName): fork's flag, the same word. Roster asks the running board; with
 * `team` off it says so and touches nothing.
 */
async function team(): Promise<void> {
  if (nodeConfig(cfg.node)) {
    if (rest[0] === 'channel') throw new Error("board team channel is owner-only: run it on the board's computer")
    const forwarded = forkName !== undefined ? [rest[0] ?? '', '--name', forkName, ...rest.slice(1)] : [...rest]
    const op = forwarded[0] ?? ''
    const more = forwarded.slice(1)
    const { teamFileArg } = await import('./team-agents-cli.ts')
    const filePos = teamFileArg(op, more)
    const files = filePos >= 0 ? [resolve(more[filePos] as string)] : []
    const cut = more.indexOf('--')
    const flags = cut < 0 ? more : more.slice(0, cut)
    const kept = isKeptCall('team', forwarded)
    const caller = await nodeCaller()
    const { forwardNodeCall } = await import('./node-call.ts')
    process.exitCode = await forwardNodeCall({
      cmd: 'team',
      argv: forwarded,
      session: caller?.key ?? null,
      lane: caller?.lane ?? null,
      files,
      ...(kept && { id: randomUUID() }),
      ...(target && { claimed: true }),
      port: cfg.port,
      json: flags.includes('--json'),
    })
    return
  }
  const [op, ...more] = rest
  // Loaded here: no other command of the board command pays for the peer network.
  const T = await import('../core/team.ts')
  const store = await import('../adapters/team-store.ts')
  if (op === 'join') {
    // --hub is read before a lone -- only; a word after it is a plain word (#476).
    const { flags, after } = (await import('./team-agents-cli.ts')).cutAtDashes(more)
    const hi = flags.indexOf('--hub')
    const given = hi >= 0 ? flags[hi + 1] : undefined
    const words = [...flags.filter((_, i) => hi < 0 || (i !== hi && i !== hi + 1)), ...after]
    const invite = words[0]
    const have = isRecord(cfg.team) ? cfg.team : {}
    const hub = T.normalizeHub(given ?? have.hub) ?? ''
    const name = forkName ?? (typeof have.name === 'string' ? have.name : '')
    if (!invite || words.length !== 1 || !hub || !T.validName(name)) throw new Error(TEAM_USAGE)
    const saved = store.readKey()
    const key = saved ?? (await T.generateKey())
    const { joinHub, TRIES, TRY_MS } = await import('../services/team-join.ts')
    const { probeHub } = await import('../adapters/hub-reach.ts')
    const { pause } = await import('../adapters/pacing.ts')
    // From the moment a join goes out the hub may take the invite for this key, so a new key is
    // saved first: an interrupt between tries, or no answer at all, must not lose it. It is taken
    // back once the hub has settled that the join did not land.
    let wrote = false
    const r = await joinHub(
      { hub, invite, name, key, keyWasSaved: saved !== null },
      {
        tryMs: Number(process.env.BOARD_TEAM_JOIN_MS) || TRY_MS,
        tries: TRIES,
        probe: probeHub,
        say: line => console.error(`board: ${line}`),
        pause,
        beforeJoin: async () => {
          if (saved || wrote) return
          await store.keepJoinedKey(key)
          wrote = true
        },
      },
    )
    if (!r.ok) {
      if (!r.unanswered) {
        if (wrote) store.forgetKey(key.pub)
        throw new Error(r.error)
      }
      throw new Error(
        `${r.error}. The join went out and may have reached the hub: this board keeps its key, so the same command again finds out`,
      )
    }
    await store.keepJoinedKey(key)
    const w = (await import('../adapters/config-file.ts')).joinTeam({ hub, name })
    if (!w.ok) throw new Error(w.error)
    const late = r.via === 'auth' ? ' (the hub knew this key already)' : ''
    return console.log(
      `ok · joined ${hub} as ${name}${late} · your key ${T.fingerprint(key.pub)} · the running board connects in a few seconds`,
    )
  }
  const agentOp = TEAM_AGENT_OPS.includes(op ?? '')
  const inboxOp = TEAM_INBOX_OPS.includes(op ?? '')
  if (op === 'draft' || op === 'channel' ? more.length !== 2 : !agentOp && !inboxOp && (op !== 'roster' || more.length))
    throw new Error(TEAM_USAGE)
  if (op === 'channel' && target) throw new Error('board team channel is owner-only and does not take --session')
  if (!T.teamConfig(cfg.team)) {
    return console.log(
      'team is off (no "team" in config.json; `board team join <invite> --hub <url> --name <name>` turns it on)',
    )
  }
  const webPort = Number(cfg.port) || 12422
  let res: Response
  try {
    res = await localFetch(cfg)(`http://127.0.0.1:${webPort}/api/team`, { signal: AbortSignal.timeout(3000) })
  } catch {
    throw new Error('the board does not run: open it first (herdr plugin action invoke agent-board.open)')
  }
  const view: unknown = await res.json().catch(() => undefined)
  if (!isRecord(view) || !Array.isArray(view.roster))
    throw new Error(
      (await strangerOnPort(webPort)) ??
        (view === undefined
          ? 'the board does not run: open it first (herdr plugin action invoke agent-board.open)'
          : 'the board does not run the team: restart it'),
    )
  const serviceKey = process.env.CLAUDE_CODE_SESSION_ID
  const serviceReads = isOwnerServiceKey(serviceKey)
    ? await (async () => {
        const [{ sharesAnyLane }, { switchesKey }] = await Promise.all([
          import('../core/team-agents.ts'),
          import('../services/team-router.ts'),
        ])
        return (scope: string, thread: string | null = null) => {
          if (!ownerServices().some(service => service.key === serviceKey)) return false
          const switches = store.readAgents()
          const peer = switches.peers[switchesKey(scope, thread)]
          return (
            !switches.off &&
            (!isRecord(cfg.team) || cfg.team.agents !== false) &&
            peer?.on === true &&
            sharesAnyLane(peer, cfg.categories)
          )
        }
      })()
    : undefined
  if (inboxOp) {
    const I = await import('./team-inbox-cli.ts')
    const ctx = { webPort, roster: view.roster, ask: localFetch(cfg), ...(serviceReads && { canRead: serviceReads }) }
    if (op === 'inbox') return console.log(await I.teamInbox(more, ctx))
    if (op === 'wait') {
      // A session with no pane to type a notice into (#819): it asks for its threads instead.
      const w = I.waitFlags(more)
      if (!w) throw new Error(TEAM_USAGE)
      return console.log(await I.teamWait(ctx, { ...w, self: async () => ({ key: (await resolveSession()).key }) }))
    }
    const flags = I.watchFlags(more)
    if (!flags) throw new Error(TEAM_USAGE)
    return await I.teamWatch(ctx, { ...flags, out: l => console.log(l) })
  }
  if (agentOp) {
    const A = await import('./team-agents-cli.ts')
    const line = await A.teamAgents(op ?? '', more, {
      webPort,
      roster: view.roster,
      ask: localFetch(cfg),
      ...(serviceReads && { canRead: serviceReads, hideFilePaths: true }),
      self: async () => {
        const s = await resolveSession()
        return { key: s.key, ...(s.name && { name: s.name }), ...(target && { claimed: true }) }
      },
      find: async word => {
        if (!nodeConfig(cfg.node) && masterNodes()) {
          const hit = await resolveMasterSession(word)
          if (hit.kind === 'remote' || hit.kind === 'local') return { key: hit.key, name: hit.name }
        }
        if (UUID.test(word)) return { key: word }
        const t = word.toLowerCase()
        const item = (await collect(deps)).find(i =>
          [i.name, i.autoName, i.pane, i.session, i.key].some(v => v && v.toLowerCase() === t),
        )
        if (!item) throw new Error(`no session "${T.printable(word)}" on the board`)
        return { key: item.key, ...(item.name && { name: item.name }) }
      },
    })
    return console.log(line)
  }
  if (op === 'draft') {
    const A = await import('./team-agents-cli.ts')
    console.log(A.teamHeaderLine(view))
    return console.log(await A.teamDraftTo(webPort, view.roster, more[0] ?? '', more[1] ?? '', localFetch(cfg)))
  }
  if (op === 'channel') {
    const A = await import('./team-agents-cli.ts')
    return console.log(await A.teamChannel(more, { webPort, roster: view.roster, ask: localFetch(cfg) }))
  }
  const A = await import('./team-agents-cli.ts')
  const visible = serviceReads
    ? { ...view, roster: view.roster.filter(p => isRecord(p) && serviceReads(String(p.peer))) }
    : view
  for (const l of A.teamRosterLines(visible)) console.log(l)
}

async function laneMasterCmd(args: string[]) {
  const self = await ownSession()
  if (!self || target || closed || isOwnerServiceKey(self.key))
    return { code: 1, out: [], err: ['Run lane-master from your own open session'] }
  if (nodeConfig(cfg.node)) {
    const { callBoard } = await import('./node-call.ts')
    const answer = await callBoard(cfg.port)({
      cmd: 'lane-master',
      argv: args,
      session: self.key,
      lane: null,
      files: [],
    })
    return answer?.state === 'answered'
      ? answer
      : { code: 1, out: [], err: ['No confirmation from the main board. Check the assignment before retrying.'] }
  }
  const body = await fetchBoard(cfg.port)
  if (!Array.isArray(body?.items)) return { code: 1, out: [], err: ['The board is unavailable'] }
  const { runLaneMaster } = await import('../services/lane-master.ts')
  return runLaneMaster(args, self.key, body.items)
}

async function main(): Promise<void> {
  if (cmd === 'help' || cmd === '--help' || cmd === '-h') return console.log(usageText())
  // A command's help, and nothing else: before any session is looked for (#305). thread, time and
  // cal print their own, fuller one.
  if (helpAsked && !OWN_HELP.has(cmd)) {
    // team and workdesk keep the fuller usage they print for a wrong word.
    if (cmd === 'team') return console.log(TEAM_USAGE)
    if (cmd === 'workdesk')
      return console.log(`usage: ${(await import('../services/workdesk-workers.ts')).WORKERS_USAGE}`)
    return console.log(usageOf(cmd))
  }

  closed = await closedView({
    cfg,
    cwd: process.cwd(),
    paneOf,
    ...(cmd === 'resume' && { resume: process.argv.slice(2) }),
    // A verified wake that outlasted a partial write needs the recovered launch settings.
    ...(startup?.kind === 'invalid' && { onWake: state => Object.assign(cfg, loadConfig(state)) }),
  })
  if (closed) {
    // Who calls is the board's to tell: another's id or pane in the env opens nothing.
    if (cmd === 'resume' && closed.stranger) throw new Error(`${RESUME_REFUSED}. Use Wake on its card.`)
    if (closed.stranger || closed.foreignPane)
      throw new Error(`board ${cmd}: not available to sessions of this profile`)
    adoptSelf(closed)
    if (await closedCommand(closed)) return
  }

  if (cmd === 'cats') {
    if (await tryNodeRead('cats', "note: the board's computer is not reachable; showing this node's categories only"))
      return
    return console.log(`${laneList(cfg, subLanesOn(gate))}. A new id makes a new lane. Config: ${configFile()}`)
  }

  if (cmd === 'list') {
    if (await tryNodeRead('list', "note: the board's computer is not reachable; showing this node's sessions only"))
      return
    const items = await collect(deps)
    const soonest = new Map<string, number>()
    for (const e of listEntries()) if (!soonest.has(e.key)) soonest.set(e.key, e.next)
    for (const l of formatListLines(items, cfg, { soonest, now: Date.now(), includeNote: true })) console.log(l)
    return
  }

  // On the board's own server (server-install.sh) its code from the ref it came from
  // (services/server-update.ts); everywhere else the board's update of itself from git (#617), a
  // node's from its master.
  if (cmd === 'update') {
    if (!onServer(cfg)) {
      const force = words.includes('--force')
      return isNodeOnly(cfg) ? updateFromMaster(force) : selfUpdateNow(force)
    }
    const { update } = await import('../services/server-update.ts')
    process.exitCode = await update(rest)
    return
  }

  if (cmd === 'housekeeping') {
    const usageErr =
      'usage: board housekeeping --dry-run [--json] | board housekeeping status [--json] | board housekeeping start-profile <name> [--json]'
    const asJson = rest.includes('--json')
    const args = rest.filter(a => a !== '--json')
    const { formatDryRun, formatStatus } = await import('../core/housekeeping.ts')
    const port = Number(cfg.port) || 12422
    const url = `http://127.0.0.1:${port}/api/housekeeping`

    if (args[0] === 'start-profile') {
      const name = args[1]?.trim()
      if (!name || args.length !== 2) throw new Error(usageErr)
      const live = await localFetch(cfg)(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-board': '1' },
        body: JSON.stringify({ op: 'start-profile', profile: name }),
        signal: AbortSignal.timeout(35_000),
      }).catch(() => null)
      let ok: boolean
      let detail = ''
      let outcome: unknown
      if (live) {
        const body = (await live.json()) as { ok?: boolean; error?: string; outcome?: unknown }
        ok = live.ok && body.ok === true
        detail = body.error ?? ''
        outcome = body.outcome
      } else {
        const { startBrowserProfile } = await import('../adapters/housekeeping-browser.ts')
        const res = await startBrowserProfile({ name })
        ok = res.started || res.reason === 'already-running'
        detail = res.started ? '' : res.detail || res.reason
        outcome = res
      }
      if (asJson) console.log(JSON.stringify({ ok, profile: name, outcome }, null, 2))
      else if (ok) console.log(`ok · ${name}`)
      if (!ok) throw new Error(detail || `could not start browser profile ${name}`)
      return
    }

    const allowed = new Set(['--dry-run', 'dry-run', 'status'])
    if (args.some(a => !allowed.has(a))) throw new Error(usageErr)
    const wantStatus = args.includes('status')
    const wantDryRun = args.includes('--dry-run') || args.includes('dry-run')
    if (wantStatus && wantDryRun) throw new Error(usageErr)
    if (wantStatus) {
      const res = await localFetch(cfg)(url, { signal: AbortSignal.timeout(5000) }).catch(() => null)
      if (!res?.ok) throw new Error('the board is not running on this computer')
      const view = (await res.json()) as import('../services/housekeeping.ts').HousekeepingView
      if (asJson) {
        console.log(JSON.stringify(view, null, 2))
      } else {
        for (const line of formatStatus(view, process.platform)) console.log(line)
      }
      return
    }
    // Try live board first, fall back to a read-only local dry run (with timers disabled) if offline.
    const live = await localFetch(cfg)(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-board': '1' },
      body: JSON.stringify({ op: 'dry-run' }),
      signal: AbortSignal.timeout(15_000),
    }).catch(() => null)
    let report: import('../core/housekeeping.ts').HousekeepingDryRun
    if (live?.ok) {
      const body = (await live.json()) as { report: import('../core/housekeeping.ts').HousekeepingDryRun }
      report = body.report
    } else {
      const { createHousekeeping } = await import('../services/housekeeping.ts')
      let collectOk = true
      const items = await collect(deps).catch(() => {
        collectOk = false
        return []
      })
      const hk = createHousekeeping({
        deps,
        items: () => items,
        stale: () => !collectOk,
        log: () => {},
        timers: false,
      })
      try {
        report = await hk.dryRun()
      } finally {
        hk.close()
      }
    }
    if (asJson) console.log(JSON.stringify(report, null, 2))
    else for (const line of formatDryRun(report)) console.log(line)
    return
  }

  if (cmd === 'doctor') {
    const { gatherFacts } = await import('../adapters/setup-facts.ts')
    const { agentSkillChecks, checkSetup, report } = await import('../core/setup.ts')
    const facts = await gatherFacts(cfg)
    const checks = checkSetup(facts, t)
    // Which board skills each installed agent has (#711): asked here only, like the panes.
    const { agentSkills } = await import('../adapters/skill-facts.ts')
    const { dedicatedCodexHome } = await import('../adapters/codex-home.ts')
    const { threadsOnHere } = await import('../adapters/master-flags-store.ts')
    checks.push(
      ...agentSkillChecks(
        agentSkills({ profiles: facts.profiles ?? [], threads: threadsOnHere(cfg), codexHome: dedicatedCodexHome() }),
        t,
      ),
    )
    // What herdr's panes hold (#243): asked here only, not in the web board's setup note.
    const { paneFacts } = await import('../adapters/pane-facts.ts')
    const { paneChecks, wakeKeepsSleepers } = await import('../core/pane-report.ts')
    const panes = await paneFacts(wakeKeepsSleepers(facts.wakeNew?.state))
    if (panes) checks.push(...paneChecks(panes, t))
    const webPort = Number(cfg.port) || 12422
    // The remote mode's own checks, only while it is on: off, Tailscale is never asked.
    if (remoteConfig(cfg.remote).on) {
      const { phoneChecks } = await import('../core/pwa.ts')
      const { phoneFacts } = await import('../services/pwa.ts')
      checks.push(...phoneChecks(await phoneFacts(cfg, webPort), t))
    }
    // The tunnel's, likewise: off, neither ssh-keygen nor the running board is asked.
    if (tunnelConfig(cfg.tunnel).on) {
      const { tunnelFacts } = await import('../services/tunnel-facts.ts')
      checks.push(...tunnelChecks(await tunnelFacts(cfg, webPort), t))
    }
    // The board on its own server's: its settings, the listener on its socket, the login. On a PC
    // nothing of it is asked.
    const server = serverModeOf(cfg.serverMode)
    if (server) {
      const { onServerFacts } = await import('../services/first-login.ts')
      checks.push(...serverModeChecks(await onServerFacts(server), t))
      // the agents' own browsers: Xvnc, ffmpeg, the browser, the fonts, chrome-devtools-mcp, each profile's MCP server
      const { desktopDoctorFacts } = await import('../adapters/desktop-files.ts')
      const { desktopChecks } = await import('../core/desktop.ts')
      const { shownProfiles } = await import('../core/profiles.ts')
      checks.push(...desktopChecks(desktopDoctorFacts(shownProfiles(deps.profiles().list)), t))
    }
    // The board's database and its backup (#233), once there is either: else nothing is asked.
    const { backupChecks } = await import('../services/backup.ts')
    checks.push(...backupChecks(cfg, t))
    // Time tracking's config (#233), while time is on.
    const { timeChecks } = await import('../services/time.ts')
    checks.push(...timeChecks(cfg, t))
    // The secret sinks' config (#273), once config.json has `secrets`.
    const { secretsChecks } = await import('../services/secrets.ts')
    checks.push(...secretsChecks(cfg, t))
    // The MokuTab functions sync (#864): a master's state file, once it synced; nothing is asked elsewhere.
    {
      const { fnSyncCheck } = await import('../core/fn-sync.ts')
      const { stateDir } = await import('../adapters/paths.ts')
      const { readJson, isRecord } = await import('../adapters/json-store.ts')
      const c = fnSyncCheck(readJson(join(stateDir(), 'fn-sync', 'state.json'), isRecord), t)
      if (c) checks.push(c)
    }
    // The update of itself from git (#617): its state file, once it is on or did something.
    const { selfUpdateCheck } = await import('../core/self-update.ts')
    const { readSelfUpdate } = await import('../adapters/self-update.ts')
    const updates = selfUpdateCheck(cfg.autoUpdate, readSelfUpdate(), Date.now(), t)
    if (updates) checks.push(updates)
    // Who holds the board's port (#356): the system is asked only when something listens there.
    const port = await import('../adapters/port-owner.ts')
    if (await port.listening(webPort)) {
      const { portCheck } = await import('../core/board-port.ts')
      const { ROOT } = await import('../adapters/paths.ts')
      const { owner, says, why } = await port.whoHoldsPort(webPort, ROOT, localFetch(cfg))
      const c = portCheck(webPort, owner, says, why, ROOT, Date.now(), t)
      if (c) checks.push(c)
    }
    return console.log(report(checks, t))
  }

  // Neither needs to know which session asks.
  if (cmd === 'schedule' && flagWords.includes('--all')) {
    const list = listEntries()
    const parked = listArchive().flatMap(r => r.held)
    const watches = listWatches()
    if (!list.length && !parked.length && !watches.length) return console.log('nothing scheduled')
    for (const e of list) console.log(entryLine(e, Date.now(), true))
    for (const l of await watchLines(watches, true)) console.log(l)
    for (const l of parkedLines(parked, Date.now(), true)) console.log(l)
    return
  }
  if (cmd === 'unschedule' && words[0] && words[0].toLowerCase() !== 'all') {
    const rawId = words[0]
    const node = nodeConfig(cfg.node)
    const selfId = node ? node.id : (masterNodes()?.id ?? '')
    const at = parseNodeKey(rawId)
    if (!at || at.device === selfId) {
      const id = (at ? at.key : rawId).toLowerCase()
      // Not in the schedule: one parked with an archived session goes from its record.
      const removed = removeEntry(id)
      const held = removed ? null : heldEntry(id)
      const e = removed ?? (held && dropHeld(held.record.key, id)[0])
      // A watch (#486), whether watches are on or not: removing one runs nothing.
      const watch = e ? null : removeWatch(id)
      if (watch)
        return console.log(
          `ok · removed watch ${watch.id}${watch.name ? ` (${watch.name})` : ''}: ${clip(watch.probe.cmd)}`,
        )
      if (e)
        return console.log(
          `ok · removed ${e.id} (${e.cron ? `every "${e.cron}"` : stamp(e.next)}${e.name ? `, ${e.name}` : ''}${held ? ', parked in the archive' : ''}): ${clip(closed ? veiledEntry(e, { key: closed.self, ...(closed.profile && { profile: closed.profile }) }).text : e.text)}`,
        )
    }
    if (at && at.device !== selfId) {
      await cancelRemoteSchedule(rawId, at.device, rawId)
      return
    }
    if (!node && masterNodes()) {
      const body = cfg.web === false ? null : await boardAnswer()
      const schedules = body && Array.isArray(body.schedules) ? body.schedules : []
      const want = rawId.toLowerCase()
      const remoteMatches = schedules.filter((e): e is Record<string, unknown> => {
        if (!isRecord(e) || typeof e.id !== 'string') return false
        const parsed = parseNodeKey(e.id)
        return !!parsed && parsed.key.toLowerCase() === want
      })
      if (remoteMatches.length > 1) {
        const list = remoteMatches.map(e => String(e.id)).join(', ')
        throw new Error(`"${rawId}" fits ${remoteMatches.length} schedule entries (${list}); give its full id`)
      }
      const hit = remoteMatches[0]
      if (hit && typeof hit.id === 'string') {
        const dev = parseNodeKey(hit.id)?.device ?? ''
        await cancelRemoteSchedule(hit.id, dev, hit.id)
        return
      }
    }
    if (node) {
      const caller = await nodeCaller()
      const { forwardNodeCall } = await import('./node-call.ts')
      process.exitCode = await forwardNodeCall({
        cmd: 'unschedule',
        argv: [rawId],
        session: caller?.key ?? null,
        port: cfg.port,
      })
      return
    }
    throw new Error(`no entry "${rawId}"; see board schedule`)
  }
  if (cmd === 'call-start') return callStart()
  if (cmd === 'call-end') return callEnd()
  if (cmd === 'call-report') return callReport()
  if (cmd === 'remote') return remote()
  if (cmd === 'tunnel') return tunnel()
  if (cmd === 'login') return login()
  if (cmd === 'node') return nodeCmd()
  if (cmd === 'nodes') return nodesCmd()
  if (cmd === 'master') return masterCmd()
  if (cmd === 'backup') return backupCmd()
  if (cmd === 'time') return timeCommand()
  if (cmd === 'spend') return spendCommand()
  if (cmd === 'cal') return calCommand()
  if (cmd === 'thread') return threadCommand()
  if (cmd === 'lane-master') {
    const result = await laneMasterCmd(words)
    for (const line of result.out) console.log(line)
    for (const line of result.err) console.error(line)
    process.exitCode = result.code
    return
  }
  if (cmd === 'send') return sendCmd()
  if (cmd === 'agents') return agentsCmd()
  if (cmd === 'tail') return tailCmd()
  if (cmd === 'workdesk') {
    if (target !== undefined) throw new Error('Workdesk workers uses the calling master session')
    const { workdeskWorkerCommand } = await import('../services/workdesk-workers.ts')
    return workdeskWorkerCommand(words, cfg)
  }
  if (cmd === 'mcp') return mcpCommand()
  if (cmd === 'db') return dbCmd()
  if (cmd === 'archive') return archive()
  if (cmd === 'sleep') return sleep()
  if (!intoClosed) warnIntoClosed()
  if (cmd === 'move') return move()
  if (cmd === 'fork') return fork()
  if (cmd === 'handoff') return handoff()
  if (cmd === 'switch') {
    const { switchCli, masterRemote } = await import('./switch-cli.ts')
    return switchCli({
      cfg,
      deps,
      words,
      target,
      collect: () => collect(deps),
      remote: (word, giveUp) =>
        masterRemote(word, giveUp, {
          onNode: !!nodeConfig(cfg.node),
          ownId: masterNodes()?.id ?? null,
          resolve: async w => {
            const hit = await resolveMasterSession(w)
            return hit.kind === 'remote' ? hit.key : null
          },
        }),
    })
  }
  if (cmd === 'resume')
    return flagWords.includes('--pi')
      ? resumePi()
      : flagWords.includes('--agy')
        ? resumeAgy()
        : flagWords.includes('--codex')
          ? resumeCodex()
          : resume()
  if (cmd === 'tg-key') return tgKey()
  if (cmd === 'presence' || cmd === 'away') return presence()
  if (cmd === 'browser-mcp') return browserMcp()
  if (cmd === 'browser') return browser()
  if (cmd === 'secret') return secret()
  if (cmd === 'launch') return launch()
  if (cmd === 'journal') return journalCommand()
  if (cmd === 'ns-sessions') {
    process.exitCode = await (await import('./ns-sessions-cli.ts')).nsSessionsCommand(words, cfg.port, {
      fetch: localFetch(cfg),
    })
    return
  }
  if (cmd === 'team') return team()
  if (cmd === 'decisions') {
    if (nodeConfig(cfg.node)) return decisionsOnNode(words)
    if (!decisionsConfig(cfg.decisions)) throw new Error('decisions are off on this board (config.json "decisions")')
    return (await import('./decisions-cli.ts')).decisionsCommand(words, Date.now())
  }

  // On a node, `remind`/`every` aimed at a non-local session goes to the master over the uplink;
  // reminders for this session or another session on the same node stay local.
  if ((cmd === 'remind' || cmd === 'every') && target !== undefined && nodeConfig(cfg.node) && !closed) {
    const own = await ownSession()
    const tl = target.toLowerCase()
    const localItems = await collect(deps).catch((): Item[] => [])
    const hit = localItems.find(i =>
      [i.name, i.autoName, i.pane, i.session, i.key].some(v => v && v.toLowerCase() === tl),
    )
    const ownPane = process.env.HERDR_PANE_ID
    const isLocal =
      Boolean(hit) || (own ? tl === own.key.toLowerCase() || (ownPane ? tl === ownPane.toLowerCase() : false) : false)
    if (!isLocal) {
      const argvOut = [
        '--session',
        target,
        ...(idle ? ['--idle'] : []),
        ...flagWords,
        ...(dashes < 0 ? [] : argv.slice(dashes)),
      ]
      const { forwardNodeCall } = await import('./node-call.ts')
      process.exitCode = await forwardNodeCall({
        cmd,
        argv: argvOut,
        session: own?.key ?? null,
        port: cfg.port,
      })
      return
    }
  }

  if (cmd === 'unschedule' && words[0]?.toLowerCase() === 'all' && target !== undefined && !closed) {
    const node = nodeConfig(cfg.node)
    const other = node ? await otherMachineSession(target, node.id) : null
    if (other) return cancelAllRemoteSchedule(other.key, other.device)
  }
  // On a node (#1574): another machine's session, whose entries this computer's files do not have.
  if (cmd === 'schedule' && target !== undefined && !flagWords.includes('--move') && !closed) {
    const node = nodeConfig(cfg.node)
    const other = node ? await scheduledElsewhere(target, node.id) : null
    if (other) return foreignSchedule(target, other.key)
  }

  // schedule --move <id>: a parked entry to this session (or --session's, which must be on the board).
  const mv = cmd === 'schedule' ? flagWords.indexOf('--move') : -1
  const moving = mv >= 0 ? (flagWords[mv + 1] ?? '') : null
  // Listing and removing reach an archived session's parked entries; nothing else is for one.
  const s = await resolveSession({ archived: (cmd === 'schedule' && moving === null) || cmd === 'unschedule' })
  const now = Date.now()
  // A watch that doing, done, clear or a new wait ended (#486), for the line.
  let ended = ''
  // Case files (#488): a session that holds a case whose state is behind its work hears so; read before done clears doingAt.
  const nudge = (cmd === 'wait' || cmd === 'done') && !target && !closed ? await caseNudge(s.key) : ''
  // Decisions (#487): only while config.json turns them on; `tail` is what `board ask` adds to the card's line.
  const decisionsOn = decisionsConfig(gate.decisions)
  let tail = ''
  switch (cmd) {
    case 'show':
      if (s.device) return console.log(`ok · ${remoteLine(s.remoteItem ?? {}, s.cwd)} (on node ${s.device})`)
      break
    case 'cat': {
      // Sub-lanes (#1251): while on, "lane/sub" picks a sub-lane of the lane and a bare lane is the
      // lane itself; off, the word is cleaned as it always was (a/b is ab).
      const subsOn = subLanesOn(gate)
      const typed = subsOn ? splitLane(words[0] ?? '') : { lane: words[0] ?? '' }
      const id = typed.lane.toLowerCase().replace(/[^a-z0-9_-]/g, '')
      if (!id) throw new Error(`usage: board cat <id> ["<Title>"]; known: ${cfg.categories.map(c => c.id).join(', ')}`)
      const sub = typed.sub?.toLowerCase().replace(/[^a-z0-9_-]/g, '')
      if (sub !== undefined && !SUB_ID.test(sub))
        throw new Error('usage: board cat <lane>/<sub> ["<Title>"]; a sub-lane id is letters, digits, - and _')
      // A new id with a title becomes a real category (config.json), not just a lane named by its id.
      const title = words.slice(1).join(' ').trim()
      const known = cfg.categories.some(c => c.id === id)
      if (isOwnerServiceKey(s.key) && !known && id !== 'other')
        throw new Error('Owner services can select an existing lane only')
      const subKnown = !!sub && subLanesIn(categoryInfo(cfg, id)).some(x => x.id === sub)
      if (isOwnerServiceKey(s.key) && sub && !subKnown)
        throw new Error('Owner services can select an existing sub-lane only')
      // With a sub-lane the title is the sub-lane's: its lane must be in config.json already.
      if (title && sub && !known)
        throw new Error(
          `no lane "${id}" in config.json to make a sub-lane in: board cat ${id} "<Title>" makes it first`,
        )
      if (title && !known) {
        const r = editCategories({ op: 'create', id, title })
        if (!r.ok) throw new Error(r.error)
        // As editCategories saved it: no color given is blue, no folders.
        cfg.categories.push({ id, title, color: 'blue', paths: [] })
      }
      if (title && sub && !subKnown) {
        const r = editCategories({ op: 'sub-create', id, sub, title })
        if (!r.ok) throw new Error(r.error)
        // As editCategories saved it, for the line below.
        const lane = cfg.categories.find(c => c.id === id)
        if (lane) lane.subLanes = [...subLanesIn(lane), { id: sub, title }]
      }
      // A bare lane clears a sub-lane the card had (#1251); off, the card's sub-lane is not touched.
      const subPatch = subsOn ? { subLane: sub ?? '' } : {}
      if (s.device) {
        await postRemoteSession(s.key, 'card', { category: id, ...subPatch }, s.device, s.name ?? s.key)
        const extraCat = !cfg.categories.some(c => c.id === id) ? ` (new lane "${categoryInfo(cfg, id).title}")` : ''
        return console.log(
          `ok · ${remoteLine({ ...s.remoteItem, category: id, ...(subsOn && { subLane: sub }) }, s.cwd)} (on node ${s.device})${extraCat}${newSubLane(id, sub)}`,
        )
      }
      writeCard(s.key, { category: id, ...subPatch })
      break
    }
    case 'doing':
      if (!text) throw new Error('usage: board doing <text>')
      if (decisionsOn) await withdraw(s.key, now)
      if (s.device) {
        await postRemoteSession(s.key, 'card', { doing: text, by: 'agent' }, s.device, s.name ?? s.key)
        return console.log(
          `ok · ${remoteLine({ ...s.remoteItem, doing: text, wait: '', ask: '', result: '' }, s.cwd)} (on node ${s.device})`,
        )
      }
      // Back at work: whatever it waited for has arrived, whatever it asked is settled.
      writeCard(s.key, {
        doing: text,
        wait: '',
        waitSince: '',
        callWait: '',
        callWaits: '',
        ask: '',
        askSince: '',
        result: '',
        by: 'agent',
      })
      ended = await endWatch(s)
      break
    case 'wait': {
      // With watches on (#486), --probe before a `--` makes a watch (entrypoints/watch-cli.ts).
      if (watchesConfig(gate.watches) && flagWords.includes('--probe')) {
        // Only for the caller's own wait: a command one session sets would otherwise run unattended
        // in another session's folder.
        if (target && (await ownSession())?.key !== s.key)
          throw new Error(
            "--probe sets a watch for this session's own wait only: drop --session, or let that session run board wait --probe itself",
          )
        const { waitProbe } = await import('./watch-cli.ts')
        return console.log(
          await waitProbe({
            entry: await entryFor(s),
            flagWords,
            after: dashes < 0 ? [] : argv.slice(dashes + 1),
            now,
            setWait: wait => writeCard(s.key, { wait, waitSince: now, callWait: '', callWaits: '', by: 'agent' }),
            note: schedulerNote,
            alsoEnd: await takenOver(s),
          }),
        )
      }
      if (!text) throw new Error('usage: board wait <text>')
      if (s.device) {
        await postRemoteSession(s.key, 'card', { wait: text, by: 'agent' }, s.device, s.name ?? s.key)
        return console.log(`ok · ${remoteLine({ ...s.remoteItem, wait: text }, s.cwd)} (on node ${s.device})`)
      }
      writeCard(s.key, { wait: text, waitSince: now, callWait: '', callWaits: '', by: 'agent' })
      ended = await endWatch(s)
      // Watches off (#486): --probe is words of the text, as before; said only where it was given.
      if (!watchesConfig(gate.watches) && flagWords.includes('--probe'))
        ended = ' · note: watches are off in config.json, so --probe is part of the wait text and nothing will check it'
      break
    }
    case 'ask':
      if (grantError) throw new Error(grantError)
      if (grant && s.device) throw new Error('--grant goes with a question asked where the session runs')
      // Nor does a closed profile's session (#1642) ask for one.
      if (closed && flagWords.includes(SERVICE_CONFIRM))
        throw new Error('a session of a closed profile cannot ask for a confirmation')
      if (flagWords.includes(SERVICE_CONFIRM) && (await import('../services/service-answers.ts')).piUnheard(s.key))
        throw new Error(PI_NO_CONFIRM)
      // A confirmation nothing could carry is refused, not asked as if it were marked (#1402).
      if (flagWords.includes(SERVICE_CONFIRM) && (!decisionsOn || !flagWords.includes('--option'))) checkConfirm(null)
      if (s.device) {
        if (decisionsOn && DECISION_FLAGS.some(f => flagWords.includes(f)))
          throw new Error(
            "--option and --default-after are for the session's own question: ask another session's card without them",
          )
        if (!text) throw new Error('usage: board ask <question>')
        const given = !decisionsOn ? DECISION_FLAGS.filter(f => flagWords.includes(f)) : []
        const askTail = given.length
          ? ` · note: decisions are off in config.json, so ${given.join(', ')} ${given.length > 1 ? 'are' : 'is'} part of the question and no default will answer it`
          : ''
        await postRemoteSession(s.key, 'card', { ask: text, by: 'agent' }, s.device, s.name ?? s.key)
        return console.log(`ok · ${remoteLine({ ...s.remoteItem, ask: text }, s.cwd)} (on node ${s.device})${askTail}`)
      }
      // Decisions (#487): options, a recommendation and a default, only while config.json turns them on.
      // On a node (#781) a question with options is its master's: up the uplink, and on this card with
      // the decision the master holds; a plain one stays this card's ask, as without decisions.
      if (decisionsOn && nodeConfig(cfg.node)) {
        tail = await askOnNode(decisionsOn, s, target ? (await ownSession())?.key === s.key : true, now)
        break
      }
      if (decisionsOn) {
        const { askCommand } = await import('./decisions-cli.ts')
        const card = readCard(s.key)
        const lane = (typeof card?.category === 'string' && card.category) || categoryFor(cfg, s.cwd) || null
        // Options and a default only on a session's own question: the board types the default in as if
        // the session had asked, so --session for another one takes a plain ask.
        const own = !target || (await ownSession())?.key === s.key
        tail = askCommand(decisionsOn, { ...s, lane, own }, flagWords, dashes < 0 ? [] : argv.slice(dashes + 1), now)
        break
      }
      // Needs the user: the card goes to "Needs me" until the user's next prompt (entrypoints/hook.ts clears it).
      if (!text) throw new Error('usage: board ask <question>')
      // `decision: ''` takes off one left from when decisions were on (#487); on any other card it writes nothing.
      writeCard(s.key, { ask: text, askSince: now, by: 'agent', decision: '' })
      // Decisions off (#596): the options' flags are words of the question, as before; said only where given.
      {
        const given = DECISION_FLAGS.filter(f => flagWords.includes(f))
        if (given.length)
          tail = ` · note: decisions are off in config.json, so ${given.join(', ')} ${given.length > 1 ? 'are' : 'is'} part of the question and no default will answer it`
      }
      break
    case 'done':
      if (decisionsOn) await withdraw(s.key, now)
      if (s.device) {
        await postRemoteSession(s.key, 'card', { done: true, result: text, by: 'agent' }, s.device, s.name ?? s.key)
        return console.log(
          `ok · ${remoteLine({ ...s.remoteItem, doing: '', wait: '', ask: '', result: text }, s.cwd)} (on node ${s.device})`,
        )
      }
      writeCard(s.key, {
        doing: '',
        wait: '',
        waitSince: '',
        callWait: '',
        callWaits: '',
        ask: '',
        askSince: '',
        result: text,
        by: 'agent',
      })
      ended = await endWatch(s)
      break
    case 'clear':
      if (decisionsOn) await withdraw(s.key, now)
      if (s.device) {
        await postRemoteSession(s.key, 'card', { clear: true, by: 'agent' }, s.device, s.name ?? s.key)
        return console.log(
          `ok · ${remoteLine({ ...s.remoteItem, doing: '', wait: '', ask: '', result: '' }, s.cwd)} (on node ${s.device})`,
        )
      }
      writeCard(s.key, {
        doing: '',
        wait: '',
        waitSince: '',
        callWait: '',
        callWaits: '',
        ask: '',
        askSince: '',
        result: '',
      })
      ended = await endWatch(s)
      break
    case 'favorite': {
      const off = words[0]?.toLowerCase()
      if (off !== undefined && off !== 'off') throw new Error('usage: board favorite [off]')
      if (s.device) {
        await postRemoteSession(s.key, 'card', { favorite: !off }, s.device, s.name ?? s.key)
        return console.log(`ok · ${remoteLine({ ...s.remoteItem, favorite: !off }, s.cwd)} (on node ${s.device})`)
      }
      writeCard(s.key, { favorite: off ? '' : true })
      break
    }
    case 'remind': {
      const { at, text: msg } = parseRemindRest(rest, now, { idle, zone })
      const e = addEntry({ ...(await entryFor(s)), ...mode(), text: msg, at, next: at, by: 'agent' })
      return console.log(formatRemindOk(e.id, at, now, idle, msg, await schedulerNote(), zone))
    }
    case 'every': {
      const { cron, next, text: msg } = parseEveryRest(rest, now, { idle, zone })
      const e = addEntry({ ...(await entryFor(s)), ...mode(), text: msg, cron: cron.expr, next, by: 'agent' })
      return console.log(formatEveryOk(e.id, cron.expr, next, now, idle, msg, await schedulerNote(), zone))
    }
    case 'restart':
      return restart(s)
    case 'schedule': {
      if (moving !== null) return moveParked(moving, s, now)
      const list = listEntries().filter(e => e.key === s.key)
      const parked = getArchived(s.key)?.held ?? []
      const watches = listWatches().filter(w => w.key === s.key)
      // On a node (#806): what the master holds for this session too (a handover brought it there).
      const held = nodeConfig(cfg.node) ? await masterSchedule(s.key) : null
      if (!list.length && !parked.length && !watches.length && !held?.lines.length) {
        if (held?.note) console.error(held.note)
        return console.log('nothing scheduled for this session')
      }
      for (const e of list) console.log(entryLine(e, now, false))
      for (const l of held?.lines ?? []) console.log(l)
      for (const l of await watchLines(watches, false)) console.log(l)
      for (const l of parkedLines(parked, now, false)) console.log(l)
      if (held?.note) console.error(held.note)
      return
    }
    case 'todo':
      if (s.device)
        throw new Error(
          `board todo --session is for sessions on this computer; run it in the session on node ${s.device}`,
        )
      return todo(s.key)
    case 'compact':
      if (s.device)
        throw new Error(
          `board compact --session is for sessions on this computer; run it in the session on node ${s.device}`,
        )
      return console.log(compactCli(s.key, rest, cfg))
    case 'unschedule': {
      // An id is removed above, whoever set it; here only "all" of this session's, parked ones too.
      if (words[0]?.toLowerCase() !== 'all') throw new Error('usage: board unschedule <id|all>')
      if (s.device) return cancelAllRemoteSchedule(s.key, s.device)
      const mine = listEntries().filter(e => e.key === s.key)
      for (const e of mine) removeEntry(e.id)
      const n = mine.length + dropHeld(s.key).length + endWatches(s.key, await takenOver(s)).length
      console.log(`ok · removed ${n} ${n === 1 ? 'entry' : 'entries'}`)
      // On a node (#806): the master's for this session too.
      if (nodeConfig(cfg.node)) await masterUnscheduleAll(s.key)
      return
    }
    default:
      throw new Error(`unknown command "${cmd}". ${usageText()}`)
  }
  const card = readCard(s.key)
  const cat = card?.category
  const extra =
    cat && !hiddenLane(s.key, cat) && !cfg.categories.some(c => c.id === cat)
      ? ` (new lane "${categoryInfo(cfg, cat).title}")`
      : ''
  // A sub-lane no lane lists, as an agent made it (#1251): only while sub-lanes are on.
  const extraSub = cat && !hiddenLane(s.key, cat) && subLanesOn(gate) ? newSubLane(cat, subId(card?.subLane)) : ''
  // The watch's words first, then the case files' nudge (#488).
  if (cmd === 'ask' && grant) noteCardGrant(s.key, grant)
  console.log(`ok · ${line(s.key, s.cwd)}${extra}${extraSub}${ended}${nudge}${tail}`)
}

/** " (new sub-lane "lane/sub")" for a sub-lane its lane does not list (#1251), else ''. */
function newSubLane(lane: string, sub: string | undefined): string {
  if (!sub || subLanesIn(categoryInfo(cfg, lane)).some(x => x.id === sub)) return ''
  return ` (new sub-lane "${laneLabel(lane, sub)}")`
}

/**
 * Watches the session before a /clear left in this session's pane, which the scheduler would follow
 * into this one (#486, services/watches.ts takenOver). herdr is asked only when a watch of another
 * key names this pane; not known, none.
 */
async function takenOver(s: Session): Promise<string[]> {
  if (!watchesConfig(gate.watches) || !s.pane) return []
  const there = listWatches().filter(w => w.key !== s.key && w.pane === s.pane)
  if (!there.length) return []
  try {
    const watches = await import('../services/watches.ts')
    return watches.takenOver(s, there, await collect(deps), deps)
  } catch {
    return []
  }
}

/** Ends the session's watch while watches are on (#486); the words its line gets for that. */
async function endWatch(s: Session): Promise<string> {
  if (!watchesConfig(gate.watches)) return ''
  const gone = endWatches(s.key, await takenOver(s))
  return gone.length ? ` · watch ${gone.map(w => w.id).join(', ')} ended` : ''
}

/** The lines of watches in `board schedule` (entrypoints/watch-cli.ts). */
async function watchLines(list: WatchEntry[], withSession: boolean): Promise<string[]> {
  const { watchLine } = await import('./watch-cli.ts')
  const on = !!watchesConfig(gate.watches)
  return list.map(w => watchLine(w, Date.now(), withSession, on))
}

/** Whether config.json turned case files on (#488), read without loading threads: off, nothing more is done. */
const casesOn = (): boolean =>
  typeof cfg.threads === 'object' &&
  cfg.threads !== null &&
  !Array.isArray(cfg.threads) &&
  !switchedOff(cfg.threads) &&
  (cfg.threads as { cases?: unknown }).cases === true

/**
 * The tail `board wait`, `board done` and `board sleep --self` add for the open cases the session
 * holds whose state is behind its work (#488, services/work-cases.ts); '' with cases off, before
 * anything is read. Never fails the command.
 */
async function caseNudge(key: string): Promise<string> {
  if (!casesOn()) return ''
  try {
    const { nudgesFor } = await import('../services/work-cases.ts')
    const { nudgeTail } = await import('../core/work-cases.ts')
    const doingAt = readCard(key)?.doingAt
    return nudgeTail(nudgesFor(cfg, key, typeof doingAt === 'number' ? doingAt : undefined))
  } catch {
    return ''
  }
}

/**
 * `board schedule --move <id>`: an entry parked with an archived session moves to this session (or
 * --session's), with its pane and folder, into the schedule as Return would put it back
 * (services/archive.ts moveHeld). Only to a session that is not in the archive itself; an entry
 * in the schedule already is not moved.
 */
async function moveParked(id: string, s: Session, now: number): Promise<void> {
  if (!id) throw new Error('usage: board schedule --move <id> [--session <id|name|pane>]')
  if (getArchived(s.key))
    throw new Error(`${s.name || s.key} is in the archive too; move the entry to a session on the board`)
  const { from, ...to } = await entryFor(s)
  const e = moveHeld(id.toLowerCase(), to, zone)
  if (!e) throw new Error(`no entry "${id}" is parked in the archive; see board schedule --all`)
  const when = e.cron ? `every "${e.cron}", next ${stamp(e.next, zone)}` : stamp(e.next, zone)
  console.log(
    `ok · moved ${e.id} to ${to.name || to.key.slice(0, 8)}: ${when} (${fromNow(e.next, now)}): ${clip(e.text)} · cancel: board unschedule ${e.id}${await schedulerNote()}`,
  )
}

/**
 * What `board restart` and `board sleep` need and do not have, from wakeAnswers: wake, turned off
 * in config.json (#119), or not answering; else herdr-wake at wakeUrl, as before.
 */
function wakeMissing(up: { why: string }): string {
  if (up.why === 'off') return 'wake, and it is off (Settings → Sleep and wake…)'
  const mode = currentWakeMode(cfg)
  if (mode.kind === 'new') return `wake, which does not answer at ${mode.url} (${up.why})`
  return up.why
    ? `herdr-wake, which does not answer at ${cfg.wakeUrl} (${up.why})`
    : "herdr-wake, and wakeUrl in the board's config.json is empty"
}

/**
 * `board restart [note]`: the session restarted once it is free, a schedule entry of kind
 * 'restart' (services/scheduler.ts). Refused at once without herdr-wake, which does the restart,
 * outside herdr, and when the board would not wake the session again (its profile guard,
 * services/actions.ts checkWake: herdr-wake resumes it in its pane's env); asked again, the
 * restart already on its way takes the new note.
 */
async function restart(s: Session): Promise<void> {
  if (s.device) {
    const res = await postRemoteSession(
      s.key,
      'restart',
      { ...(text && { text }), by: 'agent' },
      s.device,
      s.name ?? s.key,
    )
    return console.log(
      `ok · restart ${String(res.id ?? '')} (on node ${s.device})${res.again ? ' is on its way already' : ': once the session is free'}`,
    )
  }
  // The board's own idea of the sessions, asked once: herdr not answering is none.
  let known: Item[] | undefined
  const items = async (): Promise<Item[]> => (known ??= await collect(deps).catch((): Item[] => []))
  const find = async (key: string) => (await items()).find(i => i.key === key || i.session === key)
  // A session given by its id: its pane, from the board's own idea of it.
  if (!s.pane && target) {
    const item = await find(s.key)
    if (item) s = { ...s, pane: item.pane, cwd: item.cwd, name: item.name }
  }
  if (!s.pane)
    throw new Error(
      `board restart works for a session in a herdr pane, and ${target ? `herdr has none for "${target}"` : 'this one runs outside herdr'}; nothing was scheduled`,
    )
  // Keep find(s.key) after wakeAnswers for plain Claude sessions so a refused restart does no
  // extra herdr snapshot / collect work (#638 review).
  const agyHint = known
    ? isAgyItem(known.find(i => i.key === s.key || i.session === s.key) ?? {})
    : !target && agyCaller()
  const codexHint = known
    ? isCodexItem(known.find(i => i.key === s.key || i.session === s.key) ?? {})
    : !target && codexCaller()
  const up = await wakeAnswers(deps)
  if (!up.ok)
    throw new Error(
      `a restart needs ${wakeMissing(up)}; nothing was scheduled. Ask the user to restart this session by hand: /exit in it, then ${codexHint ? `codex resume ${s.key}` : agyHint ? `agy --conversation ${s.key}` : `claude --resume ${s.key}`} in the same pane`,
    )
  // The restart ends in a wake: one the board would refuse (another profile than herdr-wake would
  // resume it in, or one not known) is refused now, before anything is scheduled. The session as
  // the board shows it, else as its card says.
  const set = await boardProfiles()
  const shown = await find(s.key)
  const isAgy = shown ? isAgyItem(shown) : !target && agyCaller()
  const isCodex = shown ? isCodexItem(shown) : codexHint
  if (isCodex && !wakeSleepsAgy(deps)) throw new Error('a restart of a Codex session needs the board’s own wake')
  if (isAgy && !wakeSleepsAgy(deps))
    throw new Error(
      `a restart of an Antigravity session needs the board’s own wake (Settings → Sleep and wake…); nothing was scheduled. Ask the user to restart this session by hand: /exit in it, then agy --conversation ${s.key} in the same pane`,
    )
  const guard = await checkWake(
    deps,
    shown ?? {
      name: s.name || s.key.slice(0, 8),
      pane: s.pane,
      session: s.key,
      cwd: s.cwd,
      ...(isAgy && { agent: AGY_AGENT }),
      ...(isCodex && { agent: CODEX_AGENT }),
      ...sessionProfile(readCard(s.key), set.list),
    },
    set,
  )
  if (!guard.ok) throw new Error(`${guard.error}; nothing was scheduled`)
  // Run in a session, itself or another: not the user's, so it waits out a usage limit.
  const asker = await ownSession()
  const { entry, again } = askRestart({ ...(await entryFor(s)), text, by: 'agent', ...(asker && { keepLimit: true }) })
  const own = !entry.from
  const prompt = clip(promptOf(entry, Date.now()), 160)
  const head = again
    ? `ok · restart ${entry.id} is on its way already${text ? ', with this note' : ''}`
    : `ok · restart ${entry.id}`
  const turn = own ? 'once this turn is over and the session is free' : 'once the session is free'
  const stops = own
    ? isCodex
      ? ' · end your turn now'
      : isAgy
        ? ' · end your turn now. It waits for running subagents to end (10 min at most, then tells you it did not happen)'
        : ' · end your turn now. It waits for background commands and Monitor to end (10 min at most, then tells you it did not happen); CronCreate and ScheduleWakeup jobs die with it'
    : ''
  const resumeLine = isCodex
    ? 'Codex exits and resumes the same conversation'
    : isAgy
      ? 'Antigravity exits and resumes in the same pane (MCP servers, settings, hooks and skills load anew, the conversation stays)'
      : 'Claude exits and resumes in the same pane (MCP servers, settings, hooks, skills and CLAUDE.md load anew, the conversation stays)'
  console.log(
    `${head}: ${turn}, ${resumeLine}, then gets "${prompt}"${stops} · cancel: board unschedule ${entry.id}${await schedulerNote()}`,
  )
}

/**
 * `board fork [--name <Name>] [note]`: a fork of this session (or --session's), started by the web
 * board as its Fork button does (services/launch/fork.ts): a new tab with a copy of the
 * conversation, the session's folder, lane, workspace and profile; the session itself goes on as
 * it is. Without a web board answering there is no fork: it is the board that starts it.
 */
async function fork(): Promise<void> {
  // On a node (#786), another machine's session by its key: its board forks it, through the master.
  const node = nodeConfig(cfg.node)
  const { foreignTargets } = await import('./node-remote-cli.ts')
  // Its bare id or name (#798): another machine's when none of this computer's answers to it.
  const up =
    node && target && !foreignTargets([target], node.id) ? (await foreignTargetsUp([target], node.id))[0] : target
  const key = node && up && foreignTargets([up], node.id) ? up : undefined
  let s: { key: string; name?: string | undefined }
  if (key) s = { key, name: target || key }
  else if (!node && target && masterNodes()) {
    const hit = await resolveMasterSession(target)
    s = hit.kind === 'remote' || hit.kind === 'local' ? { key: hit.key, name: hit.name } : await resolveSession()
  } else {
    s = await resolveSession()
  }
  if (cfg.web === false) throw new Error('board fork goes through the web board, and config.json turns it off')
  const res = await localFetch(cfg)(
    `http://127.0.0.1:${cfg.port ?? 12422}/api/session/${encodeURIComponent(s.key)}/fork`,
    {
      method: 'POST',
      headers: { 'X-Board': '1', 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...(forkName && { name: forkName }), ...(text && { message: text }) }),
      signal: AbortSignal.timeout(20_000),
    },
  ).catch(() => null)
  if (!res) throw new Error('the web board does not answer, and board fork goes through it (board doctor)')
  const body: unknown = await res.json().catch(() => null)
  if (!isRecord(body) || body.ok !== true)
    throw new Error(String((isRecord(body) && body.error) || `the web board answered ${res.status}`))
  console.log(
    `ok · fork "${String(body.name)}" of ${s.name || s.key.slice(0, 8)} starts in a new tab with a copy of the conversation; its card is on the board`,
  )
}

/**
 * `board handoff [<session>] --to agy|codex|pi|claude[:profile] [--name "<Name>"] ["<note>"]`:
 * continues a session in another agent or Claude profile with a bounded handoff of its context,
 * moves its card thread, lane and time, and archives the old session with a link.
 */
async function handoff(): Promise<void> {
  const { handoffTargetSpec, parseHandoffArgs, parseHandoffTarget } = await import('../core/handoff.ts')
  const parsed = parseHandoffArgs(words, target)
  if (!parsed.ok) throw new Error(parsed.error)
  const valid = parseHandoffTarget(parsed.toRaw)
  if (!valid.ok) throw new Error(valid.error)
  const wantedSession = parsed.session
  const node = nodeConfig(cfg.node)
  const { foreignTargets } = await import('./node-remote-cli.ts')
  const up =
    node && wantedSession && !foreignTargets([wantedSession], node.id)
      ? (await foreignTargetsUp([wantedSession], node.id))[0]
      : wantedSession
  const key = node && up && foreignTargets([up], node.id) ? up : undefined
  let s: { key: string; name?: string | undefined }
  if (key) s = { key, name: wantedSession || key }
  else if (!node && wantedSession && masterNodes()) {
    const hit = await resolveMasterSession(wantedSession)
    s = hit.kind === 'remote' || hit.kind === 'local' ? { key: hit.key, name: hit.name } : await resolveSession()
  } else if (wantedSession && !target) {
    const tLower = wantedSession.toLowerCase()
    const hit = (await collect(deps)).find(i =>
      [i.name, i.autoName, i.pane, i.session, i.key].some(v => v && v.toLowerCase() === tLower),
    )
    if (!hit) throw new Error(`no session "${wantedSession}" on the board`)
    s = { key: hit.key, name: hit.name }
  } else {
    s = await resolveSession()
  }
  if (cfg.web === false) throw new Error('board handoff goes through the web board, and config.json turns it off')
  const to = handoffTargetSpec(valid.target)
  const res = await localFetch(cfg)(
    `http://127.0.0.1:${cfg.port ?? 12422}/api/session/${encodeURIComponent(s.key)}/handoff`,
    {
      method: 'POST',
      headers: { 'X-Board': '1', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        to,
        ...(forkName && { name: forkName }),
        ...(parsed.note && { note: parsed.note }),
        by: 'agent',
      }),
      signal: AbortSignal.timeout(150_000),
    },
  ).catch(() => null)
  if (!res) throw new Error('the web board does not answer, and board handoff goes through it (board doctor)')
  const body: unknown = await res.json().catch(() => null)
  if (!isRecord(body) || body.ok !== true)
    throw new Error(String((isRecord(body) && body.error) || `the web board answered ${res.status}`))
  const oldLabel = s.name || s.key.slice(0, 8)
  const newKey = String(body.key ?? '')
  const newName = String(body.name ?? oldLabel)
  const threadsMoved = Number(body.threadsMoved) || 0
  const timeMoved = Number(body.timeMoved) || 0
  const movedParts = [
    body.archived ? 'archived' : body.archiveError ? `not archived (${String(body.archiveError)})` : '',
    threadsMoved ? `${threadsMoved} thread${threadsMoved === 1 ? '' : 's'}` : '',
    timeMoved ? `${timeMoved} time entr${timeMoved === 1 ? 'y' : 'ies'}` : '',
  ].filter(Boolean)
  console.log(
    `ok · handed off ${oldLabel} to "${newName}" (${to}, ${newKey})${movedParts.length ? ` · ${movedParts.join(', ')}` : ''}`,
  )
}

/**
 * Refuses a `board resume` that could only end at once, before anything starts (#1496). Run by an
 * agent from its own shell tool there is no terminal, and the agent it starts ends right away; but
 * its start hooks have run by then with the caller's HERDR_PANE_ID, and herdr gives it that pane. So
 * does one in a pane where another session still runs. `instead`: what does work.
 */
async function resumableHere(session: string, instead: string): Promise<void> {
  if (!tty.isatty(0) || !tty.isatty(1))
    throw new Error(`board resume needs a terminal to run the session in, nothing was started. Use ${instead}`)
  const other = await otherInPane(session)
  if (other)
    throw new Error(
      `${other} still runs in this pane (${process.env.HERDR_PANE_ID}), nothing was started. Use ${instead}`,
    )
}

const spawnInstead = (session: string, agent = ''): string =>
  `spawn-agent ${agent}--resume ${session} --name "<name>" --cwd "<folder>"`
/** pi and Codex: spawn-agent starts new sessions only. */
const WAKE_INSTEAD = 'Wake on its card, or board send, which wakes it'

/**
 * The name of another session that still runs in this pane, null for none, outside herdr, or when
 * herdr does not answer: a restored pane, or one whose agent has ended, resumes as before.
 */
async function otherInPane(session: string): Promise<string | null> {
  const pane = process.env.HERDR_PANE_ID
  if (!pane) return null
  try {
    const there = await agentGet(pane, 2000)
    if (!there?.session || there.session.toLowerCase() === session.toLowerCase()) return null
    // Claude's own registry says whether it runs: herdr can name one that has just ended.
    if (there.kind === 'claude') {
      const live = liveSessions().get(there.session)?.session
      return live ? live.name || there.session.slice(0, 8) : null
    }
    // The others keep none: one runs while the pane has something else in front than this command.
    const run = await paneProcesses(pane, 2000)
    const mine = [process.pid, process.ppid]
    const front = run?.foreground.filter(p => p.pid !== run.shell) ?? []
    return front.length && !front.some(p => mine.includes(p.pid)) ? `a session of ${there.kind}` : null
  } catch {
    return null
  }
}

async function runResume(
  file: string,
  argv: string[],
  env: Record<string, string | undefined>,
  cwd: string | null | undefined,
): ReturnType<typeof execHere> {
  const node = nodeConfig(cfg.node)
  if (node?.folders !== 'strict') return execHere(file, argv, env, cwd ?? undefined)
  const { projectFolders } = await import('../services/launch/project-folders.ts')
  const checked = await projectFolders(node).cwd(cwd)
  if (!checked.ok) throw new Error(checked.why)
  return execHere(file, argv, env, checked.path, false)
}

/**
 * `board resume <session id> [--profile <id>] [--model <name>]`: the session resumed in this
 * terminal, in its own profile (core/resume.ts resumePlan), on the model named if one is. Claude
 * takes this process's place on Linux and macOS (adapters/process.ts execHere, #1207), so no bun
 * stays resident under the session; on Windows it runs in the foreground as this process's child.
 * Either way the exit code is Claude's.
 * herdr types it into a restored pane; the one thing it asks herdr is who runs in this pane now
 * (resumableHere). Claude runs in the session's project folder (resumeFolder), so a wake into a pane
 * in another folder types no `cd`.
 */
async function resume(): Promise<void> {
  const o = parseResume(rest)
  await resumableHere(o.session, spawnInstead(o.session))
  const input = {
    ...o,
    // The first start of a session board switch wrote (#1178): its card comes once it runs.
    card: readCard(o.session) ?? (await import('../adapters/switch-records.ts')).wantOfMove(o.session),
    // The list the wake process reads too (services/deps.ts profiles): the listed and found
    // folders, and the one this env points to.
    profiles: deps.profiles().list,
    launch: cfg.launch,
    compact: cfg.compact,
    env: process.env,
    home: homedir(),
  }
  if (cfg.codexOnly) {
    const profile = resumeProfileOf(input).profile
    const card = readCard(o.session)
    if (
      !card ||
      card.profile !== profile?.id ||
      blocked(scope(cfg), 'claude', { profile: profile?.id, closed: profile?.closed, category: card.category })
    )
      throw new Error(unavailable)
  }
  const dir = resumeProfileOf(input).dir ?? resolveProfileDir(process.env.CLAUDE_CONFIG_DIR, input.home)
  const home = createClaudeHome(dir)
  // As on the card, the status line knows about a model change even before the next reply.
  const context = o.model ? null : readJson(join(contextDir(), `${o.session}.json`), isRecord)
  let runningModel = typeof context?.model === 'string' && context.model ? context.model : null
  let transcript: string | null = null
  try {
    transcript = home.transcriptPath(o.session, process.cwd())
    if (!o.model && !runningModel) runningModel = home.transcriptInfo(transcript)?.model ?? null
  } catch {} // No readable transcript: Claude can still resume in this folder.
  const profileModel = runningModel ? readJson(join(dir, 'settings.json'), isRecord)?.model : undefined
  const plan = resumePlan({ ...input, runningModel, profileModel })
  const [file = 'claude', ...argv] = plan.argv
  let env = await withSecrets(plan.env, dir, o.session)
  // The profile's env file (#507), on a node or the master alike (#824); no file, env as it was.
  const { readNodeEnv } = await import('../adapters/node-env.ts')
  env = withNodeEnv(
    env,
    readNodeEnv(resumeProfileId(input), msg => console.error(`board resume: ${msg}`)),
  )
  const ran = await runResume(file, argv, env, await resumeFolder(o.session, dir, transcript))
  if (ran.error) throw new Error(`${file} did not start: ${messageOf(ran.error)}`)
  process.exit(ran.code)
}

/**
 * `env` with the owner's secrets for Claude started in the profile folder `dir`, for `session`
 * (services/secret-store.ts launchEnv); `env` itself when no secret was ever set here.
 */
async function withSecrets(
  env: Record<string, string | undefined>,
  dir: string | null,
  session: string | null,
): Promise<Record<string, string | undefined>> {
  if (!existsSync(secretStoreFile())) return env
  const { callerOf, launchEnv } = await import('../services/secret-store.ts')
  return launchEnv(env, callerOf(deps.profiles().list, dir, session))
}

/**
 * `board launch <program> [args...]`: the program (claude) with the secrets of its profile (this
 * env's CLAUDE_CONFIG_DIR) and of the session its arguments resume or name in its env, in this
 * terminal; exits with its code. Its arguments as they came: none of the board's own flags is
 * taken out of them (`--session`, `--name` are Claude's here).
 */
async function launch(): Promise<void> {
  const at = process.argv.indexOf('launch', 2)
  const given = process.argv.slice(at + 1)
  const [program, ...argv] = given[0] === '--' ? given.slice(1) : given
  if (!program) throw new Error('usage: board launch <program> [args...] (claude and its arguments)')
  const { sessionInArgs } = await import('../core/secret-store.ts')
  const env = await withSecrets(
    process.env,
    resolveProfileDir(process.env.CLAUDE_CONFIG_DIR, homedir()),
    sessionInArgs(argv),
  )
  const ran = await runHere(program, argv, env)
  if (ran.error) throw new Error(`${program} did not start: ${messageOf(ran.error)}`)
  process.exit(ran.code)
}

const STORE_USAGE =
  'board secret set <NAME> [--profile <id> | --session <id|name|pane>] (the value from stdin or a hidden prompt) | list | rm <NAME> [--profile <id> | --session <id|name|pane> | --global] | get <NAME> | file <NAME>'

/** The words that are an agent's request to the owner (entrypoints/secret-cli.ts), not the store's own. */
const REQUEST_OPS = new Set(['request', 'status', 'cancel', 'requests', 'sinks'])

/**
 * `board secret …`: one command for both halves of the owner's secrets. An agent's request to the
 * owner (request, status, cancel, requests, sinks: entrypoints/secret-cli.ts, #273) goes on its
 * card; the store's own (set, list, rm, get, file: services/secret-store.ts) is the owner's list
 * and what a session reads of it. In English, for agents and the owner alike.
 */
async function secret(): Promise<void> {
  const [sub = 'list', ...more] = rest
  if (REQUEST_OPS.has(sub)) return secretCommand()
  const { SECRET_USAGE: REQUEST_USAGE } = await import('./secret-cli.ts')
  const SECRET_USAGE = `usage: ${STORE_USAGE}\n${REQUEST_USAGE}`
  const store = await import('../adapters/secret-store.ts')
  const { secretProblem } = await import('../services/secret-store.ts')
  const { nameProblem, secretId } = await import('../core/secret-store.ts')
  const at = more.indexOf('--profile')
  const profile = at >= 0 ? more[at + 1] : undefined
  if (at >= 0) more.splice(at, 2)
  const gi = more.indexOf('--global')
  const global = gi >= 0
  if (global) more.splice(gi, 1)
  const name = more[0]
  if ([profile !== undefined, target !== undefined, global].filter(Boolean).length > 1)
    throw new Error(`one scope at most: --profile, --session or --global. ${SECRET_USAGE}`)
  if (at >= 0 && !profile) throw new Error(`--profile needs a profile id. ${SECRET_USAGE}`)
  const profiles = deps.profiles().list

  if (sub === 'list') {
    const list = store.listSecrets()
    if (!list.length) return console.log('no secrets (board secret set <NAME>)')
    const names = await sessionNames()
    const who = (key: string, fallback?: string): string => names.get(key) || fallback || key.slice(0, 8)
    for (const m of list) {
      const scope =
        m.scope === 'global'
          ? 'global'
          : m.scope === 'profile'
            ? `profile ${m.target}`
            : `session ${who(m.target ?? '', m.targetName)}`
      const used = m.usedAt ? `used ${stamp(m.usedAt)} by ${who(m.usedBy ?? '')} (${m.usedHow})` : 'never used'
      console.log(`${m.name} · ${scope} · set ${stamp(m.setAt)} · ${used}`)
    }
    return
  }

  if (sub === 'get' || sub === 'file') {
    if (target !== undefined || profile !== undefined || global)
      throw new Error(`board secret ${sub} is for the calling session only: no --session, --profile or --global`)
    if (!name || nameProblem(name) === 'name') throw new Error(SECRET_USAGE)
    const s = await resolveSession()
    const { callerOf } = await import('../services/secret-store.ts')
    const who = callerOf(profiles, resolveProfileDir(process.env.CLAUDE_CONFIG_DIR, homedir()), s.key)
    const got = store.secretsFor(who).find(x => x.name === name)
    if (!got) throw new Error(`no secret ${name} for this session (board secret list)`)
    if (sub === 'get') {
      process.stdout.write(process.stdout.isTTY ? `${got.value}\n` : got.value)
      store.markUsed([got.id], s.key, 'get')
      return
    }
    const file = store.writeSessionFile(s.key, got)
    store.markUsed([got.id], s.key, 'file')
    return console.log(file)
  }

  if (sub !== 'set' && sub !== 'rm') throw new Error(SECRET_USAGE)
  if (!name) throw new Error(SECRET_USAGE)
  if (more.length > 1)
    throw new Error(
      sub === 'set'
        ? 'the value is never an argument: pipe it in (board secret set NAME < file) or type it at the prompt'
        : SECRET_USAGE,
    )
  // The place it is for: a profile the board knows, a Claude session the board knows, or every session.
  let place: { scope: 'global' | 'profile' | 'session'; target: string | null } | null = null
  let targetName: string | undefined
  if (profile !== undefined) {
    if (!profiles.some(p => p.id === profile))
      throw new Error(`no profile "${profile}": ${profiles.map(p => p.id).join(', ')}`)
    place = { scope: 'profile', target: profile }
  } else if (target !== undefined) {
    const s = await resolveSession()
    if (!UUID.test(s.key)) throw new Error(`"${target}" is not a Claude session: a secret is for a Claude session's id`)
    place = { scope: 'session', target: s.key.toLowerCase() }
    targetName = s.name || (await sessionNames()).get(s.key.toLowerCase())
  } else if (global || sub === 'set') place = { scope: 'global', target: null }

  if (sub === 'rm') {
    const all = store.listSecrets().filter(m => m.name === name)
    const hit = place ? all.find(m => m.id === secretId(place, name)) : all.length === 1 ? all[0] : undefined
    if (!hit)
      throw new Error(
        all.length > 1
          ? `${name} is set in ${all.length} scopes (${all.map(m => (m.scope === 'global' ? 'global' : `${m.scope} ${m.target}`)).join(', ')}): say which with --global, --profile or --session`
          : `no secret ${name}${place ? ' there' : ''} (board secret list)`,
      )
    store.removeSecret(hit.id)
    return console.log(`ok · removed ${name} (${hit.scope === 'global' ? 'global' : `${hit.scope} ${hit.target}`})`)
  }

  const en = translator('en')
  const bad = secretProblem(name, 'x', en)
  if (bad) throw new Error(bad)
  const { readHiddenLine, readStdin } = await import('../adapters/stdin.ts')
  const typed = process.stdin.isTTY ? await readHiddenLine(`${name} (typed, not shown): `) : await readStdin()
  if (typed === null) throw new Error('nothing was set')
  // What a pipe ends with is the pipe's, not the secret's: one line end is dropped.
  const value = typed.replace(/\r?\n$/, '')
  const problem = secretProblem(name, value, en)
  if (problem) throw new Error(problem)
  if (!place) throw new Error(SECRET_USAGE)
  store.setSecret(place, name, value, targetName ? { targetName } : {})
  console.log(
    `ok · ${name} set for ${place.scope === 'global' ? 'every session' : place.scope === 'profile' ? `profile ${place.target}` : `session ${targetName || place.target}`}; new or restarted sessions get it`,
  )
}

/** The board's sessions' names by key, when the board can be read (else none). */
async function sessionNames(): Promise<Map<string, string>> {
  try {
    return new Map((await collect(deps)).map(i => [i.key.toLowerCase(), i.autoName || i.name]))
  } catch {
    return new Map()
  }
}

/**
 * `board resume --pi <id>`: a pi session wake put to sleep resumed in this terminal (#178), as wake
 * keeps it (its pi file, read only): pi with the command line it had, without what would start
 * another conversation (core/wake/pi.ts piResumeArgv), on its session file, with the Claude account
 * folder it slept with, in its folder. One wake does not know is found by its id among pi's
 * session files and resumed with `pi --session <file>`. Exits with pi's code.
 */
async function resumePi(): Promise<void> {
  if (cfg.codexOnly) throw new Error(unavailable)
  const id = parsePiResume(rest).toLowerCase()
  await resumableHere(id, WAKE_INSTEAD)
  const sleeper = Object.values(peekPiSleepers()).find(s => piSessionId(s.session).toLowerCase() === id)
  const file = sleeper?.session ?? findPiSession(id)
  if (!file) throw new Error(`no pi session ${id}: wake does not know it, and no pi session folder has its file`)
  const plan = piResumeArgv(sleeper?.argv ?? [], file)
  if ('error' in plan) console.error(`board resume --pi: ${plan.error}; pi starts with --session only`)
  const [program = 'pi', ...argv] = 'argv' in plan ? plan.argv : ['pi', '--session', file]
  const env = piResumeEnv(process.env, sleeper?.account, homedir())
  const cwd = sleeper?.cwd && statSync(sleeper.cwd, { throwIfNoEntry: false })?.isDirectory() ? sleeper.cwd : undefined
  const ran = await runResume(program, argv, env, cwd)
  if (ran.error) throw new Error(`${program} did not start: ${messageOf(ran.error)}`)
  process.exit(ran.code)
}

/**
 * `board resume --agy <id> [--model <name>]`: an Antigravity (`agy`) session wake put to sleep
 * resumed in this terminal (#631), using the command line wake kept (falling back to `launch.agy`,
 * default `agy`), on the model named if one is (#1117), else the one it was on (#1792), with `--conversation <id>` in the session's
 * folder: the sleeper's, else conversation_summaries.db's, else the one the conversation itself names
 * (a conversation `board switch` has just written has no summaries row until agy opens it, #1117).
 * Exits with `agy`'s code.
 */
async function resumeAgy(): Promise<void> {
  if (cfg.codexOnly) throw new Error(unavailable)
  const { session: id, model: asked } = parseAgyResumeArgs(rest)
  await resumableHere(id, spawnInstead(id, '--agent agy '))
  const lower = id.toLowerCase()
  const sleeper = Object.values(peekAgySleepers()).find(s => s.session.toLowerCase() === lower)
  const session = sleeper?.session ?? id
  if (!deps.agy.hasConversation(session))
    throw new Error(`no Antigravity conversation ${id}: not found under ${deps.agy.root}`)
  let fallback: string[] = [AGY_AGENT]
  try {
    fallback = agyCommand(cfg.launch?.agy)
  } catch {}
  const model = asked ?? agyWakeModel(readAgyModel(session), sleeper?.argv.length ? sleeper.argv : fallback)
  const plan = agyResumeArgv(sleeper?.argv ?? [], session, fallback, model)
  if ('error' in plan) console.error(`board resume --agy: ${plan.error}; agy starts with --conversation only`)
  const [program = AGY_AGENT, ...argv] = 'argv' in plan ? plan.argv : agyFallbackArgv(fallback, session, model)
  const rawCwd = sleeper?.cwd || deps.agy.sessionCwd(session) || (await agyOwnWorkspace(session))
  const cwd = rawCwd && statSync(rawCwd, { throwIfNoEntry: false })?.isDirectory() ? rawCwd : undefined
  const ran = await runResume(program, argv, process.env, cwd)
  if (ran.error) throw new Error(`${program} did not start: ${messageOf(ran.error)}`)
  process.exit(ran.code)
}

/** The workspace the conversation's own database names, '' when it has none or cannot be read. */
async function agyOwnWorkspace(session: string): Promise<string> {
  const dbPath = deps.agy.conversationDbPath(session)
  if (!dbPath) return ''
  try {
    return (await import('../adapters/agy-conversation.ts')).readAgyWorkspace(dbPath)
  } catch {
    return ''
  }
}

/** Resume in the rollout's Codex home, even when launched from a new shell. */
async function resumeCodex(): Promise<void> {
  const args = rest.filter(word => word !== '--codex')
  const id = args[0]
  if (args.length !== 1 || !id || !isCodexSession(id)) throw new Error('usage: board resume --codex <conversation id>')
  await resumableHere(id, WAKE_INSTEAD)
  const transcript = deps.codex.transcriptPath(id)
  if (!transcript) throw new Error(`no Codex conversation ${id}`)
  const sleeper = Object.values(peekAgySleepers(wakeCodexFile())).find(
    s => s.session.toLowerCase() === id.toLowerCase(),
  )
  const rawCwd = (await deps.codex.cwdOf(id)) || sleeper?.cwd
  const cwd = rawCwd && statSync(rawCwd, { throwIfNoEntry: false })?.isDirectory() ? rawCwd : undefined
  const command = codexCommand(cfg.launch?.codex)
  const [program = CODEX_AGENT, ...options] = command
  const argv = [...options, ...(await codexStartArgs(command)), ...resumeArgs(cfg.codexOnly, id)]
  const home = codexHomeOf(transcript)
  ;(await import('../adapters/codex-hooks.ts')).trustOwnCodexHooks(home, console.error)
  // The node's env file, as at its start (#1593), the session's own home after it.
  const { readCodexNodeEnv } = await import('../adapters/node-env.ts')
  const env = withNodeEnv(
    process.env,
    readCodexNodeEnv(msg => console.error(`board resume: ${msg}`)),
  )
  const ran = await runResume(program, argv, { ...env, CODEX_HOME: home }, cwd)
  if (ran.error) throw new Error(`${program} did not start: ${messageOf(ran.error)}`)
  process.exit(ran.code)
}

/**
 * `board tg-key`: the key claude-tg puts in TG_KEY (#119), as herdr-wake's tg-key.mjs printed it:
 * the Telegram topic of this pane's tab from one `herdr api snapshot` (5 s at most) when
 * HERDR_PANE_ID is set, else, or when herdr does not answer, this folder. Prints it; never fails.
 */
async function tgKey(): Promise<void> {
  const pane = process.env.HERDR_PANE_ID || undefined
  let snap: TopicSnapshot | null = null
  if (pane) {
    try {
      snap = asSnapshot(await herdr(['api', 'snapshot'], 5000))
    } catch {}
  }
  console.log(keyFor(snap, pane, process.cwd()))
}

/**
 * Where `board resume` runs Claude (core/resume.ts resumeDir, spec call 29): null, this folder,
 * when the session's transcript is under the profile's projects/ for it (a pane herdr restored);
 * else the folder the transcript recorded, found in the profile `dir`'s projects/, when it still
 * is one (of a session moved here from another computer, its folder here, #689). Found nowhere, not
 * to be read, or a profile folder that would be another one there: null, as before.
 */
async function resumeFolder(session: string, dir: string, file: string | null): Promise<string | null> {
  try {
    const cwd = process.cwd()
    const here = join(dir, 'projects', projectFolderName(cwd), `${session}.jsonl`)
    const transcriptHere = file === here
    if (nodeConfig(cfg.node)?.folders === 'strict') {
      const known = await transcriptCwd(file)
      return known && resolve(known, dir) === resolve(cwd, dir) ? known : null
    }
    const recorded = file && !transcriptHere ? await transcriptCwd(file) : null
    const to = resumeDir({
      cwd,
      transcriptHere,
      recorded,
      recordedExists: !!recorded && !!statSync(recorded, { throwIfNoEntry: false })?.isDirectory(),
    })
    // Claude reads its profile folder from the folder it starts in: one named from this folder (a
    // relative CLAUDE_CONFIG_DIR, or on Windows `\…` without its drive) may be another one there.
    return to && resolve(to, dir) === resolve(cwd, dir) ? to : null
  } catch {
    return null
  }
}

const HEX_PREFIX = /^[0-9a-f]{8,}$/i

/** Local session matching for `archive`, `sleep`, and `unschedule all` (zero master calls when matched locally). */
function matchLocalItems(
  items: readonly Item[],
  rawTarget: string,
  selfId: string,
  parseToFn: (s: string) => { to: string; ref: string },
): Item[] {
  const trimmed = rawTarget.trim()
  if (!trimmed) return []
  const at = parseNodeKey(trimmed)
  if (at && (!selfId || at.device !== selfId)) return []
  const unwrapped = at ? at.key : trimmed
  const want = unwrapped.toLowerCase()
  const is = (i: Item, fields: readonly ('key' | 'session' | 'pane' | 'name' | 'autoName')[]): boolean =>
    fields.some(f => {
      const v = i[f]
      return !!v && String(v).toLowerCase() === want
    })
  const exact = items.filter(i => is(i, ['key', 'session', 'pane']))
  if (exact.length) return exact
  const byExactName = items.filter(i => is(i, ['name', 'autoName']))
  if (byExactName.length) return byExactName
  const { to, ref } = parseToFn(unwrapped)
  if (to) {
    const wanted = cleanName(to).toLowerCase()
    const byName = items.filter(i =>
      [i.name, i.autoName].some(n => !!n && (n.toLowerCase() === to || cleanName(n).toLowerCase() === wanted)),
    )
    if (ref.length >= 8) return byName.filter(i => (i.session ?? i.key).toLowerCase().startsWith(ref))
    if (byName.length) return byName
  }
  if (HEX_PREFIX.test(want)) {
    return items.filter(i => {
      const id = (i.session ?? i.key).toLowerCase()
      return id.startsWith(want) || i.key.toLowerCase().startsWith(want)
    })
  }
  return []
}

async function cancelRemoteSchedule(id: string, device: string, displayId: string): Promise<void> {
  const { boardCall, relayLine } = await import('./node-remote-cli.ts')
  const r = await boardCall(cfg.port, '/api/schedule', {
    ask: localFetch(cfg),
    method: 'POST',
    body: { op: 'cancel', id },
  })
  if (!r) throw new Error(NO_BOARD)
  const plain = relayLine(r)
  if (plain) throw new Error(plain)
  if (r.status === 404) throw new Error(`no entry "${displayId}"; see board schedule`)
  if (r.body.ok !== true) {
    const rawErr = typeof r.body.error === 'string' && r.body.error ? r.body.error : `HTTP ${r.status}`
    throw new Error(nodeErrorLine(rawErr, device))
  }
  if (r.body.watch === true) {
    const name = typeof r.body.name === 'string' && r.body.name ? ` (${r.body.name})` : ''
    const cmd = typeof r.body.cmd === 'string' ? r.body.cmd : ''
    console.log(`ok · removed watch ${displayId}${name}: ${clip(cmd)}`)
    return
  }
  const when =
    typeof r.body.cron === 'string' && r.body.cron
      ? `every "${r.body.cron}"`
      : typeof r.body.next === 'number'
        ? stamp(r.body.next, zone)
        : ''
  const name = typeof r.body.name === 'string' && r.body.name ? r.body.name : ''
  const parked = r.body.parked === true ? 'parked in the archive' : ''
  const meta = [when, name, parked].filter(Boolean).join(', ')
  const textVal = typeof r.body.text === 'string' ? clip(r.body.text) : ''
  console.log(`ok · removed ${displayId}${meta ? ` (${meta})` : ''}${textVal ? `: ${textVal}` : ''}`)
}

/**
 * On a node (#997, #1574): the session of another machine `word` names (its key, id, pane or name, as
 * the master lists the sessions), null when it is one of this computer's, in its archive too. Throws when
 * no machine has it or the master cannot be asked.
 */
async function otherMachineSession(word: string, self: string): Promise<{ key: string; device: string } | null> {
  const trimmed = word.trim()
  const at = parseNodeKey(trimmed)
  if (at && at.device !== self) {
    if (UUID.test(at.key) || at.key.startsWith('pane-')) return { key: trimmed, device: at.device }
    const m = (await foreignBoardLookup(self)).match(trimmed)
    if (m && 'error' in m) throw new Error(m.error)
    if (m) return { key: m.key, device: parseNodeKey(m.key)?.device ?? at.device }
    throw new Error(`no session "${word}" on the board`)
  }
  const [{ parseTo }, localItems] = await Promise.all([import('../core/agent-send.ts'), collect(deps)])
  if (matchLocalItems(localItems, trimmed, self, parseTo).length) return null
  const want = (at ? at.key : trimmed).toLowerCase()
  if (listArchive().some(x => [x.name, x.autoName, x.pane, x.session, x.key].some(v => v && v.toLowerCase() === want)))
    return null
  const m = (await foreignBoardLookup(self)).match(trimmed)
  if (m && 'error' in m) throw new Error(m.error)
  if (m) return { key: m.key, device: parseNodeKey(m.key)?.device ?? '' }
  throw new Error(`no session "${word}" on the board or in its archive`)
}

/**
 * otherMachineSession for `board schedule` (#1574): a session id this computer's files have entries of,
 * or that nothing can be said about now, stays this computer's, as before, with a note why.
 */
async function scheduledElsewhere(word: string, self: string): Promise<{ key: string } | null> {
  const id = word.trim()
  if (!UUID.test(id)) return otherMachineSession(word, self)
  if (listEntries().some(e => e.key === id) || listWatches().some(w => w.key === id)) return null
  return otherMachineSession(word, self).catch(err => {
    console.error(`note: ${err instanceof Error ? err.message : String(err)}`)
    return null
  })
}

/**
 * `board schedule --session` on a node for a session of another machine (#1574): its entries as the
 * master gives them to this computer's page, by the ids `board unschedule` takes here. The owner's, as the
 * page is: a session of this node reads its own entries only, as before (services/nodes/uplink.ts scheduleFrom).
 */
async function foreignSchedule(word: string, key: string): Promise<void> {
  if (await ownSession().catch(() => null))
    throw new Error(
      `"${word}" is a session of another machine: its entries are the owner's to read, on the board's page or in a terminal outside a session`,
    )
  const { boardCall, relayLine } = await import('./node-remote-cli.ts')
  const r = await boardCall(cfg.port, BOARD_SLICES_PATH, { ms: 10_000 })
  if (!r) throw new Error(NO_BOARD)
  const all = r.status === 200 && isRecord(r.body.slices) ? r.body.slices.schedules : null
  if (!Array.isArray(all)) {
    // A master before #1574 answers without them.
    const why =
      r.status === 200
        ? 'it runs an older version'
        : r.body.error === RELAY_ERRORS.offline
          ? 'it is not reachable from here now'
          : (relayLine(r) ?? `HTTP ${r.status}`)
    throw new Error(`the board's computer has not given its schedule: ${why}`)
  }
  const list = (all as ScheduleEntry[]).filter(
    e => isRecord(e) && e.key === key && typeof e.id === 'string' && typeof e.next === 'number',
  )
  if (!list.length) return console.log('nothing scheduled for this session')
  const now = Date.now()
  const { watchLine } = await import('./watch-cli.ts')
  for (const e of list) console.log(isWatch(e) ? watchLine(e, now, false, !e.off) : entryLine(e, now, false))
}

async function cancelAllRemoteSchedule(key: string, device: string): Promise<void> {
  const { boardCall, relayLine } = await import('./node-remote-cli.ts')
  const r = await boardCall(cfg.port, '/api/schedule', {
    ask: localFetch(cfg),
    method: 'POST',
    body: { op: 'cancel-all', key },
  })
  if (!r) throw new Error(NO_BOARD)
  const plain = relayLine(r)
  if (plain) throw new Error(plain)
  if (r.body.ok !== true) {
    const rawErr = typeof r.body.error === 'string' && r.body.error ? r.body.error : `HTTP ${r.status}`
    throw new Error(nodeErrorLine(rawErr, device))
  }
  const n = typeof r.body.removed === 'number' ? r.body.removed : 0
  console.log(`ok · removed ${n} ${n === 1 ? 'entry' : 'entries'}`)
}

/**
 * `board archive --session <id|name|pane>`: another session off the board, by the same rules as
 * the web board's "Archive" (free: no turn, no dialog, no text in its input box, no background
 * command; its profile one the board can tell, its registry read in that profile), its pane
 * closed right away rather than after the page's undo time. The user brings it back from the
 * board's archive. In English for agents, whatever language the board speaks.
 */
async function archiveViaBoard(key: string, fallbackName: string, device: string): Promise<void> {
  const { boardCall, relayLine } = await import('./node-remote-cli.ts')
  const r = await boardCall(cfg.port, '/api/archive', {
    ask: localFetch(cfg),
    method: 'POST',
    body: { op: 'archive', keys: [key], immediate: true, ...((await ownSession()) && { by: 'agent' }) },
    ms: 60_000,
  })
  if (!r) throw new Error(NO_BOARD)
  const plain = relayLine(r)
  if (plain) throw new Error(`${fallbackName} stays on the board: ${plain}`)
  const failed = Array.isArray(r.body.failed) ? r.body.failed.filter(isRecord) : []
  if (r.body.ok !== true || failed.length) {
    const f = failed[0]
    const who = typeof f?.name === 'string' && f.name ? f.name : fallbackName
    const rawErr = String(f?.error ?? r.body.error ?? `HTTP ${r.status}`)
    const msg = nodeErrorLine(rawErr, device)
    const lower = `${msg.charAt(0).toLowerCase()}${msg.slice(1)}`
    throw new Error(`${who} stays on the board: ${lower}`)
  }
  const doneList = Array.isArray(r.body.done) ? r.body.done.filter(isRecord) : []
  const d = doneList[0]
  const who = typeof d?.name === 'string' && d.name ? d.name : fallbackName
  const heldCount = typeof d?.held === 'number' ? d.held : 0
  const state = d?.closed === false || d?.closed === 0 ? 'its pane closes in a moment' : 'its pane is closed'
  if (d?.noReturn === true) {
    const dropped = heldCount ? ` · ${heldCount} schedule ${heldCount === 1 ? 'entry' : 'entries'} dropped` : ''
    console.log(
      `ok · closed ${who}: ${state}; it has no session id, so it cannot be brought back from the archive${dropped}`,
    )
    return
  }
  const held = heldCount ? ` · ${heldCount} schedule ${heldCount === 1 ? 'entry waits' : 'entries wait'} with it` : ''
  console.log(
    `ok · archived ${who}: ${state}; the user can bring it back from the board's archive (Archive on the toolbar)${held}`,
  )
}

async function archive(): Promise<void> {
  if (!target)
    throw new Error(
      'usage: board archive --session <id|name|pane>: the session to take off the board (one you started, or one the user asked you to)',
    )
  const trimmed = target.trim()
  const node = nodeConfig(cfg.node)
  if (node) {
    const at = parseNodeKey(trimmed)
    if (at && at.device !== node.id) {
      if (UUID.test(at.key) || at.key.startsWith('pane-')) return archiveViaBoard(trimmed, trimmed, at.device)
      const look = await foreignBoardLookup(node.id)
      const m = look.match(trimmed)
      if (m && 'error' in m) throw new Error(m.error)
      if (m) return archiveViaBoard(m.key, look.nameOf(m.key) ?? trimmed, parseNodeKey(m.key)?.device ?? at.device)
      throw new Error(`no session "${target}" on the board`)
    }
  }
  let localKey: string | undefined
  if (!node && masterNodes()) {
    const hit = await resolveMasterSession(target)
    if (hit.kind === 'remote') return archiveViaBoard(hit.key, hit.name, hit.device)
    if (hit.kind === 'local') localKey = hit.key
  }
  // Its helpers too: one with helpers at work stays, as on the web board.
  const [{ parseTo }, items] = await Promise.all([import('../core/agent-send.ts'), collect(deps, { helpers: true })])
  let found = localKey ? items.filter(i => i.key === localKey) : []
  if (!found.length) found = matchLocalItems(items, trimmed, node?.id ?? '', parseTo)
  if (found.length > 1)
    throw new Error(
      `"${target}" fits ${found.length} sessions on the board (${found.map(i => `${i.name} in ${i.pane}`).join(', ')}); give its session id or pane`,
    )
  // On a node (#798, #997), none of this computer's: another machine's session board-wide, through the master.
  if (!found.length && node) {
    const look = await foreignBoardLookup(node.id)
    const m = look.match(trimmed)
    if (m && 'error' in m) throw new Error(m.error)
    if (m) return archiveViaBoard(m.key, look.nameOf(m.key) ?? trimmed, parseNodeKey(m.key)?.device ?? '')
  }
  const item = found[0]
  if (!item) throw new Error(`no session "${target}" on the board`)
  const from = await ownSession()
  if (from?.key === item.key)
    throw new Error(
      'a session cannot archive itself: its turn is on while it asks. Tell the user it is done, or let the session that started it archive it',
    )
  const en = translator('en')
  const lower = (s: string): string => `${s.charAt(0).toLowerCase()}${s.slice(1)}`
  const r = await askArchive(deps, item, { by: 'agent', from, grace: 0, tr: en, explicit: true })
  if (!r.ok)
    throw new Error(`${item.name} stays on the board: ${lower(en(r.why, { name: item.name, why: r.detail ?? '' }))}`)
  // Closed here and now; a board's scheduler that gets to it first does the same.
  const { closed } = await closeDue(deps, { keys: [item.key] })
  const finished =
    closed > 0 ||
    !!getArchived(item.key) ||
    readArchiveLog(20).some(e => e.key === item.key && e.result === 'closed' && e.at >= r.record.archivedAt)
  if (!finished) {
    // Called off at the last moment: the session got to work, or herdr would not close it.
    const kept = readArchiveLog(20).find(e => e.key === item.key && e.result === 'kept')
    // The log says a profile's doubt in the board's language (the page reads it): told anew here.
    const detail =
      kept?.why === 'archive.why.profile'
        ? (profileDoubt(item, deps.profiles(), en) ?? kept.detail ?? '')
        : (kept?.detail ?? '')
    const why = kept ? en(kept.why ?? '', { why: detail }) : 'it is not in the archive'
    throw new Error(`${item.name} stays on the board: ${lower(why)}`)
  }
  const state = closed ? 'its pane is closed' : 'its pane closes in a moment'
  if (!item.session) {
    const dropped = r.held ? ` · ${r.held} schedule ${r.held === 1 ? 'entry' : 'entries'} dropped` : ''
    console.log(
      `ok · closed ${item.name}: ${state}; it has no session id, so it cannot be brought back from the archive${dropped}`,
    )
    return
  }
  const held = r.held ? ` · ${r.held} schedule ${r.held === 1 ? 'entry waits' : 'entries wait'} with it` : ''
  console.log(
    `ok · archived ${item.name}: ${state}; the user can bring it back from the board's archive (Archive on the toolbar)${held}`,
  )
}

/**
 * On a node (#798, #994, #997): the sessions of other machines as the master's `board agents --json`
 * lists them, asked once through the uplink (as `fromKey`, or as the owner when outside a session),
 * returning the master's id, a per-target matcher that preserves ambiguity errors, and view name lookup.
 * The master not answering is its own error, never "no session".
 */
async function foreignBoardLookup(
  self: string,
  fromKey?: string,
): Promise<{
  masterId: string
  match: (target: string) => { key: string } | { error: string } | null
  nameOf: (key: string) => string | null
}> {
  const key = fromKey ?? (await ownSession().catch(() => null))?.key ?? ''
  const [{ callBoard, callBoardAsOwner }, { boardCall, foreignMatch, foreignViewName }] = await Promise.all([
    import('./node-call.ts'),
    import('./node-remote-cli.ts'),
  ])
  const asked = "the board's computer could not be asked for other machines' sessions"
  const answer = key
    ? await callBoard(cfg.port)({
        cmd: 'agents',
        argv: ['--json'],
        session: key,
        lane: null,
        files: [],
      })
    : await callBoardAsOwner(cfg.port)({ cmd: 'agents', argv: ['--json'] })
  if (!answer) throw new Error(`${asked}: ${NO_BOARD}`)
  if (answer.state !== 'answered') throw new Error(`${asked}: it is not reachable from here now`)
  if (answer.code !== 0) throw new Error(`${asked}: ${answer.err.join('; ') || `exit ${answer.code}`}`)
  let views: unknown
  try {
    views = JSON.parse(answer.out.join('\n'))
  } catch {
    throw new Error(`${asked}: its answer could not be read`)
  }
  // The master's own sessions go by its id, which this node's payload carries (core/board-slices.ts).
  const relayed = (await boardCall(cfg.port, '/api/board', { ask: localFetch(cfg), ms: 5000 }))?.body.relayedDevices
  const masterId = isRecord(relayed) && typeof relayed.master === 'string' ? relayed.master : ''
  return {
    masterId,
    match: target => foreignMatch(views, target, self, masterId),
    nameOf: resolvedKey => foreignViewName(views, resolvedKey, masterId),
  }
}

/**
 * On a node (#798): the sessions of other machines as the master's `board agents --json` lists them,
 * asked once as this session through the uplink, as a lookup of a target by its id or name that
 * gives its key in this node's terms (`@<device>:<key>`), null when none fits. null instead of the
 * lookup when this is no session (the uplink asks as one). The master not answering is its own
 * error, never "no session".
 */
async function foreignLookup(self: string): Promise<((target: string) => string | null) | null> {
  const from = await ownSession().catch(() => null)
  if (!from?.key) return null
  const { match } = await foreignBoardLookup(self, from.key)
  return target => {
    const m = match(target)
    if (m && 'error' in m) throw new Error(m.error)
    return m?.key ?? null
  }
}

/**
 * On a node (#798): `targets` with each that no session of this computer answers to (by key,
 * session id, pane or name) and that has no device prefix yet named as another machine's session,
 * when one fits; the others as they came. The master is asked only when such a target is there.
 */
async function foreignTargetsUp(targets: readonly string[], self: string): Promise<string[]> {
  const { parseNodeKey } = await import('../core/node-key.ts')
  const items = await collect(deps)
  const here = (t: string): boolean => {
    const want = t.toLowerCase()
    return items.some(i => [i.key, i.session, i.pane, i.name, i.autoName].some(v => !!v && v.toLowerCase() === want))
  }
  const unknown = targets.filter(t => !parseNodeKey(t) && !here(t))
  if (!unknown.length) return [...targets]
  const look = await foreignLookup(self)
  if (!look) return [...targets]
  return targets.map(t => (unknown.includes(t) ? (look(t) ?? t) : t))
}

// What holds a session up, for `board sleep`'s lines.
const KEPT: Record<string, string> = {
  busy: 'working',
  dialog: 'a dialog waits for an answer',
  draft: 'unsent text in its input box',
  tasks: 'background tasks run',
  limit: 'waits for its usage limit',
  gone: 'another session is in its pane now',
}

/** Why a session stays up, naming the wake that puts sessions to sleep where it is the reason. */
function keptBy(o: SleepOutcome): string {
  if (o.why === 'refused') return `${wakeName()} refused: ${o.detail ?? ''}`
  if (o.why === 'notClaude') return `not a Claude session, and ${wakeName()} puts only those to sleep`
  return KEPT[o.why ?? ''] ?? o.detail ?? ''
}

/** One session's line: who, then asleep, or why it stays up. */
function sleepLine(o: SleepOutcome): string {
  const who = o.name ? `${o.name}${o.pane ? ` (${o.pane})` : ''}` : `"${o.target}"`
  const held = keptBy(o)
  if (o.result === 'asleep') return `${who}: asleep`
  if (o.result === 'already') return `${who}: asleep already`
  if (o.result === 'scheduled')
    return `${who}: ${held}; goes to sleep once it is free${o.again ? ' (asked before)' : ''} · cancel: board unschedule ${o.id}`
  if (o.why === 'unknown') return `${who}: no such session on the board`
  if (o.why === 'ambiguous')
    return o.detail?.includes('fits more than one session')
      ? o.detail
      : `${who}: fits several sessions (${o.detail}); give its session id or pane`
  return `${who}: kept up, ${held}`
}

async function printSleepResults(
  results: SleepOutcome[],
  { whenFree, self: withSelf, from }: { whenFree: boolean; self: boolean; from: SessionRef | null },
): Promise<void> {
  // A session two targets name counts once.
  const each = [...new Map(results.map(o => [o.key ?? o.target, o.result])).values()]
  const count = (result: SleepOutcome['result']): number => each.filter(r => r === result).length
  const kept = count('kept')
  const head = [
    `${count('asleep')} put to sleep`,
    count('already') && `${count('already')} asleep already`,
    count('scheduled') && `${count('scheduled')} once free`,
    kept && `${kept} kept up`,
  ]
  // Held for what passes: --when-free would have them sleep once it is over.
  const hint =
    !whenFree && results.some(o => o.result === 'kept' && ['busy', 'dialog', 'draft', 'tasks'].includes(o.why ?? ''))
      ? ' · with --when-free the busy ones go to sleep once they are free'
      : ''
  const note = count('scheduled') ? await schedulerNote() : ''
  const nudge = withSelf && from ? await caseNudge(from.key) : ''
  console.log([`ok · ${head.filter(Boolean).join(', ')}${hint}${note}${nudge}`, ...results.map(sleepLine)].join('\n'))
}

/**
 * `board sleep <id|name|pane>... [--when-free] [--self]`: several sessions put to sleep at once
 * (services/sleep.ts), for a session that coordinates others; a line for each. `--self` adds the
 * session running it, found as `board doing` finds it, always once it is free: it is in a turn
 * now. Refused at once without herdr-wake, which puts them to sleep. In English for agents,
 * whatever language the board speaks (but for what herdr-wake and the profile guard say).
 */
async function sleep(): Promise<void> {
  if (piSessionFile !== undefined) return adoptPi()
  let targets = [...words, ...(target ? [target] : [])]
  if (!targets.length && !self)
    throw new Error(
      'usage: board sleep <id|name|pane>... [--when-free] [--self]: the sessions to put to sleep (a name with spaces in quotes; --self: this one, once its turn is over)',
    )
  // On a node (#786, #798, #997), resolve each target board-wide; local-only keeps today's path.
  const node = nodeConfig(cfg.node)
  if (node && targets.length) {
    const [{ parseTo }, localItems] = await Promise.all([import('../core/agent-send.ts'), collect(deps)])
    const uniqueAsked = [...new Set(targets.map(s => s.trim()).filter(Boolean))]
    type NodeSleepHit =
      | { kind: 'local'; resolved: string }
      | { kind: 'foreign'; key: string }
      | { kind: 'ambiguous'; error: string }
      | { kind: 'none' }
    const hits = new Map<string, NodeSleepHit>()
    const unknown: string[] = []
    for (const t of uniqueAsked) {
      const at = parseNodeKey(t)
      if (at && at.device !== node.id) {
        if (UUID.test(at.key) || at.key.startsWith('pane-')) hits.set(t, { kind: 'foreign', key: t })
        else unknown.push(t)
        continue
      }
      const fits = matchLocalItems(localItems, t, node.id, parseTo)
      if (fits.length === 1 && fits[0]) hits.set(t, { kind: 'local', resolved: fits[0].key })
      else if (fits.length > 1) hits.set(t, { kind: 'local', resolved: at ? at.key : t })
      else unknown.push(t)
    }
    let masterId = ''
    if (unknown.length) {
      const look = await foreignBoardLookup(node.id)
      masterId = look.masterId
      for (const t of unknown) {
        const m = look.match(t)
        if (m && 'error' in m) hits.set(t, { kind: 'ambiguous', error: m.error })
        else if (m) hits.set(t, { kind: 'foreign', key: m.key })
        else hits.set(t, { kind: 'none' })
      }
    }
    const hasForeignOrAmbiguous = uniqueAsked.some(t => {
      const k = hits.get(t)?.kind
      return k === 'foreign' || k === 'ambiguous'
    })
    if (hasForeignOrAmbiguous) {
      const localEntries: { asked: string; resolved: string }[] = []
      const foreignKeys: string[] = []
      for (const t of uniqueAsked) {
        const hit = hits.get(t)
        if (hit?.kind === 'foreign') foreignKeys.push(hit.key)
        else if (hit?.kind === 'local') localEntries.push({ asked: t, resolved: hit.resolved })
        else if (hit?.kind === 'none') localEntries.push({ asked: t, resolved: t })
      }
      if (localEntries.length || self) {
        const up = await wakeAnswers(deps)
        if (!up.ok) throw new Error(`putting sessions to sleep needs ${wakeMissing(up)}; nothing was put to sleep`)
      }
      const from = await ownSession()
      if (self && !from)
        throw new Error(
          'board sleep --self is for the session running it, and this is none: run it from a Claude session in herdr; nothing was put to sleep',
        )
      const foreignByKey = new Map<string, SleepOutcome>()
      if (foreignKeys.length) {
        const dedupedForeign = [...new Set(foreignKeys)]
        const { boardCall, relayLine } = await import('./node-remote-cli.ts')
        const r = await boardCall(cfg.port, '/api/sleep', {
          ask: localFetch(cfg),
          method: 'POST',
          body: {
            targets: dedupedForeign,
            explicit: true,
            ...(whenFree && { whenFree: true }),
            ...(from && { by: 'agent' }),
          },
          ms: 60_000,
        })
        if (!r) throw new Error(NO_BOARD)
        const plain = relayLine(r)
        if (plain) throw new Error(`${plain}; nothing was put to sleep`)
        const got = (Array.isArray(r.body.results) ? r.body.results.filter(isRecord) : []) as unknown as SleepOutcome[]
        if (!got.length) throw new Error(`the board said ${r.status}${r.body.error ? `: ${String(r.body.error)}` : ''}`)
        for (const o of got) {
          const at = parseNodeKey(o.target) ?? (o.key ? parseNodeKey(o.key) : null)
          let fixed: SleepOutcome =
            o.why === 'error' && o.detail && at ? { ...o, detail: nodeErrorLine(o.detail, at.device) } : o
          if (fixed.id && !parseNodeKey(fixed.id) && masterId) {
            fixed = { ...fixed, id: nodeKey(masterId, fixed.id) }
          }
          if (o.key) foreignByKey.set(o.key, fixed)
          if (o.target) foreignByKey.set(o.target, fixed)
          if (masterId) {
            if (o.target && !parseNodeKey(o.target)) foreignByKey.set(nodeKey(masterId, o.target), fixed)
            if (o.key && !parseNodeKey(o.key)) foreignByKey.set(nodeKey(masterId, o.key), fixed)
          }
        }
        if (
          dedupedForeign.length === 1 &&
          got.length === 1 &&
          dedupedForeign[0] &&
          !foreignByKey.has(dedupedForeign[0])
        ) {
          const only = [...foreignByKey.values()][0]
          if (only) foreignByKey.set(dedupedForeign[0], only)
        }
      }
      let others = localEntries
      let me: Item[] = []
      if (self && from) {
        me = sessionsFor(localItems, from.key)
        if (!me.length)
          throw new Error(
            `board sleep --self: this session (${from.key}) is not on the board; nothing was put to sleep`,
          )
        others = localEntries.filter(({ resolved }) => {
          const fits = sessionsFor(localItems, resolved)
          return !(fits.length === 1 && me.some(m => m.key === fits[0]?.key))
        })
      }
      const localOutcomes = others.length
        ? await sleepMany(
            deps,
            localItems,
            others.map(e => e.resolved),
            { whenFree, by: 'agent', explicit: true, ...(from && { from }) },
          )
        : []
      const localByResolved = new Map(localOutcomes.map(o => [o.target, o]))
      const selfOutcomes =
        self && from ? await sleepMany(deps, localItems, [from.key], { whenFree: true, by: 'agent', self: true }) : []
      const results: SleepOutcome[] = [
        ...uniqueAsked.flatMap((t): SleepOutcome[] => {
          const hit = hits.get(t)
          if (hit?.kind === 'ambiguous') return [{ target: t, result: 'kept', why: 'ambiguous', detail: hit.error }]
          if (hit?.kind === 'foreign') {
            const bare = parseNodeKey(hit.key)
            const o =
              foreignByKey.get(hit.key) ??
              (masterId && bare?.device === masterId ? foreignByKey.get(bare.key) : undefined)
            return [o ? { ...o, target: t } : { target: t, result: 'kept', why: 'error', detail: 'no answer' }]
          }
          const resolved = hit?.kind === 'local' ? hit.resolved : t
          if (!others.some(e => e.resolved === resolved)) return []
          const o = localByResolved.get(resolved)
          return [o ? { ...o, target: t } : { target: t, result: 'kept', why: 'unknown' }]
        }),
        ...selfOutcomes,
      ]
      return printSleepResults(results, { whenFree, self, from })
    }
    targets = uniqueAsked.map(t => {
      if (sessionsFor(localItems, t).length) return t
      const h = hits.get(t)
      return h?.kind === 'local' ? h.resolved : t
    })
  }
  if (!node && masterNodes() && targets.length) {
    const asked = [...new Set(targets.map(s => s.trim()).filter(Boolean))]
    const matches = new Map<string, MasterHit>()
    for (const t of asked) matches.set(t, await matchMasterSession(t))
    const hasRemoteOrAmbiguous = asked.some(t => {
      const k = matches.get(t)?.kind
      return k === 'remote' || k === 'ambiguous'
    })
    if (hasRemoteOrAmbiguous) {
      const remoteKeyOf = new Map<string, string>()
      const localEntries: { asked: string; resolved: string }[] = []
      for (const t of asked) {
        const hit = matches.get(t)
        if (hit?.kind === 'remote') remoteKeyOf.set(t, hit.key)
        else if (hit?.kind === 'local') localEntries.push({ asked: t, resolved: hit.key })
        else if (hit?.kind === 'none') localEntries.push({ asked: t, resolved: t })
      }
      if (localEntries.length || self) {
        const up = await wakeAnswers(deps)
        if (!up.ok) throw new Error(`putting sessions to sleep needs ${wakeMissing(up)}; nothing was put to sleep`)
      }
      const from = await ownSession()
      if (self && !from)
        throw new Error(
          'board sleep --self is for the session running it, and this is none: run it from a Claude session in herdr; nothing was put to sleep',
        )
      const remoteByKey = new Map<string, SleepOutcome>()
      if (remoteKeyOf.size) {
        const remoteKeys = [...new Set(remoteKeyOf.values())]
        const { boardCall, relayLine } = await import('./node-remote-cli.ts')
        const r = await boardCall(cfg.port, '/api/sleep', {
          ask: localFetch(cfg),
          method: 'POST',
          body: {
            targets: remoteKeys,
            explicit: true,
            ...(whenFree && { whenFree: true }),
            ...(from && { by: 'agent' }),
          },
          ms: 60_000,
        })
        if (!r) throw new Error(NO_BOARD)
        const plain = relayLine(r)
        if (plain) throw new Error(`${plain}; nothing was put to sleep`)
        const got = (Array.isArray(r.body.results) ? r.body.results.filter(isRecord) : []) as unknown as SleepOutcome[]
        if (!got.length) throw new Error(`the board said ${r.status}${r.body.error ? `: ${String(r.body.error)}` : ''}`)
        for (const o of got) {
          const at = parseNodeKey(o.target)
          const fixed: SleepOutcome =
            o.why === 'error' && o.detail && at ? { ...o, detail: nodeErrorLine(o.detail, at.device) } : o
          remoteByKey.set(o.key ?? o.target, fixed)
        }
      }
      const items = localEntries.length || self ? await collect(deps) : []
      let others = localEntries
      let me: Item[] = []
      if (self && from) {
        me = sessionsFor(items, from.key)
        if (!me.length)
          throw new Error(
            `board sleep --self: this session (${from.key}) is not on the board; nothing was put to sleep`,
          )
        others = localEntries.filter(({ resolved }) => {
          const fits = sessionsFor(items, resolved)
          return !(fits.length === 1 && me.some(m => m.key === fits[0]?.key))
        })
      }
      const localOutcomes = others.length
        ? await sleepMany(
            deps,
            items,
            others.map(e => e.resolved),
            { whenFree, by: 'agent', explicit: true, ...(from && { from }) },
          )
        : []
      const localByResolved = new Map(localOutcomes.map(o => [o.target, o]))
      const selfOutcomes =
        self && from ? await sleepMany(deps, items, [from.key], { whenFree: true, by: 'agent', self: true }) : []
      const results: SleepOutcome[] = [
        ...asked.flatMap((t): SleepOutcome[] => {
          const hit = matches.get(t)
          if (hit?.kind === 'ambiguous') return [{ target: t, result: 'kept', why: 'ambiguous', detail: hit.error }]
          if (hit?.kind === 'remote') {
            const o = remoteByKey.get(hit.key)
            return [o ? { ...o, target: t } : { target: t, result: 'kept', why: 'error', detail: 'no answer' }]
          }
          const resolved = hit?.kind === 'local' ? hit.key : t
          if (!others.some(e => e.resolved === resolved)) return []
          const o = localByResolved.get(resolved)
          return [o ? { ...o, target: t } : { target: t, result: 'kept', why: 'unknown' }]
        }),
        ...selfOutcomes,
      ]
      return printSleepResults(results, { whenFree, self, from })
    }
    targets = targets.map(t => {
      const hit = matches.get(t.trim())
      return hit?.kind === 'local' ? hit.key : t
    })
  }
  const up = await wakeAnswers(deps)
  if (!up.ok) throw new Error(`putting sessions to sleep needs ${wakeMissing(up)}; nothing was put to sleep`)
  const from = await ownSession()
  if (self && !from)
    throw new Error(
      'board sleep --self is for the session running it, and this is none: run it from a Claude session in herdr; nothing was put to sleep',
    )
  const items = await collect(deps)
  if (targets.length) {
    const { parseTo } = await import('../core/agent-send.ts')
    const selfId = node?.id ?? masterNodes()?.id ?? ''
    targets = targets.map(t => {
      if (sessionsFor(items, t).length) return t
      const fits = matchLocalItems(items, t, selfId, parseTo)
      return fits.length === 1 && fits[0] ? fits[0].key : t
    })
  }
  let others = targets
  if (self && from) {
    const me = sessionsFor(items, from.key)
    if (!me.length)
      throw new Error(`board sleep --self: this session (${from.key}) is not on the board; nothing was put to sleep`)
    // A target that names it too goes with --self, once it is free, not as one more line.
    others = targets.filter(t => {
      const fits = sessionsFor(items, t)
      return !(fits.length === 1 && me.some(m => m.key === fits[0]?.key))
    })
  }
  const results = [
    ...(others.length
      ? await sleepMany(deps, items, others, { whenFree, by: 'agent', explicit: true, ...(from && { from }) })
      : []),
    // Itself last, so the others go first; its entry is its own, set by no other session.
    ...(self && from ? await sleepMany(deps, items, [from.key], { whenFree: true, by: 'agent', self: true }) : []),
  ]
  return printSleepResults(results, { whenFree, self, from })
}

/** One session's line for `board move`: who, then moved, moved once free, or refused and why. */
function moveLine(o: MoveOutcome, profile: string): string {
  const who = o.name ? `${o.name}${o.pane ? ` (${o.pane})` : ''}` : `"${o.target}"`
  if (o.result === 'moved') return `${who}: moved to ${profile}${o.notes?.length ? ` · ${o.notes.join(' · ')}` : ''}`
  const s = o.sleep
  if (o.result === 'scheduled' && s)
    return `${who}: ${keptBy(s)}; goes to sleep once it is free, then moves to ${profile}${s.again ? ' (asked before)' : ''} · cancel: board unschedule ${s.id}`
  if (!s) return `${who}: refused, ${o.why ?? ''}`
  // Held for what passes: put to sleep by hand, or moved once it is free.
  const passes = ['busy', 'dialog', 'draft', 'tasks'].includes(s.why ?? '')
  const hint = passes ? `; put it to sleep first (board sleep ${o.key ?? o.target}), or add --when-free` : ''
  return `${who}: refused, ${keptBy(s)}${hint}`
}

/** What a device move would take, `--dry-run`: where it would run, the changes that would go with it. */
function planLines(o: Record<string, unknown>, where: string): string {
  const who = typeof o.name === 'string' && o.name ? o.name : `"${String(o.target)}"`
  const p = isRecord(o.plan) ? o.plan : null
  if (o.result !== 'plan' || !p) return `${who}: would be refused, ${String(o.why ?? '')}`
  const kb = (n: unknown): string => `${Math.max(1, Math.round(Number(n) / 1024))} KB`
  const changes = (Array.isArray(p.changes) ? p.changes : []).filter(isRecord)
  const deleted = Array.isArray(p.deleted) ? p.deleted.map(String) : []
  const entries = typeof p.entries === 'number' && p.entries > 0 ? p.entries : 0
  const watches = typeof p.watches === 'number' && p.watches > 0 ? p.watches : 0
  const schedParts: string[] = []
  if (entries > 0) schedParts.push(`${entries} schedule entr${entries === 1 ? 'y' : 'ies'}`)
  if (watches > 0) schedParts.push(`${watches} watch${watches === 1 ? '' : 'es'}`)
  const sched = schedParts.length ? `; ${schedParts.join(', ')}` : ''
  return [
    `${who}: would move to ${where}, into ${String(p.cwd)} (${String(p.address)} at ${String(p.branch)}); ${String(p.files)} file(s) of its own, ${kb(p.bytes)}${sched}`,
    changes.length || deleted.length
      ? `  with ${changes.length + deleted.length} uncommitted change(s):`
      : '  nothing uncommitted goes with it',
    ...changes.map(c => `    ${String(c.path)} (${kb(c.size)})`),
    ...deleted.map(d => `    ${d} (deleted)`),
  ].join('\n')
}

/**
 * `board move <id|name|pane>... --device <id|local>` (#616): the sessions moved to another device by
 * the running board, which must be the master (services/nodes/move-device.ts); a line for each. A
 * session at work is refused, never waited for: its conversation must be whole before it is copied.
 */
async function moveDevice(
  targets: string[],
  device: string,
  dryRun: boolean,
  nodeId: string | null = null,
  asJson = false,
  askedMap?: ReadonlyMap<string, string>,
  preRefused: readonly Record<string, unknown>[] = [],
): Promise<void> {
  if (whenFree)
    throw new Error(
      '--when-free is for a move to another profile; a move to another device takes a session that is free',
    )
  const where = device === 'local' ? 'this computer' : device
  if (!targets.length && preRefused.length) {
    if (asJson) return console.log(JSON.stringify({ ok: true, results: preRefused }))
    const lines = preRefused.map(o => {
      const who = typeof o.name === 'string' && o.name ? o.name : `"${String(o.target)}"`
      return `${who}: refused, ${String(o.why ?? '')}`
    })
    return console.log([`ok · 0 moved to ${where}, ${preRefused.length} refused`, ...lines].join('\n'))
  }
  const webPort = Number(cfg.port) || 12422
  const remoteCli = nodeId !== null ? await import('./node-remote-cli.ts') : null
  let refs: ReturnType<NonNullable<typeof remoteCli>['snapshotMoveTargets']> = []
  if (remoteCli && !dryRun) {
    const before = await remoteCli.boardCall(webPort, '/api/board', { ask: localFetch(cfg), ms: 5000 })
    refs = remoteCli.snapshotMoveTargets(
      targets,
      before?.status === 200 ? remoteCli.boardItemsOf(before.body.items) : [],
    )
  }
  let res: Response
  try {
    res = await localFetch(cfg)(`http://127.0.0.1:${webPort}/api/move`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-board': '1' },
      body: JSON.stringify({ targets, device, ...(dryRun && { dryRun: true }) }),
      // Each session's files cross the link and its start is waited for: minutes, not seconds.
      signal: AbortSignal.timeout(30 * 60_000),
      // Bun's own limit, 5 minutes without a byte, would end it while the board still works (#1521).
      timeout: false,
    } as RequestInit)
  } catch {
    throw new Error(NO_BOARD)
  }
  const r: unknown = await res.json().catch(() => null)
  const restoreAsked = (o: Record<string, unknown>): Record<string, unknown> => {
    const t = typeof o.target === 'string' ? askedMap?.get(o.target) : undefined
    return t ? { ...o, target: t } : o
  }
  if (!res.ok || !isRecord(r) || !Array.isArray(r.results)) {
    if (remoteCli && isRecord(r) && r.error === RELAY_ERRORS.unknown) {
      if (dryRun) {
        throw new Error('the link to the master went before the dry-run answer came back: nothing was moved; try again')
      }
      const verifyDevice = nodeId && device === nodeId ? 'local' : device
      const verified = await remoteCli.verifyDeviceMoveOnNode({
        port: webPort,
        refs,
        device: verifyDevice,
        ask: localFetch(cfg),
      })
      if (!verified.reachable) {
        throw new Error(
          `the relay answer was lost and the master could not be reached to check whether the move to ${where} went through`,
        )
      }
      const place = (d: string | undefined): string => (d === 'local' ? 'this computer' : (d ?? 'its source'))
      if (asJson) {
        const jsonResults = [
          ...preRefused,
          ...verified.outcomes.map(o => {
            const targetName = askedMap?.get(o.target) ?? o.target
            if (o.status === 'moved') {
              const notes = ['relay answer lost', ...(o.oldCardStays ? [`old card still on ${place(o.stillOn)}`] : [])]
              return {
                target: targetName,
                ...(o.name && { name: o.name }),
                result: 'moved',
                ...(o.newKey && { newKey: o.newKey }),
                notes,
              }
            }
            return {
              target: targetName,
              ...(o.name && { name: o.name }),
              result: 'refused',
              why:
                o.status === 'not-moved'
                  ? `not moved (still on ${place(o.stillOn)}; relay answer was lost)`
                  : `outcome unknown (not found on ${where} or its source; relay answer was lost)`,
            }
          }),
        ]
        const moved = verified.outcomes.filter(o => o.status === 'moved').length
        const notMoved = verified.outcomes.length - moved + preRefused.length
        console.log(JSON.stringify({ ok: notMoved === 0 && moved > 0, results: jsonResults }))
        if (!(notMoved === 0 && moved > 0)) process.exitCode = 1
        return
      }
      const lines = [
        ...preRefused.map(o => {
          const who = typeof o.name === 'string' && o.name ? o.name : `"${String(o.target)}"`
          return `${who}: refused, ${String(o.why ?? '')}`
        }),
        ...verified.outcomes.map(o => {
          const targetName = askedMap?.get(o.target) ?? o.target
          const who = o.name ? o.name : `"${targetName}"`
          if (o.status === 'moved') {
            const extra = o.oldCardStays ? ` · old card still on ${place(o.stillOn)}` : ''
            return `${who}: moved to ${where}${o.newKey ? ` (${o.newKey})` : ''} · relay answer lost; verified on ${where}${extra}`
          }
          if (o.status === 'not-moved') {
            return `${who}: not moved (still on ${place(o.stillOn)}; relay answer was lost)`
          }
          return `${who}: outcome unknown (not found on ${where} or its source; relay answer was lost)`
        }),
      ]
      const moved = verified.outcomes.filter(o => o.status === 'moved').length
      const notMoved = verified.outcomes.length - moved + preRefused.length
      if (notMoved === 0 && moved > 0) {
        console.log([`ok · ${moved} moved to ${where}`, ...lines].join('\n'))
        return
      }
      if (moved === 0) throw new Error(lines.join('\n'))
      console.log([`partial · ${moved} moved to ${where}, ${notMoved} not moved`, ...lines].join('\n'))
      process.exitCode = 1
      return
    }
    if (remoteCli && isRecord(r)) {
      const plain = remoteCli.relayLine({ status: res.status, body: r })
      if (plain) throw new Error(plain)
    }
    throw new Error(`the board said ${res.status}${isRecord(r) && r.error ? `: ${String(r.error)}` : ''}`)
  }
  const results = [...preRefused, ...r.results.filter(isRecord).map(restoreAsked)]
  if (asJson) return console.log(JSON.stringify({ ok: true, results }))
  const moved = results.filter(o => o.result === 'moved').length
  if (dryRun) return console.log(results.map(o => planLines(o, where)).join('\n'))
  const lines = results.map(o => {
    const who = typeof o.name === 'string' && o.name ? o.name : `"${String(o.target)}"`
    const notes = Array.isArray(o.notes) && o.notes.length ? ` · ${o.notes.map(String).join(' · ')}` : ''
    return o.result === 'moved'
      ? `${who}: moved to ${where}${o.newKey ? ` (${String(o.newKey)})` : ''}${notes}`
      : `${who}: refused, ${String(o.why ?? '')}`
  })
  const refused = results.length - moved
  console.log([`ok · ${moved} moved to ${where}${refused ? `, ${refused} refused` : ''}`, ...lines].join('\n'))
}

/**
 * `board move <id|name|pane>... --profile <id> [--when-free]` (#250): the sessions moved to another
 * Claude profile, keeping their conversation (services/move.ts); a line for each. In English for
 * agents, whatever language the board speaks.
 */
async function printMoveResults(results: MoveOutcome[], profile: string, asJson = false): Promise<void> {
  if (asJson) return console.log(JSON.stringify({ ok: true, results }))
  const count = (result: MoveOutcome['result']): number => results.filter(o => o.result === result).length
  const head = [
    `${count('moved')} moved to ${profile}`,
    count('scheduled') && `${count('scheduled')} once free`,
    count('refused') && `${count('refused')} refused`,
  ]
  const note = count('scheduled') ? await schedulerNote() : ''
  console.log([`ok · ${head.filter(Boolean).join(', ')}${note}`, ...results.map(o => moveLine(o, profile))].join('\n'))
}

type LocalMoveMatch = { kind: 'local'; resolved: string } | { kind: 'ambiguous'; error: string }

function matchLocalMoveTarget(
  items: readonly Item[],
  rawTarget: string,
  selfId: string,
  parseToFn: (s: string) => { to: string; ref: string },
): LocalMoveMatch | null {
  const trimmed = rawTarget.trim()
  if (!trimmed) return null
  const at = parseNodeKey(trimmed)
  if (at && at.device !== selfId) return null
  const unwrapped = at ? at.key : trimmed
  const fits = sessionsFor(items, unwrapped)
  if (fits.length === 1 && fits[0]) return { kind: 'local', resolved: fits[0].key }
  if (fits.length > 1) return { kind: 'local', resolved: unwrapped }
  const { to, ref } = parseToFn(unwrapped)
  if (to) {
    const wanted = cleanName(to).toLowerCase()
    const byName = items.filter(i =>
      [i.name, i.autoName].some(n => !!n && (n.toLowerCase() === to || cleanName(n).toLowerCase() === wanted)),
    )
    if (ref.length >= 8) {
      const byRef = byName.filter(i => (i.session ?? i.key).toLowerCase().startsWith(ref))
      if (byRef.length === 1 && byRef[0]) return { kind: 'local', resolved: byRef[0].key }
      if (byRef.length > 1) {
        const several = byRef.map(i => `${i.name} in ${i.pane ?? '?'}`).join(', ')
        return { kind: 'ambiguous', error: `fits several sessions (${several}); give its session id or pane` }
      }
      // Do not fall back to byName when a ref was given, so a remote session with that ref can still match.
      return null
    }
    if (byName.length === 1 && byName[0]) return { kind: 'local', resolved: byName[0].key }
    if (byName.length > 1) return { kind: 'local', resolved: unwrapped }
  }
  return null
}

/**
 * A conversation moved into a closed profile (#1642) goes there whole, and that account gets all
 * that is already in it: from a terminal it takes `--into-closed`, as the page asks before.
 */
function warnIntoClosed(): void {
  const flag = cmd === 'move' ? '--profile' : cmd === 'handoff' || cmd === 'switch' ? '--to' : null
  if (!flag || !hasClosedProfile(readProfilesConfig())) return
  const at = words.findIndex(w => w === flag || w.startsWith(`${flag}=`))
  const word = at < 0 ? '' : words[at] === flag ? (words[at + 1] ?? '') : (words[at]?.slice(flag.length + 1) ?? '')
  const id = (cmd === 'move' ? word : (/^claude:(.*)$/i.exec(word)?.[1] ?? '')).trim().toLowerCase()
  const into = loadProfiles().find(p => p.closed === true && [p.id, p.title].some(v => v.toLowerCase() === id))
  if (into)
    throw new Error(
      `board ${cmd}: "${into.title}" is a closed profile: the whole conversation goes there, with everything already in it. Add --into-closed to do it.`,
    )
}

async function move(): Promise<void> {
  const asJsonFlag = flagWords.includes('--json')
  try {
    const asked = parseMoveAny([...rest, ...(target ? [target] : [])])
    const asJson = asked.json === true
    const node = nodeConfig(cfg.node)
    if (asked.device !== undefined) {
      let targets = asked.targets
      const askedMap = new Map<string, string>()
      const preRefused: Record<string, unknown>[] = []
      if (node) {
        const [{ parseTo }, localItems] = await Promise.all([import('../core/agent-send.ts'), collect(deps)])
        const uniqueAsked = [...new Set(asked.targets.map(s => s.trim()).filter(Boolean))]
        const resolved = new Map<string, string>()
        const unknown: string[] = []
        for (const t of uniqueAsked) {
          const at = parseNodeKey(t)
          if (at && at.device !== node.id) {
            resolved.set(t, t)
            continue
          }
          const localHit = matchLocalMoveTarget(localItems, t, node.id, parseTo)
          if (localHit?.kind === 'local') resolved.set(t, localHit.resolved)
          else if (localHit?.kind === 'ambiguous')
            preRefused.push({ target: t, result: 'refused', why: localHit.error })
          else unknown.push(t)
        }
        if (unknown.length) {
          const look = await foreignBoardLookup(node.id)
          for (const t of unknown) {
            const m = look.match(t)
            if (m && 'error' in m) preRefused.push({ target: t, result: 'refused', why: m.error })
            else if (m) {
              resolved.set(t, m.key)
              if (m.key !== t) askedMap.set(m.key, t)
            } else resolved.set(t, t)
          }
        }
        targets = uniqueAsked.flatMap(t => {
          const r = resolved.get(t)
          return r !== undefined ? [r] : []
        })
      } else if (masterNodes()) {
        targets = await Promise.all(
          asked.targets.map(async t => {
            const hit = await matchMasterSession(t)
            if (hit.kind === 'local' || hit.kind === 'remote') {
              if (hit.key !== t) askedMap.set(hit.key, t)
              return hit.key
            }
            return t
          }),
        )
      }
      return await moveDevice(targets, asked.device, asked.dryRun, node?.id ?? null, asJson, askedMap, preRefused)
    }
    let { targets } = asked
    const { profile } = asked
    if (node) {
      const [{ parseTo }, localItems] = await Promise.all([import('../core/agent-send.ts'), collect(deps)])
      const uniqueAsked = [...new Set(targets.map(s => s.trim()).filter(Boolean))]
      type NodeHit =
        | { kind: 'local'; resolved: string }
        | { kind: 'foreign'; key: string }
        | { kind: 'ambiguous'; error: string }
        | { kind: 'none' }
      const hits = new Map<string, NodeHit>()
      const unknown: string[] = []
      for (const t of uniqueAsked) {
        const at = parseNodeKey(t)
        if (at && at.device !== node.id) {
          hits.set(t, { kind: 'foreign', key: t })
          continue
        }
        const localHit = matchLocalMoveTarget(localItems, t, node.id, parseTo)
        if (localHit) hits.set(t, localHit)
        else unknown.push(t)
      }
      let masterId = ''
      if (unknown.length) {
        const look = await foreignBoardLookup(node.id)
        masterId = look.masterId
        for (const t of unknown) {
          const m = look.match(t)
          if (m && 'error' in m) hits.set(t, { kind: 'ambiguous', error: m.error })
          else if (m) hits.set(t, { kind: 'foreign', key: m.key })
          else hits.set(t, { kind: 'none' })
        }
      }
      const needsRelayOrRefusal = uniqueAsked.some(t => {
        const k = hits.get(t)?.kind
        return k === 'foreign' || k === 'ambiguous'
      })
      if (needsRelayOrRefusal) {
        const foreignKeys = [
          ...new Set(
            uniqueAsked.flatMap(t => {
              const h = hits.get(t)
              return h?.kind === 'foreign' ? [h.key] : []
            }),
          ),
        ]
        const foreignByKey = new Map<string, MoveOutcome>()
        if (foreignKeys.length) {
          const { boardCall, relayLine } = await import('./node-remote-cli.ts')
          const r = await boardCall(cfg.port, '/api/move', {
            ask: localFetch(cfg),
            method: 'POST',
            body: { targets: foreignKeys, profile, ...(whenFree && { whenFree: true }) },
            ms: 30 * 60_000,
          })
          if (!r) throw new Error(NO_BOARD)
          const plain = relayLine(r)
          if (r.body.error === RELAY_ERRORS.unknown) {
            throw new Error(
              `${plain ?? 'the link to the master went before its answer came back'}; the session may have moved to ${profile}, check with board agents`,
            )
          }
          if (plain) throw new Error(`${plain}; nothing was moved`)
          const got = (Array.isArray(r.body.results) ? r.body.results.filter(isRecord) : []) as unknown as MoveOutcome[]
          if (!got.length)
            throw new Error(`the board said ${r.status}${r.body.error ? `: ${String(r.body.error)}` : ''}`)
          for (const o of got) {
            const at = parseNodeKey(o.target) ?? (o.key ? parseNodeKey(o.key) : null)
            const fixed: MoveOutcome = o.why && at ? { ...o, why: nodeErrorLine(o.why, at.device) } : o
            if (o.key) foreignByKey.set(o.key, fixed)
            if (o.target) foreignByKey.set(o.target, fixed)
            if (masterId) {
              if (o.target && !parseNodeKey(o.target)) foreignByKey.set(nodeKey(masterId, o.target), fixed)
              if (o.key && !parseNodeKey(o.key)) foreignByKey.set(nodeKey(masterId, o.key), fixed)
            }
          }
        }
        const localEntries = uniqueAsked.flatMap(t => {
          const h = hits.get(t)
          return h?.kind === 'local' ? [{ asked: t, resolved: h.resolved }] : []
        })
        const from = localEntries.length ? await ownSession() : null
        const localOutcomes = localEntries.length
          ? await moveMany(
              deps,
              localItems,
              localEntries.map(e => e.resolved),
              { profile, whenFree, by: 'agent', ...(from && { from }) },
            )
          : []
        const localByResolved = new Map(localOutcomes.map(o => [o.target, o]))
        const results: MoveOutcome[] = uniqueAsked.map((t): MoveOutcome => {
          const hit = hits.get(t)
          if (hit?.kind === 'ambiguous') return { target: t, result: 'refused', why: hit.error }
          if (hit?.kind === 'foreign') {
            const bare = parseNodeKey(hit.key)
            const o =
              foreignByKey.get(hit.key) ??
              (masterId && bare?.device === masterId ? foreignByKey.get(bare.key) : undefined)
            return o ? { ...o, target: t } : { target: t, result: 'refused', why: 'no answer' }
          }
          if (hit?.kind === 'local') {
            const o = localByResolved.get(hit.resolved)
            return o ? { ...o, target: t } : { target: t, result: 'refused', why: 'no such session on the board' }
          }
          return { target: t, result: 'refused', why: 'no such session on the board' }
        })
        return await printMoveResults(results, profile, asJson)
      }
      // Every target is local (or none anywhere): keep today's local path with no master call.
      const localTargets = uniqueAsked.map(t => {
        const h = hits.get(t)
        return h?.kind === 'local' ? h.resolved : t
      })
      const from = await ownSession()
      const results = await moveMany(deps, localItems, localTargets, {
        profile,
        whenFree,
        by: 'agent',
        ...(from && { from }),
      })
      const localByResolved = new Map(results.map(o => [o.target, o]))
      const mapped: MoveOutcome[] = uniqueAsked.map(t => {
        const h = hits.get(t)
        const resolved = h?.kind === 'local' ? h.resolved : t
        const o = localByResolved.get(resolved)
        return o ? { ...o, target: t } : { target: t, result: 'refused', why: 'no such session on the board' }
      })
      return await printMoveResults(mapped, profile, asJson)
    }
    if (!node && masterNodes()) {
      const uniqueAsked = [...new Set(targets.map(s => s.trim()).filter(Boolean))]
      const matches = new Map<string, MasterHit>()
      for (const t of uniqueAsked) matches.set(t, await matchMasterSession(t))
      const hasRemoteOrAmbiguous = uniqueAsked.some(t => {
        const k = matches.get(t)?.kind
        return k === 'remote' || k === 'ambiguous'
      })
      if (hasRemoteOrAmbiguous) {
        const remoteKeyOf = new Map<string, string>()
        const localEntries: { asked: string; resolved: string }[] = []
        for (const t of uniqueAsked) {
          const hit = matches.get(t)
          if (hit?.kind === 'remote') remoteKeyOf.set(t, hit.key)
          else if (hit?.kind === 'local') localEntries.push({ asked: t, resolved: hit.key })
          else if (hit?.kind === 'none') localEntries.push({ asked: t, resolved: t })
        }
        const remoteByKey = new Map<string, MoveOutcome>()
        if (remoteKeyOf.size) {
          const remoteKeys = [...new Set(remoteKeyOf.values())]
          const { boardCall, relayLine } = await import('./node-remote-cli.ts')
          const r = await boardCall(cfg.port, '/api/move', {
            ask: localFetch(cfg),
            method: 'POST',
            body: { targets: remoteKeys, profile, ...(whenFree && { whenFree: true }) },
            ms: 5 * 60_000,
          })
          if (!r) throw new Error(NO_BOARD)
          const plain = relayLine(r)
          if (r.body.error === RELAY_ERRORS.unknown) {
            throw new Error(
              `${plain ?? 'the link to the master went before its answer came back'}; the session may have moved to ${profile}, check with board agents`,
            )
          }
          if (plain) throw new Error(`${plain}; nothing was moved`)
          const got = (Array.isArray(r.body.results) ? r.body.results.filter(isRecord) : []) as unknown as MoveOutcome[]
          if (!got.length)
            throw new Error(`the board said ${r.status}${r.body.error ? `: ${String(r.body.error)}` : ''}`)
          for (const o of got) {
            const at = parseNodeKey(o.target)
            const fixed: MoveOutcome = o.why && at ? { ...o, why: nodeErrorLine(o.why, at.device) } : o
            remoteByKey.set(o.key ?? o.target, fixed)
          }
        }
        const from = localEntries.length ? await ownSession() : null
        const items = localEntries.length ? await collect(deps) : []
        const localOutcomes = localEntries.length
          ? await moveMany(
              deps,
              items,
              localEntries.map(e => e.resolved),
              { profile, whenFree, by: 'agent', ...(from && { from }) },
            )
          : []
        const localByResolved = new Map(localOutcomes.map(o => [o.target, o]))
        const results: MoveOutcome[] = uniqueAsked.map((t): MoveOutcome => {
          const hit = matches.get(t)
          if (hit?.kind === 'ambiguous') return { target: t, result: 'refused', why: hit.error }
          if (hit?.kind === 'remote') {
            const o = remoteByKey.get(hit.key)
            return o ? { ...o, target: t } : { target: t, result: 'refused', why: 'no answer' }
          }
          const resolved = hit?.kind === 'local' ? hit.key : t
          const o = localByResolved.get(resolved)
          return o ? { ...o, target: t } : { target: t, result: 'refused', why: 'no such session on the board' }
        })
        return await printMoveResults(results, profile, asJson)
      }
      targets = targets.map(t => {
        const hit = matches.get(t.trim())
        return hit?.kind === 'local' ? hit.key : t
      })
    }
    const from = await ownSession()
    const items = await collect(deps)
    const results = await moveMany(deps, items, targets, { profile, whenFree, by: 'agent', ...(from && { from }) })
    return await printMoveResults(results, profile, asJson)
  } catch (err) {
    if (asJsonFlag) {
      console.log(JSON.stringify({ ok: false, error: messageOf(err) }))
      process.exitCode = 1
      return
    }
    throw err
  }
}

/**
 * `board sleep <pane> --pi-session <file>` (#178): a pane at its shell where a pi session was
 * stopped by hand, taken by the board's wake as that session asleep there: its card shows it
 * sleeping and wakes it, as if wake had put it to sleep. Only through the board's own wake.
 */
async function adoptPi(): Promise<void> {
  const pane = words[0] ?? ''
  const file = piSessionFile ?? ''
  if (words.length !== 1 || !pane || !isPiSessionFile(file))
    throw new Error(
      'usage: board sleep <pane> --pi-session <pi session file>: the pane, a shell now, and the file of the pi session that ran in it',
    )
  if (currentWakeMode(cfg).kind !== 'new')
    throw new Error(
      `taking a pi session as asleep needs the board's own wake, and ${wakeName()} answers here; nothing was done`,
    )
  const up = await wakeAnswers(deps)
  if (!up.ok) throw new Error(`taking a pi session as asleep needs ${wakeMissing(up)}; nothing was done`)
  const port = wakeConfig(cfg.wake).port
  const res = await localFetch(cfg)(`http://127.0.0.1:${port}/sleep`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ target: pane, piSession: file }),
    signal: AbortSignal.timeout(30_000),
  })
  const body: unknown = await res.json().catch(() => null)
  if (!isRecord(body) || body.ok !== true)
    throw new Error(
      `${pane} stays as it is: ${String((isRecord(body) && body.error) || `wake answered ${res.status}`)}`,
    )
  console.log(
    `ok · ${String(body.name)} (pi) is asleep in ${pane}${body.already ? ' already' : ''}: its card shows it sleeping; Wake, a message or a reminder wakes it`,
  )
}

/**
 * `board remote [on | off | pwa on|off | owner-admin on|off | approve <id> | deny <id> | revoke <id> | desk <id> [off]]`: the remote mode
 * (core/remote.ts). On and off edit config.json (off takes back `tailscale serve` too); `pwa`
 * sets serve up for the board in a phone's browser (core/pwa.ts) and shows its address and QR
 * code; `owner-admin` allows the owner's own strong login to use admin panels over remote listeners
 * on a headless master (#694); the rest goes through the running board, which holds the requests to pair. `desk` marks a
 * paired device as the owner's desk (RemoteDevice.desk), `desk <id> off` takes it back. Without an
 * argument: where it listens, who waits, who is paired.
 */
async function remote(): Promise<void> {
  const [op = 'status', id = ''] = words
  const usage =
    'usage: board remote [on | off | pwa on|off | owner-admin on|off | approve <id> | deny <id> | revoke <id> | desk <id> [off]]'
  const webPort = Number(cfg.port) || 12422
  if (op === 'owner-admin') {
    if (id !== 'on' && id !== 'off') throw new Error(usage)
    const r = setRemoteOwnerAdmin(id === 'on')
    if (!r.ok) throw new Error(r.error)
    return console.log(id === 'on' ? 'ok · owner-admin on' : 'ok · owner-admin off')
  }
  if (op === 'pwa') {
    const { pwaOff, pwaOn } = await import('../services/pwa.ts')
    if (id === 'off') {
      const r = await pwaOff(cfg, webPort)
      if (!r.ok) throw new Error(r.error)
      return console.log("ok · the board in a phone's browser is off; tailscale serve no longer forwards to it")
    }
    if (id !== 'on') throw new Error(usage)
    const r = await pwaOn(cfg, webPort)
    if (!r.ok) throw new Error(r.error)
    const { qrMatrix, qrText } = await import('../core/qr.ts')
    console.log(`ok · on a phone with Tailscale, open ${r.url}`)
    console.log(qrText(qrMatrix(r.url)))
    return console.log('Approve the phone in Settings → Phones… on the web board, or with `board remote approve <id>`.')
  }
  if (op === 'on' || op === 'off') {
    let r: { ok: true } | { ok: false; error: string }
    if (op === 'on') r = setRemoteOn(true)
    else r = await (await import('../services/pwa.ts')).remoteOff(cfg, webPort)
    if (!r.ok) throw new Error(r.error)
    return console.log(
      op === 'on'
        ? 'ok · remote on: the board listens on its Tailscale address in a few seconds; `board remote` says where'
        : 'ok · remote off',
    )
  }
  const url = `http://127.0.0.1:${webPort}/api/remote`
  const call = async (init?: RequestInit): Promise<unknown> => {
    try {
      return await (await localFetch(cfg)(url, { ...init, signal: AbortSignal.timeout(3000) })).json()
    } catch {
      throw new Error('the board does not run: open it first (herdr plugin action invoke agent-board.open)')
    }
  }
  if (op === 'desk') {
    if (!id || (words[2] !== undefined && words[2] !== 'off')) throw new Error(usage)
    const off = words[2] === 'off'
    const body = JSON.stringify({ op: off ? 'undesk' : 'desk', id })
    const r = await call({ method: 'POST', headers: { 'content-type': 'application/json', 'x-board': '1' }, body })
    if (!isRecord(r) || r.ok !== true) {
      const why = isRecord(r) && typeof r.error === 'string' ? ` (${r.error})` : ''
      const what = off ? `no device ${id}` : `no paired browser ${id} to make a desk`
      throw new Error(`${what}${why}: \`board remote\` lists them`)
    }
    if (off) return console.log(`ok · ${id} is a phone again`)
    console.log(`ok · ${id} is your desk: Go to herdr and answering phones work from it; reload its board`)
    const view = (await call().catch(() => null)) as Partial<RemoteView> | null
    let host: string | null = null
    try {
      host = view?.url ? new URL(view.url).hostname : null
    } catch {}
    for (const line of deskSteps(userInfo().username, host)) console.log(line)
    return
  }
  if (op === 'approve' || op === 'deny' || op === 'revoke') {
    if (!id) throw new Error(usage)
    const body = JSON.stringify({ op, id })
    const r = await call({ method: 'POST', headers: { 'content-type': 'application/json', 'x-board': '1' }, body })
    if (!isRecord(r) || r.ok !== true) throw new Error(`no request or device ${id}: \`board remote\` lists them`)
    return console.log(`ok · ${op === 'approve' ? 'approved' : op === 'deny' ? 'denied' : 'revoked'} ${id}`)
  }
  if (op !== 'status') throw new Error(usage)
  const view = (await call()) as Partial<RemoteView>
  if (!view.on) {
    console.log('remote off · `board remote on` lets a paired phone use this board over Tailscale')
    if (view.ownerAdmin) console.log('owner-admin: on')
    return
  }
  console.log(`remote on · ${view.url ?? `not listening: ${view.error ?? 'starting'}`}`)
  if (view.ownerAdmin) console.log('owner-admin: on')
  const pwa = view.pwa
  if (pwa?.on)
    console.log(
      `in a phone's browser · ${pwa.url ?? (pwa.error || (pwa.serve === 'other' ? 'serve forwards the port elsewhere' : 'tailscale serve does not forward to it: board remote pwa on'))}`,
    )
  for (const r of view.pending ?? [])
    console.log(
      `asks to pair: ${r.id} "${r.name}" from ${r.device} (${[r.login, r.os].filter(Boolean).join(', ')}) · board remote approve ${r.id}`,
    )
  for (const d of view.devices ?? [])
    console.log(
      `paired: ${d.id} "${d.name}"${d.kind === 'browser' ? ' (browser)' : ''} on ${d.device} (${d.login})${d.seenAt ? `, seen ${stamp(d.seenAt)}` : ''}${d.desk ? ' · desk' : ''}`,
    )
}

/**
 * `board node [token [--name <master>] | forget <id>]` (#498): this board as a node, set up by hand
 * until the install exists. Without an argument: the master door, on when it answers its hello on
 * 127.0.0.1:<node.port>, and the masters by name and when each was last seen. `token` adds a master
 * to masters.json (adapters/node-store.ts) and prints its token, the one time it is shown; `forget`
 * takes a master's token back, and the door ends its streams. A board without a `node` that checks
 * out says so in one line, and reads nothing else.
 */
async function nodeCmd(): Promise<void> {
  const [op = 'status', id = ''] = words
  const usage = 'usage: board node [token [--name <master>] | forget <id> | leave [<master id>]]'
  const { nodeConfig, nodeProblems } = await import('../core/nodes.ts')
  const node = nodeConfig(cfg.node)
  if (!node) {
    const problems = nodeProblems(cfg.node).map(p => `${p.key}: ${p.why}`)
    return console.log(
      problems.length
        ? `this board is not a node: config.json's \`node\` does not check out (${problems.join(', ')})`
        : 'this board is not a node: config.json has no `node`',
    )
  }
  const { createNodeStore, masterName } = await import('../adapters/node-store.ts')
  const store = createNodeStore()
  if (op === 'token') {
    if (id) throw new Error(usage)
    const name = masterName(forkName ?? 'master')
    if (!name) throw new Error("a master's name: up to 64 printable characters")
    const { master, token } = store.add(name, 'hand')
    console.log(`ok · master ${master.id} "${master.name}" added; its token, shown this once:`)
    return console.log(token)
  }
  if (op === 'forget') {
    if (!id || words.length > 2) throw new Error(usage)
    if (!store.forget(id)) throw new Error(`no master ${id}: \`board node\` lists them`)
    if (!store.list().length) await dropMasterThreads()
    return console.log(`ok · forgot master ${id}: its token no longer opens the door`)
  }
  if (op === 'leave') {
    // The node's own half of a revoke (#510, design 11.4), with no master reachable: one master,
    // or the only one when none is named.
    if (words.length > 2) throw new Error(usage)
    const masters = store.list()
    const which = id || (masters.length === 1 ? (masters[0]?.id ?? '') : '')
    if (!which)
      throw new Error(
        masters.length ? 'several masters: name the one to leave (`board node` lists them)' : 'no master to leave',
      )
    if (!store.forget(which)) throw new Error(`no master ${which}: \`board node\` lists them`)
    if (!store.list().length) await dropMasterThreads()
    console.log(`ok · left master ${which}: its token no longer opens the door and its streams end`)
    // What that master's bundles gave (#609): the secrets of #604, the GitHub login, the identity.
    const out = await takeOutMaster(which)
    const said = [
      ...(out.env.length ? [`variables ${out.env.join(', ')}`] : []),
      ...(out.files.length ? [`files ${out.files.join(', ')}`] : []),
      ...(out.logins.length ? [`the GitHub login for ${out.logins.join(', ')}`] : []),
      ...(out.identity ? ['the git identity'] : []),
    ]
    if (said.length) console.log(`taken out what it gave: ${said.join('; ')}`)
    if (out.failed?.length)
      console.log(`could not take out: ${out.failed.join(', ')} (\`board node leave\` again tries once more)`)
    return
  }
  if (op !== 'status' || words.length > 0) throw new Error(usage)
  let on = false
  try {
    const res = await fetch(`http://127.0.0.1:${node.port}/api/hello`, { signal: AbortSignal.timeout(1500) })
    const hello: unknown = await res.json()
    on = isRecord(hello) && isRecord(hello.node) && hello.node.id === node.id
  } catch {}
  console.log(
    on
      ? `node ${node.id} · door on 127.0.0.1:${node.port}`
      : `node ${node.id} · door off: nothing of this board answers on 127.0.0.1:${node.port} (does the board run?)`,
  )
  const masters = store.list()
  if (!masters.length) return console.log('no master yet · `board node token --name <master>` adds one')
  for (const m of masters)
    console.log(
      `master ${m.id} "${m.name}" · paired ${stamp(m.pairedAt)} · ${m.seenAt ? `seen ${stamp(m.seenAt)}` : 'not seen yet'}`,
    )
}

/**
 * This node's last master is gone (#711): its flags, and the threads skill they brought unless this
 * board's own config.json has threads on. The running board finds no master at its next refresh and
 * lets go of the flags it holds (server/app.ts flagsFollowMasters).
 */
async function dropMasterThreads(): Promise<void> {
  const [{ dropMasterFlags }, { nodeThreadsSkill }, { agyConfigDir }, { threadsConfig }] = await Promise.all([
    import('../adapters/master-flags-store.ts'),
    import('../services/profiles.ts'),
    import('../adapters/agy-hooks.ts'),
    import('../core/work-threads.ts'),
  ])
  try {
    dropMasterFlags()
    if (!threadsConfig(cfg.threads)) nodeThreadsSkill(false, deps.profiles().list, agyConfigDir())
  } catch (err) {
    console.log(`could not take out the threads skill: ${messageOf(err)}`)
  }
}

/**
 * `board node leave` (#609, design 11.4): what the master's bundles gave this node, still as they gave
 * it, taken out here as the running board's leave route does: the variables and secret files of #604,
 * the GitHub login, the git identity.
 */
async function takeOutMaster(
  master: string,
): Promise<{ env: string[]; files: string[]; logins: string[]; identity: boolean; failed?: string[] }> {
  const [{ nodeDir }, { writeSink }, { auditBundle }, { gitTools }, { createNodeGit }, { createNodeSecrets }] =
    await Promise.all([
      import('../adapters/node-store.ts'),
      import('../adapters/secret-sinks.ts'),
      import('../services/secrets.ts'),
      import('../adapters/git-access.ts'),
      import('../services/node/git-access.ts'),
      import('../services/node/secrets.ts'),
    ])
  const log = (): void => {}
  const git = createNodeGit({ dir: nodeDir(), tools: gitTools(), audit: auditBundle, log })
  const secrets = createNodeSecrets({
    dir: nodeDir(),
    profiles: () => deps.profiles().list,
    write: writeSink,
    audit: auditBundle,
    log,
  })
  const [s, g] = await Promise.all([secrets.leave(master), git.leave(master)])
  return { ...s, ...g }
}

const NO_BOARD = 'the board does not run: open it first (herdr plugin action invoke agent-board.open)'

/** `board master handover | rollback | status` (#697): guided handover of the master role. */
async function masterCmd(): Promise<void> {
  const { formatHandoverPlan, formatHandoverResult, MASTER_USAGE, parseMasterCliArgs } = await import(
    '../core/master-handover.ts'
  )
  const parsed = parseMasterCliArgs(flagWords)
  if (!parsed.ok) throw new Error(parsed.error)
  const webPort = Number(cfg.port) || 12422
  const base = `http://127.0.0.1:${webPort}/api/nodes/handover`
  const cmd = parsed.cmd

  if (cmd.op === 'status') {
    let view: unknown = null
    let statusCode: number | null = null
    try {
      const res = await localFetch(cfg)(base, { signal: AbortSignal.timeout(5000) })
      statusCode = res.status
      view = res.ok ? await res.json() : null
    } catch {}
    if (!view) {
      const { latestHandoverBackupId, readHandoverState } = await import('../adapters/handover-store.ts')
      const state = readHandoverState()
      const backup = latestHandoverBackupId()
      const running = statusCode !== null
      if (cmd.json) return console.log(JSON.stringify({ running, status: statusCode, state, backup }, null, 2))
      const prefix = running ? 'board is running (no master handover configured)' : 'board is not running'
      if (!state && !backup) return console.log(`${prefix}; no handover state recorded`)
      return console.log(
        `${prefix} · state: ${state ? `${state.id} (${state.role}, ${state.phase})` : 'none'}${backup ? ` · backup: ${backup}` : ''}`,
      )
    }
    if (cmd.json) return console.log(JSON.stringify(view, null, 2))
    const v = view as {
      phase?: string
      id?: string | null
      target?: string | null
      canRollback?: boolean
      error?: string | null
      state?: { phase?: string } | null
    }
    const phaseText = v.phase && v.phase !== 'idle' ? v.phase : (v.state?.phase ?? 'idle')
    console.log(
      `handover ${phaseText}${v.id ? ` (${v.id})` : ''}${v.target ? ` · target ${v.target}` : ''}${v.canRollback ? ' · rollback available' : ''}${v.error ? ` · error: ${v.error}` : ''}`,
    )
    return
  }

  const promptSudo = async (promptText: string): Promise<string | null> => {
    if (!process.stdin.isTTY) return null
    const { readHidden } = await import('../adapters/stdin.ts')
    const [pw = ''] = await readHidden([promptText])
    return pw || null
  }

  if (cmd.op === 'rollback') {
    const sendRollback = async (sudoPassword?: string): Promise<Record<string, unknown> | null> => {
      const res = await localFetch(cfg)(base, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-board': '1' },
        body: JSON.stringify({
          op: 'rollback',
          ...(cmd.id && { id: cmd.id }),
          ...(cmd.localOnly && { localOnly: true }),
          ...(cmd.discardSinceCommit && { discardSinceCommit: true }),
          ...(sudoPassword !== undefined && { sudoPassword }),
        }),
        signal: AbortSignal.timeout(180_000),
      })
      return (await res.json().catch(() => null)) as Record<string, unknown> | null
    }
    let body: Record<string, unknown> | null = null
    try {
      body = await sendRollback()
      if (body && body.ok !== true && body.need === 'sudoPassword' && !cmd.json) {
        const pw = await promptSudo('Sudo password: ')
        if (pw) body = await sendRollback(pw)
      }
    } catch (err) {
      if (err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError')) {
        throw new Error(
          'rollback request timed out while the board may still be running it; check "board master status"',
        )
      }
      if (!cmd.localOnly) {
        throw new Error(
          `the board does not answer on port ${webPort}; pass --local-only for offline local restore\n${MASTER_USAGE}`,
        )
      }
      const { latestHandoverBackupId, readHandoverState, restoreLocalBackup, writeHandoverState } = await import(
        '../adapters/handover-store.ts'
      )
      const state = readHandoverState()
      if (state?.role === 'new-master' && state.phase === 'committed' && !cmd.discardSinceCommit) {
        throw new Error(
          'handover is already committed; rolling back will discard all changes written on this master since commit (pass --discard-since-commit to confirm)',
        )
      }
      const id = cmd.id ?? state?.id ?? latestHandoverBackupId()
      if (!id) throw new Error('no handover backup found on disk')
      const scope =
        state?.role === 'old-master'
          ? state.phase === 'committed'
            ? 'old-master-committed'
            : 'old-master-precommit'
          : 'all'
      const res = await restoreLocalBackup(id, { scope })
      if (state && state.id === id) writeHandoverState({ ...state, phase: 'rolled-back', at: Date.now() })
      const out = { ok: true, id, ...res }
      if (cmd.json) return console.log(JSON.stringify(out, null, 2))
      return console.log(
        `ok · rolled back local state from backup ${id} (${res.restored} restored, ${res.removed} removed)`,
      )
    }
    if (!body) throw new Error('empty response from board')
    if (cmd.json) console.log(JSON.stringify(body, null, 2))
    else if (body.ok)
      console.log(
        `ok · rolled back handover ${String(body.id ?? '')} (${String(body.restored ?? 0)} restored, ${String(body.removed ?? 0)} removed)`,
      )
    else console.log(`failed · rollback: ${String(body.error ?? 'unknown error')}`)
    if (!body.ok) process.exitCode = 1
    return
  }

  const sendHandover = async (
    sudoPassword?: string,
  ): Promise<{ status: number; data: Record<string, unknown> | null }> => {
    const payload = {
      op: cmd.dryRun ? 'check' : 'run',
      to: cmd.to,
      ...(cmd.reverseLink !== undefined && { reverseLink: cmd.reverseLink }),
      ...(cmd.nodePort !== undefined && { nodePort: cmd.nodePort }),
      ...(cmd.allowOfflineNodes && { allowOfflineNodes: true }),
      ...(sudoPassword !== undefined && { sudoPassword }),
    }
    const res = await localFetch(cfg)(base, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-board': '1' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(300_000),
    }).catch(err => {
      if (err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError')) {
        throw new Error(
          'handover request timed out while the board may still be running it; check "board master status"',
        )
      }
      throw new Error(`the board does not answer on port ${webPort}`)
    })
    const jsonBody = (await res.json().catch(() => null)) as Record<string, unknown> | null
    return { status: res.status, data: jsonBody }
  }

  let { status, data } = await sendHandover()
  if (data && data.need === 'sudoPassword' && !cmd.json && !cmd.dryRun) {
    const pw = await promptSudo('Sudo password on target: ')
    if (pw) ({ status, data } = await sendHandover(pw))
  }
  if (!data) throw new Error(`board answered ${status}`)

  if (cmd.dryRun) {
    const plan = data.plan as Parameters<typeof formatHandoverPlan>[0] | undefined
    if (!plan) throw new Error(String(data.error ?? `board answered ${status}`))
    if (cmd.json) console.log(JSON.stringify(plan, null, 2))
    else console.log(formatHandoverPlan(plan).join('\n'))
    if (!plan.ok) process.exitCode = 1
    return
  }

  if (cmd.json) console.log(JSON.stringify(data, null, 2))
  else console.log(formatHandoverResult(data as Parameters<typeof formatHandoverResult>[0]).join('\n'))
  if (!data.ok) process.exitCode = 1
}

/**
 * `board nodes [token <id> | key <id> | sync <id> [<profile>]]` (#499): this board as a master. Without an argument: its
 * devices in order with their link's state, from the running board's GET /api/nodes, and what of
 * config.json's `nodes` does not check out. `token` stores the token a node printed (`board node
 * token` there), read from stdin, and has the running board try that link again at once. `key`
 * makes a device's ssh link key when it has none (adapters/ssh.ts generateKey, its rights set on
 * Windows) and prints the public half, for the node's fenced user. `sync`: nodesSync. `secret`: nodesSecret. A
 * board without `nodes` says it is no master in one line, and reads nothing else.
 */
async function nodesCmd(): Promise<void> {
  const [op = 'status', id = ''] = words
  const usage =
    'usage: board nodes [token <id> | key <id> | sync <id> [<profile>] | sync-functions [--dry-run] | update <id> [--force] | secret <id> <sink> | revoke <id> [--keep-running] [--forget]]'
  const { nodesConfig } = await import('../core/nodes.ts')
  const nodes = nodesConfig(cfg.nodes, (await import('node:os')).hostname())
  // On a node (#786): the master's devices, read through the relay; update and sync asked of it.
  if (!nodes && isNodeOnly(cfg)) return nodesOnNode(op, id)
  if (!nodes) return console.log('this board is not a master: config.json has no `nodes`')
  const webPort = Number(cfg.port) || 12422
  const device = (): string => {
    if (!id || words.length > 2) throw new Error(usage)
    if (id === 'local' || !nodes.devices[id]?.link)
      throw new Error(`no device ${id} with a link: \`board nodes\` lists them`)
    return id
  }
  const { createDeviceStore } = await import('../adapters/node-store.ts')
  if (op === 'token') {
    const dev = device()
    // never an argument (it would stay in the shell's history and the process list), never typed on a terminal here
    if (process.stdin.isTTY) throw new Error(`${usage}: the token comes on stdin`)
    const { readStdin } = await import('../adapters/stdin.ts')
    const token = ((await readStdin()).split(/\r?\n/)[0] ?? '').trim()
    createDeviceStore().setToken(dev, token)
    let told = false
    try {
      const res = await localFetch(cfg)(`http://127.0.0.1:${webPort}/api/nodes`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-board': '1' },
        body: JSON.stringify({ op: 'retry', id: dev }),
        signal: AbortSignal.timeout(1500),
      })
      told = res.ok
      await res.body?.cancel()
    } catch {}
    return console.log(`ok · token for ${dev} stored${told ? '; the board tries the link again now' : ''}`)
  }
  if (op === 'sync-functions') {
    if (words.length > 2 || (id && id !== '--dry-run')) throw new Error(usage)
    return nodesSyncFunctions(webPort, id === '--dry-run')
  }
  if (op === 'sync') {
    const profile = words[2]
    if (!id || words.length > 3) throw new Error(usage)
    if (id === 'local' || !nodes.devices[id]?.link)
      throw new Error(`no device ${id} with a link: \`board nodes\` lists them`)
    return nodesSync(webPort, id, profile)
  }
  if (op === 'secret') {
    const sink = words[2]
    if (!id || !sink || words.length > 3) throw new Error(usage)
    if (id === 'local' || !nodes.devices[id]?.link)
      throw new Error(`no device ${id} with a link: \`board nodes\` lists them`)
    return nodesSecret(webPort, id, sink, nodes.devices[id]?.sinks)
  }
  if (op === 'update') {
    const force = words[2] === '--force'
    if (!id || words.length > (force ? 3 : 2)) throw new Error(usage)
    if (id === 'local' || !nodes.devices[id]?.link)
      throw new Error(`no device ${id} with a link: \`board nodes\` lists them`)
    return nodesUpdate(webPort, id, force)
  }
  if (op === 'revoke') {
    const flags = words.slice(2)
    if (!id || flags.some(f => f !== '--keep-running' && f !== '--forget')) throw new Error(usage)
    if (id === 'local' || !nodes.devices[id]?.link)
      throw new Error(`no device ${id} with a link: \`board nodes\` lists them`)
    return nodesRevoke(webPort, id, !flags.includes('--keep-running'), flags.includes('--forget'))
  }
  if (op === 'key') {
    const dev = device()
    if (nodes.devices[dev]?.link?.kind !== 'ssh')
      throw new Error(`${dev} has no ssh link: only an ssh link takes a key`)
    const key = createDeviceStore().keyPath(dev)
    const { generateKey, publicKeyOf } = await import('../adapters/ssh.ts')
    const { existsSync } = await import('node:fs')
    const made = existsSync(key) ? await publicKeyOf(key) : await generateKey(`agent-board ${nodes.id} to ${dev}`, key)
    if (!made.ok) throw new Error(made.error)
    return console.log(made.publicKey)
  }
  if (op !== 'status' || words.length > 0) throw new Error(usage)
  let view: unknown = null
  try {
    const res = await localFetch(cfg)(`http://127.0.0.1:${webPort}/api/nodes`, { signal: AbortSignal.timeout(1500) })
    view = res.ok ? await res.json() : null
  } catch {}
  const lines: string[] = []
  const devices = isRecord(view) && Array.isArray(view.devices) ? view.devices.filter(isRecord) : null
  if (!devices) {
    lines.push(`master ${nodes.id} · ${NO_BOARD}`)
    for (const dev of nodes.order) {
      const title = nodes.devices[dev]?.title
      const defaultTitle = dev === 'local' ? nodes.id : dev
      const head = `${dev}${title && title !== dev && title !== defaultTitle ? ` "${title}"` : ''}`
      lines.push(`${head} · ${dev === 'local' ? 'this computer' : nodes.devices[dev]?.link?.kind}`)
    }
  } else {
    lines.push(`master ${nodes.id}`)
    for (const d of devices) lines.push(deviceLine(d, nodes.id))
  }
  for (const p of nodes.problems) lines.push(`problem: ${p.device ? `${p.device} ` : ''}${p.key}: ${p.why}`)
  console.log(lines.join('\n'))
}

/**
 * `board nodes revoke <id> [--keep-running] [--forget]` (#510, design 11.4): the running board marks
 * the device revoked, so nothing more is placed there, and tells the node to put its sessions to
 * sleep (not with --keep-running) and forget this board; a node not reachable is told when its link
 * comes back. --forget drops the token and link key now without telling it.
 */
/** Why an update of a node did not happen (#590), by the code services/nodes/update.ts or the node gave. */
const UPDATE_WHY: Record<string, string> = {
  offline: 'the node is not reachable',
  busy: 'an update of it is under way already',
  'busy-call':
    'the restart would cut off a MokuPilot call; it updates by itself once the call ends, or now with --force',
  'busy-move': 'a session is on the move to or from it; it updates by itself once the move ends, or now with --force',
  revoked: 'the device is revoked',
  'too-big': 'the archive is larger than the node takes',
  token: "the node did not take this board's token",
  update: 'the node could not read the request',
  loads: 'the new copy does not load on the node; the old one stays',
  page: 'the page of the new copy does not build on the node; the old one stays',
  node: 'the node gave no reason',
  'no-checkout':
    'this board has no git checkout to send its code from (installed from an archive, or git is missing): update the node by hand',
  'git-archive': "git could not make the archive of this board's commit",
  platform: 'the node runs an older board on Windows, which does not update itself: update it by hand once',
  restart: 'its board does not run in its herdr pane (run.ts), so nothing would start it again: update it by hand',
  'not-built': 'its board is older than updates over the link: update it by hand once',
  sha256: 'the archive arrived changed: try again',
  blob: 'the node lost the archive before the update: try again',
  archive: 'the node refused the archive',
  unpack: 'the node could not unpack the new copy; the old one stays',
  install: 'bun install --production failed on the node (it needs the network); the old copy stays',
  swap: 'the node could not swap the new copy in; the old one stays',
  'not-back': 'the node did not come back on the new commit within 3 minutes',
  timeout: 'the node did not answer in time',
  git: "git failed in the node's checkout; the checkout is as it was",
  'git-dirty': "the node's checkout has changes: commit or stash them there, or update it by hand",
  'git-fetch': "the node's checkout could not fetch from its remote; the checkout is as it was",
  'git-ahead': "the node's checkout has commits on no remote: push them, or update it by hand",
  'git-commit': "this board's commit is not on the node's remote yet: push it first",
  'git-diverged': "the node's branch does not lead to this board's commit: update it by hand",
  'git-locks': "a lock file is added or removed: update the node's checkout by hand",
  'kept-old': 'a folder beside the plugin on the node holds a git checkout and is kept: move it away by hand',
}

/**
 * `board nodes update <id> [--force]` (#590, docs/design/nodes 6.5): the running board ships its commit
 * to the device now, a session there in a turn or not, and says how it went, or that a call or a move
 * holds it (#1024), which --force does not wait for.
 */
/**
 * `board nodes` on a node (#786): the master's devices, read through the relay, and Update and
 * Sync asked of the master; adding, revoking and tokens stay on the master.
 */
async function nodesOnNode(op: string, id: string): Promise<void> {
  const webPort = Number(cfg.port) || 12422
  const usage =
    'usage on a node: board nodes [update <id> [--force] | sync <id> [<profile>] | sync-functions [--dry-run]]; the rest runs on the master'
  if (op === 'sync-functions') {
    if (words.length > 2 || (id && id !== '--dry-run')) throw new Error(usage)
    return nodesSyncFunctions(webPort, id === '--dry-run')
  }
  if (op === 'update') {
    const force = words[2] === '--force'
    if (!id || words.length > (force ? 3 : 2)) throw new Error(usage)
    return nodesUpdate(webPort, id, force)
  }
  if (op === 'sync') {
    if (!id || words.length > 3) throw new Error(usage)
    return nodesSync(webPort, id, words[2])
  }
  if (op !== 'status' || words.length > 0) throw new Error(usage)
  const { boardCall, relayLine } = await import('./node-remote-cli.ts')
  const r = await boardCall(webPort, '/api/nodes', { ask: localFetch(cfg), ms: 5000 })
  if (!r) throw new Error(NO_BOARD)
  const plain = relayLine(r)
  if (plain) throw new Error(plain)
  const devices = Array.isArray(r.body.devices) ? r.body.devices.filter(isRecord) : null
  if (!devices) throw new Error(`the board said ${r.status}${r.body.error ? `: ${String(r.body.error)}` : ''}`)
  // In this computer's terms (core/board-slices.ts nodesAnswerForNode): it is `local`, the master its id.
  const masterId = typeof r.body.master === 'string' ? r.body.master : ''
  const self = nodeConfig(cfg.node)?.id ?? 'local'
  console.log(
    [
      `master ${masterId}`,
      ...devices.map(d =>
        d.id === 'local'
          ? `${self} · this computer`
          : d.id === masterId
            ? `${masterId} · the master · ${String(isRecord(d.link) ? d.link.state : '')}`
            : deviceLine(d, masterId),
      ),
    ].join('\n'),
  )
}

async function nodesUpdate(webPort: number, id: string, force: boolean): Promise<void> {
  // On a node, its own update restarts the board the answer comes back through (#1400): an answer
  // lost with it is looked for after. Loaded before the update puts other files in place.
  const own =
    nodeConfig(cfg.node)?.id === id
      ? { ...(await import('./node-remote-cli.ts')), ...(await import('./node-call.ts')) }
      : null
  let res: Response
  try {
    res = await localFetch(cfg)(`http://127.0.0.1:${webPort}/api/nodes`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-board': '1' },
      body: JSON.stringify({ op: 'update', id, by: 'cli', ...(force && { force }) }),
      // The board's own limits for the upload and the node's install, and a minute over.
      signal: AbortSignal.timeout(18 * 60_000),
      // Bun's own limit, 5 minutes without a byte, would end it while the board still works (#1522).
      timeout: false,
    } as RequestInit)
  } catch (err) {
    if (!own || own.refusedConnection(err)) throw new Error(NO_BOARD)
    return nodeUpdateFound(id, await own.verifyUpdateOnNode({ port: webPort }))
  }
  const body: unknown = await res.json().catch(() => null)
  const a = isRecord(body) ? body : {}
  if (own && (body === null || a.error === RELAY_ERRORS.unknown))
    return nodeUpdateFound(id, await own.verifyUpdateOnNode({ port: webPort }))
  const commit = typeof a.commit === 'string' ? a.commit.slice(0, 12) : ''
  if (a.ok === true && a.current === true) return console.log(`ok · ${id} runs this board's commit ${commit} already`)
  if (a.ok === true)
    return console.log(`ok · ${id} took ${commit}: its board restarts on it, its sessions keep running`)
  notUpdated(id, typeof a.error === 'string' ? a.error : String(res.status), a.detail)
}

function notUpdated(id: string, error: string, said: unknown): void {
  const detail = typeof said === 'string' ? ` (${said.split('\n').slice(-3).join(' ').slice(0, 300)})` : ''
  console.log(`not updated · ${id}: ${UPDATE_WHY[error] ?? error}${detail}`)
  process.exitCode = 1
}

/** What became of this node's own update whose answer was lost (#1400). */
function nodeUpdateFound(id: string, r: NodeUpdateFound): void {
  if (r.state === 'failed') {
    notUpdated(id, r.error, r.detail)
    return
  }
  if (r.state === 'updated') {
    console.log(`ok · ${id} runs ${r.commit} now: its board restarted on it, its sessions keep running`)
    return
  }
  console.log(
    r.state === 'other'
      ? `not updated yet · ${id}: its board runs ${r.commit || 'an unknown commit'}, not the master's; board nodes says when that changes`
      : `not known · ${id}: the answer was lost, and the master could not be asked since whether the update went in: see board nodes`,
  )
  process.exitCode = 1
}

async function nodesRevoke(webPort: number, id: string, sleep: boolean, forget: boolean): Promise<void> {
  let res: Response
  try {
    res = await localFetch(cfg)(`http://127.0.0.1:${webPort}/api/nodes`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-board': '1' },
      body: JSON.stringify({ op: 'revoke', id, sleep, forget }),
      signal: AbortSignal.timeout(75_000),
    })
  } catch {
    throw new Error(NO_BOARD)
  }
  const body: unknown = await res.json().catch(() => null)
  const a = isRecord(body) ? body : {}
  if (!res.ok) throw new Error(`${id} was not revoked: ${typeof a.error === 'string' ? a.error : res.status}`)
  const s = isRecord(a.sessions) ? a.sessions : null
  const sessions = s ? `, ${String(s.slept)} of its sessions put to sleep (${String(s.kept)} kept awake),` : ''
  console.log(
    a.told === true
      ? `ok · ${id} revoked: the node was told${sleep ? sessions : ''} and forgot this board`
      : forget
        ? `ok · ${id} revoked: its token and key dropped, the node was not told`
        : `ok · ${id} revoked: nothing more goes there; the node is told when it is reachable again`,
  )
}

/**
 * `board nodes secret <id> <sink>` (#507, docs/design/nodes 10 item 3): a secret the owner gives one
 * of the device's sinks before anyone asks (git credentials, a key an MCP server reads). The fields
 * are the sink's own, from config.json's `nodes.devices.<id>.sinks`, which the bundle sends there;
 * each value is read from the terminal without echo, or a line each from stdin when it is a pipe,
 * never from an argument, never printed. The running board sends them to the node, which checks the
 * sink against its own copy and writes it; the line printed says where, never what.
 */
async function nodesSecret(webPort: number, id: string, sinkId: string, sinks: unknown): Promise<void> {
  const { fingerprintOf, givenFields, secretsConfig } = await import('../core/secrets.ts')
  const sink = secretsConfig({ sinks }, { home: homedir() }).sinks.get(sinkId)
  if (!sink) {
    const known = Object.keys(isRecord(sinks) ? sinks : {}).join(', ') || 'none'
    throw new Error(`${id} has no sink ${sinkId} in config.json (nodes.devices.${id}.sinks): ${known}`)
  }
  // The node checks the sink as it parses it there: a path this computer's platform would refuse
  // is the node's to judge, so only what the fields and the fingerprint are made of counts here.
  const check = givenFields({ ...sink, problems: [] })
  if (!check.ok) throw new Error(t(check.error, check.vars))
  const { readHidden, readStdin } = await import('../adapters/stdin.ts')
  const values: Record<string, string> = {}
  if (process.stdin.isTTY) {
    const typed = await readHidden(check.fields.map(f => `${f.name}: `))
    check.fields.forEach((f, i) => {
      values[f.name] = typed[i] ?? ''
    })
  } else {
    const lines = (await readStdin()).split(/\r?\n/)
    check.fields.forEach((f, i) => {
      values[f.name] = lines[i] ?? ''
    })
  }
  let res: Response
  try {
    res = await localFetch(cfg)(`http://127.0.0.1:${webPort}/api/nodes`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-board': '1' },
      body: JSON.stringify({
        op: 'secret',
        id,
        sink: sinkId,
        values,
        fingerprint: fingerprintOf(sink, {}, check.fields),
      }),
      signal: AbortSignal.timeout(90_000),
    })
  } catch (err) {
    // No answer in time is not a board that does not run: the node may still have written it.
    if ((err as Error)?.name === 'TimeoutError')
      throw new Error(`no answer from the board in 90 s: \`board nodes\` says whether ${id} is reachable`)
    throw new Error(NO_BOARD)
  }
  const r: unknown = await res.json().catch(() => null)
  const a = isRecord(r) ? r : {}
  if (!res.ok || a.ok !== true)
    throw new Error(
      `not written · ${id} ${sinkId}: ${typeof a.error === 'string' ? a.error : `the board said ${res.status}`}`,
    )
  console.log(`ok · ${id} ${sinkId} written${typeof a.target === 'string' ? `: ${a.target}` : ''}`)
}

/**
 * `board nodes sync <id> [<profile>]` (#506): the running board makes the device current for the
 * profile (the default one unless given) and answers when the sync is over, 15 minutes at most
 * (bundle-sync.ts SYNC_TOTAL_MS; a first bundle is hundreds of files). Prints whether it is, then the
 * bundle's report lines that are not "sent": what was translated, what stays here and why, what the
 * node needs to be given; then the files the node kept as its own.
 */
async function nodesSync(webPort: number, id: string, profile: string | undefined): Promise<void> {
  let res: Response
  try {
    res = await localFetch(cfg)(`http://127.0.0.1:${webPort}/api/nodes`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-board': '1' },
      body: JSON.stringify({ op: 'sync', id, ...(profile !== undefined && { profile }) }),
      // The board's own limit for a whole sync (15 minutes, SYNC_TOTAL_MS) and a minute over.
      signal: AbortSignal.timeout(16 * 60_000),
      // Not Bun's own, 5 minutes without a byte (#1521).
      timeout: false,
    } as RequestInit)
  } catch {
    throw new Error(NO_BOARD)
  }
  const r: unknown = await res.json().catch(() => null)
  if (!res.ok || !isRecord(r))
    throw new Error(`the board said ${res.status}${isRecord(r) && r.error ? `: ${String(r.error)}` : ''}`)
  const lines: string[] = []
  const name = `${id} ${String(r.profile)}${r.nodeProfile !== r.profile ? ` (${String(r.nodeProfile)} there)` : ''}`
  lines.push(
    r.ok === true
      ? `ok · ${name} is current: bundle ${String(r.seq)}, ${String(r.sent)} file(s) sent${Array.isArray(r.applied) ? `, ${r.applied.length} changed` : ''}`
      : `not synced · ${name}: ${String(r.why)}${r.detail ? ` (${String(r.detail)})` : ''}`,
  )
  // The secrets (#604): which went, with the device's switch on; which are to be given by hand, off.
  const secrets = isRecord(r.secrets) ? r.secrets : null
  const names = (v: unknown): string[] => (Array.isArray(v) ? v.map(String) : [])
  const toGive = (Array.isArray(r.lines) ? r.lines.filter(isRecord) : [])
    .filter(e => e.verdict === 'needs-secret' && e.why !== 'reference')
    .map(e => String(e.name))
  if (secrets) {
    const given = [...names(secrets.given), ...names(secrets.files)]
    if (given.length) lines.push(`secrets given: ${given.join(', ')}`)
    if (secrets.error) lines.push(`secrets not given: the node said ${String(secrets.error)}`)
    const refused = names(secrets.refused)
    if (refused.length) lines.push(`secrets the node did not take: ${refused.join(', ')}`)
    // The GitHub login (#609): which host went, how the node took it, or why there was none to give.
    for (const l of Array.isArray(secrets.logins) ? secrets.logins.filter(isRecord) : [])
      lines.push(
        `GitHub login given: ${String(l.host)} (${String(l.user)})${l.via === 'store' ? ", in git's own store: pushes work, pull requests need gh there" : ''}`,
      )
    for (const k of Array.isArray(secrets.loginsKept) ? secrets.loginsKept.filter(isRecord) : [])
      lines.push(
        k.why === 'not-owned' || k.why === 'changed' || k.why === 'unreadable'
          ? `GitHub login not given: ${String(k.host)} has a login of the node's own`
          : k.why === 'older'
            ? `GitHub login not given: ${String(k.host)}, the node's board is older and takes none`
            : k.why === 'timeout' || k.why === 'failed-recently'
              ? `GitHub login not given: ${String(k.host)}, not tried this time (${String(k.why)})`
              : `GitHub login not given: ${String(k.host)} (${String(k.why)} failed on the node)`,
      )
    if (secrets.noLogin)
      lines.push(
        secrets.noLogin === 'no-gh'
          ? 'no GitHub login to give: gh is not on this computer'
          : 'no GitHub login to give: gh here is logged in to no host',
      )
    for (const k of Array.isArray(secrets.kept) ? secrets.kept.filter(isRecord) : [])
      lines.push(
        k.why === 'not-owned' || k.why === 'changed'
          ? `secret file left as it is on the node: ${String(k.path)} (${String(k.why)})`
          : `secret file not written on the node: ${String(k.path)} (${String(k.why)})`,
      )
  } else if (toGive.length) lines.push(`secrets to give by hand (this device is not given them): ${toGive.join(', ')}`)
  const went = new Set(secrets && !secrets.error ? [...names(secrets.given), ...names(secrets.files)] : [])
  for (const e of Array.isArray(r.lines) ? r.lines.filter(isRecord) : []) {
    // The owner's git identity (#609): it goes with every bundle, or this computer has none.
    if (e.kind === 'git') {
      lines.push(
        e.why === 'no-identity'
          ? "no git identity to give: this computer has no global user.name and user.email, and the node's commits carry its own"
          : identityLine(r.identity),
      )
      continue
    }
    // Of what went as it is, only what the owner should know: a program the node may lack, an answer given.
    if (e.verdict === 'sent' && e.why !== 'program-unchecked' && e.why !== 'acknowledged') continue
    // A secret the node was given is said above, not as one to give.
    if (e.verdict === 'needs-secret' && went.has(String(e.name))) continue
    // A reference is not always a secret: it may be the session's own environment.
    if (e.why === 'reference') {
      lines.push(
        `${String(e.kind)} ${String(e.detail)} refers to \${${String(e.name)}}: the node's sessions must have it, give it as a secret or in the env file${e.accepted ? ' · accepted' : ''}`,
      )
      continue
    }
    const detail = e.detail ? ` · ${String(e.detail)}` : ''
    lines.push(
      `${String(e.kind)} ${String(e.name)}: ${String(e.verdict)} (${String(e.why)})${detail}${e.accepted ? ' · accepted' : ''}`,
    )
  }
  for (const k of Array.isArray(r.kept) ? r.kept.filter(isRecord) : [])
    lines.push(`kept on the node: ${String(k.path)} (${String(k.why)})`)
  console.log(lines.join('\n'))
  if (r.ok !== true) process.exitCode = 1
}

/**
 * `board nodes sync-functions [--dry-run]` (#864): the running master syncs the MokuTab functions
 * registry over its own folder and every owner device online, and says per machine what came in, what
 * went out, what it skipped or refused and why; then the conflict copies left for the owner. A dry run
 * says the same and writes nothing. On a node it is asked of the master.
 */
async function nodesSyncFunctions(webPort: number, dryRun: boolean): Promise<void> {
  let res: Response
  try {
    res = await localFetch(cfg)(`http://127.0.0.1:${webPort}/api/nodes`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-board': '1' },
      body: JSON.stringify({ op: 'sync-functions', dryRun }),
      signal: AbortSignal.timeout(5 * 60_000),
    })
  } catch {
    throw new Error(NO_BOARD)
  }
  const r: unknown = await res.json().catch(() => null)
  if (!res.ok || !isRecord(r) || !Array.isArray(r.rounds))
    throw new Error(`the board said ${res.status}${isRecord(r) && r.error ? `: ${String(r.error)}` : ''}`)
  const short = (v: unknown): string => (typeof v === 'string' ? v.slice(0, 8) : '-')
  const lines = [
    `${dryRun ? 'dry run · nothing written' : r.ok === true ? 'ok' : 'not all synced'} · functions registry: ${
      r.head ? `${String(r.branch)} at ${short(r.head)}` : 'nothing yet'
    }`,
  ]
  const did: Record<string, string> = {
    current: 'current',
    seed: 'the registry starts from it',
    take: 'its commits went into the registry',
    give: 'fast-forwarded to the registry',
    clone: 'its empty folder got the registry',
    'new-commits': 'has commits the registry lacks (ahead or diverged)',
  }
  const why: Record<string, string> = {
    'no-folder': 'no MokuTab functions folder there',
    empty: 'an empty folder, and nothing in the registry yet',
    older: 'its board is older and has no functions sync: update it',
    offline: 'did not answer',
    'not-repo': 'the folder is not a git repository: nothing written',
    branch: 'another branch is checked out: nothing written',
    dirty: 'changes not committed there: commit or drop them, nothing written',
    diverged: 'its commits went another way: nothing written, kept in the hub as refs/conflicts/<machine>',
    refused: 'its commits bring files the board does not carry',
    changed: 'it changed while the sync ran: next time',
    busy: 'MokuTab is saving a function there: next time',
    'not-ff': 'its branch cannot fast-forward to the registry: nothing written',
    'too-big': 'its new commits are over 24 MB, more than the node link carries',
    git: 'git failed there',
  }
  for (const round of r.rounds.filter(isRecord)) {
    const dev = String(round.device)
    const move = round.to && round.to !== round.from ? ` (${short(round.from)} -> ${short(round.to)})` : ''
    lines.push(
      `${dev}: ${round.did === 'stop' || round.did === 'skip' ? (why[String(round.why)] ?? String(round.why)) : (did[String(round.did)] ?? String(round.did))}${move}`,
    )
    for (const s of Array.isArray(round.refused) ? round.refused.filter(isRecord) : [])
      lines.push(`  refused ${String(s.path)}: ${String(s.why)}`)
  }
  console.log(lines.join('\n'))
  if (r.ok !== true) process.exitCode = 1
}

/** What `board nodes sync` says of the identity that went (#609), by what the node did with it. */
function identityLine(done: unknown): string {
  if (done === 'set' || done === 'same') return 'git identity given'
  if (done === 'kept') return 'git identity not set on the node: its owner set another there, which stays'
  if (done === 'no-git') return 'git identity not set: the node has no git'
  if (done === 'failed') return 'git identity could not be set on the node: the next sync tries again'
  return 'git identity sent'
}

/** One device of GET /api/nodes as `board nodes` prints it. */
function deviceLine(d: Record<string, unknown>, masterId?: string): string {
  const defaultTitle =
    d.id === 'local' ? (typeof d.selfId === 'string' && d.selfId ? d.selfId : (masterId ?? 'local')) : String(d.id)
  const rawTitle = typeof d.title === 'string' ? d.title.trim() : ''
  const shownTitle = rawTitle && rawTitle.toLowerCase() !== 'local' ? rawTitle : ''
  const head = `${String(d.id)}${shownTitle && shownTitle !== d.id && shownTitle !== defaultTitle ? ` "${shownTitle}"` : ''}`
  const link = isRecord(d.link) ? d.link : null
  // A revoked device (#510): its link is gone once the node was told, or its credentials dropped.
  const revoked = isRecord(d.revoked) ? d.revoked : null
  if (revoked && !link)
    return `${head} · revoked · ${revoked.told === true ? 'the node was told' : 'not told, its token and key dropped'}`
  if (!link) return `${head} · this computer`
  if (revoked) return `${head} · revoked, not told yet · ${String(link.state)}`
  const parts = [`${head} · ${String(d.kind)} · ${String(link.state)}`]
  if (link.reason) parts.push(`(${String(link.reason)})`)
  const said = typeof link.detail === 'string' && link.detail ? `: ${link.detail}` : ''
  const since = typeof link.since === 'number' ? ` since ${clock(link.since)}` : ''
  const next = typeof link.nextAt === 'number' ? `, next try ${clock(link.nextAt, true)}` : ''
  const commit = d.sameCommit === false ? ' · another commit' : ''
  // What its update waits for before it goes by itself (#1454).
  const waits = isRecord(d.updateWaits)
    ? ` · its update waits for ${updateWaitWords(d.updateWaits as unknown as UpdateWait)}`
    : ''
  // How the node takes an update (#793), from a node that says it.
  const status = isRecord(d.status) ? d.status : null
  const updates =
    status?.updates === 'git' ? ' · updates by git' : status?.updates === 'archive' ? ' · updates from archive' : ''
  const held = typeof d.held === 'number' && d.held > 0 ? ` · ${d.held} held` : ''
  return `${parts.join(' ')}${since}${next}${commit}${waits}${updates}${held}${said}`
}
const TUNNEL_OFF = 'tunnel off · Settings → Remote access… on the web board sets it up'
/** A time of today for the tunnel's lines: 14:02, or 14:02:07. */
const clock = (ms: number, seconds = false): string => {
  const d = new Date(ms)
  return `${pad(d.getHours())}:${pad(d.getMinutes())}${seconds ? `:${pad(d.getSeconds())}` : ''}`
}

const STEP_IDS: ReadonlySet<unknown> = new Set(['ssh', 'forward', 'domain'])
const isStep = (v: unknown): v is TestStep =>
  isRecord(v) &&
  STEP_IDS.has(v.id) &&
  (v.ok === null || typeof v.ok === 'boolean') &&
  typeof v.detail === 'string' &&
  (v.hint === null || typeof v.hint === 'string')

/**
 * `board tunnel [on | off | test]`: the board through the owner's own domain (core/tunnel.ts). On
 * and off edit config.json, and the running board follows; on refuses while the settings do not
 * check out or the password and the code are not set up (that needs a screen: the web board's
 * Remote access…). Test runs Test connection on the running board. Without an argument: where the
 * tunnel stands, as the running board says. In English, whatever language the board speaks.
 */
/**
 * `board time …` (#233, entrypoints/time-cli.ts): as the session that runs it, its lane the client
 * when none is named; outside a session, as the owner.
 */
async function timeCommand(): Promise<void> {
  const own: { key: string; name?: string | undefined; cwd?: string } | null = target
    ? await resolveSession()
    : await ownSession()
  const card = own ? readCard(own.key) : null
  const cwd = own && typeof own.cwd === 'string' && own.cwd ? own.cwd : process.cwd()
  const lane = (typeof card?.category === 'string' && card.category) || categoryFor(cfg, cwd)
  const name = own ? own.name || (target ? liveSessions().get(own.key)?.session.name : '') || '' : ''
  const { timeCmd } = await import('./time-cli.ts')
  // under --json an error is printed as JSON, and the exit code says it failed
  process.exitCode = await timeCmd(rest, { cfg, actor: own ? { key: own.key, name } : 'user', lane })
}

async function spendCommand(): Promise<void> {
  const { spendCmd } = await import('./spend-cli.ts')
  const isNode = nodeConfig(cfg.node) !== null
  const nodes = isNode ? null : masterNodes()
  const hasRemote = !!nodes?.order.some(id => id !== LOCAL && !!nodes.devices[id]?.link && !nodes.devices[id]?.revoked)
  const role = isNode ? 'node' : hasRemote ? 'master' : 'single'
  if (role === 'single') {
    process.exitCode = await spendCmd(rest, { cfg, deps, subLanes: subLanesOn(gate) })
    return
  }
  const fetchBoard =
    cfg.web === false
      ? async () => null
      : async (path: string, ms: number) => {
          const { boardCall } = await import('./node-remote-cli.ts')
          return boardCall(cfg.port, path, { ask: localFetch(cfg), ms })
        }
  process.exitCode = await spendCmd(rest, { cfg, deps, role, fetchBoard, subLanes: subLanesOn(gate) })
}

/** `board journal …` (#489, entrypoints/journal-cli.ts): what changed on the board since the owner left. */
async function journalCommand(): Promise<void> {
  if (nodeConfig(cfg.node)) {
    const caller = await nodeCaller()
    const { forwardNodeCall } = await import('./node-call.ts')
    const flags = rest.includes('--') ? rest.slice(0, rest.indexOf('--')) : rest
    process.exitCode = await forwardNodeCall({
      cmd: 'journal',
      argv: [...rest],
      session: caller?.key ?? null,
      port: cfg.port,
      json: flags.includes('--json'),
    })
    return
  }
  const { journalCmd } = await import('./journal-cli.ts')
  process.exitCode = journalCmd(rest, { cfg })
}

/** `board cal …` (#328, entrypoints/cal-cli.ts): the owner's calendar, changed as the session that runs it. */
async function calCommand(): Promise<void> {
  const isNode = nodeConfig(cfg.node) !== null
  const own = isNode && target ? await resolveSession().catch(() => null) : await ownSession()
  const lane =
    isNode && own
      ? (typeof readCard(own.key)?.category === 'string' && (readCard(own.key)?.category as string)) ||
        categoryFor(cfg, ('cwd' in own && typeof own.cwd === 'string' && own.cwd) || process.cwd()) ||
        null
      : null
  const { calCmd } = await import('./cal-cli.ts')
  process.exitCode = await calCmd(rest, {
    cfg,
    actor: own ? { key: own.key, name: own.name ?? '' } : 'user',
    ...(isNode && { lane }),
  })
}

/**
 * `board thread …` (#379, entrypoints/thread-cli.ts): written as the session that runs it, or the one
 * --session names (MokuPilot's day session), its lane the card's; outside a session, as the owner.
 */
async function threadCommand(): Promise<void> {
  const { threadCmd } = await import('./thread-cli.ts')
  process.exitCode = await threadCmd(rest, await threadContext())
}

/**
 * `board mcp` (#394, entrypoints/mcp.ts): the threads' two tools on stdio, each call `board thread`
 * as the session that started the server (or the one --session names), with config.json read again
 * for each call. With `--http` (#814): every tool of the board's /mcp, relayed (entrypoints/mcp-relay.ts).
 * With `--agents` (#628): exposes `ListAgents` and `SendMessage` instead, for
 * harnesses such as Antigravity CLI (`agy`) that have no built-in cross-session tools. Stdout
 * carries the protocol only.
 */
async function mcpCommand(): Promise<void> {
  const { createAgentsMcpServer, createMcpServer, serve } = await import('./mcp.ts')
  // `--http` (#814): a thin client of the board's /mcp, as this pane's session or --session's.
  if (flagWords.includes('--http')) {
    const { createHttpRelay, httpRelayHeaders } = await import('./mcp-relay.ts')
    const { boardMcpUrl } = await import('../core/mcp-register.ts')
    const conf = loadConfig()
    // On the board's own server its port takes only the board's local key (adapters/local-key.ts).
    const relay = createHttpRelay({
      url: boardMcpUrl(conf.port),
      headers: httpRelayHeaders(process.env, target, {
        confirmCodex: id => codexCaller() && !!codexDaySession(id),
      }),
      fetch: localFetch(conf),
    })
    await serve(relay, process.stdin, line => process.stdout.write(line))
    return
  }
  const { ROOT } = await import('../adapters/paths.ts')
  let version = ''
  try {
    version = String(JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')).version ?? '')
  } catch {}
  if (flagWords.includes('--agents')) {
    const server = createAgentsMcpServer({
      version,
      listAgents: async () => {
        try {
          return await runAgents({ fresh: true, config: loadConfig() })
        } catch (e) {
          return { code: 1, out: [], err: [messageOf(e)] }
        }
      },
      laneMaster: laneMasterCmd,
      sendMessage: async (to, message, opts) => {
        try {
          return await runSend(to, message, {
            fresh: true,
            config: loadConfig(),
            ...(opts?.now && { now: true }),
            ...(opts?.lane && { lane: true }),
          })
        } catch (e) {
          return { code: 1, out: [], err: [messageOf(e)] }
        }
      },
    })
    await serve(server, process.stdin, line => process.stdout.write(line))
    return
  }
  const { threadCmd } = await import('./thread-cli.ts')
  const server = createMcpServer({
    version,
    run: async argv => {
      const out: string[] = []
      const err: string[] = []
      try {
        const code = await threadCmd(argv, {
          ...(await threadContext(loadConfig())),
          idle: false,
          out: l => out.push(l),
          err: l => err.push(l),
        })
        return { code, out, err }
      } catch (e) {
        return { code: 1, out, err: [...err, messageOf(e)] }
      }
    },
  })
  await serve(server, process.stdin, line => process.stdout.write(line))
}

/** What `board thread` runs with: who writes (the session, --session's, or the owner), its lane, and how it finds sessions. */
async function threadContext(c: typeof cfg = cfg): Promise<ThreadCmdContext> {
  let s: { key: string; name?: string | undefined; cwd?: string; terminal?: string } | null = target
    ? await resolveSession()
    : await ownSession()
  // The board's sessions, asked of herdr once, and only by what needs them.
  let board: ReturnType<typeof collect> | null = null
  const sessions = (): ReturnType<typeof collect> => {
    board ??= collect(deps)
    return board
  }
  // --session by the id of MokuPilot's day session, which has no pane (#393): its card on
  // the board gives its name and folder, so its lane is the day's, not the folder MokuPilot runs the
  // command in. Any other session goes as before.
  const { handedParty, itemInPane, itemParty, paneTerminal, threadsConfig } = await import('../core/work-threads.ts')
  if (s && target && UUID.test(target) && !s.cwd && threadsConfig(c.threads)) {
    const { currentDay } = await import('../adapters/mokupilot-day.ts')
    if (currentDay()?.session.toLowerCase() === s.key.toLowerCase()) {
      const item = (await sessions().catch(() => [])).find(i => i.key.toLowerCase() === s?.key.toLowerCase() && i.day)
      if (item) s = { key: item.key, name: item.name || s.name, cwd: item.cwd }
    }
  }
  const key = s?.key
  const name = s ? s.name || (target ? liveSessions().get(s.key)?.session.name : '') || keyName(s.key) : ''
  const card = key ? readCard(key) : null
  const cwd = s && typeof s.cwd === 'string' && s.cwd ? s.cwd : process.cwd()
  const lane = key ? (typeof card?.category === 'string' && card.category) || categoryFor(c, cwd) || null : null
  // Fetched at most once when `nodes` is on, never when `nodes` is off.
  let boardPayload: Promise<Record<string, unknown> | null> | null = null
  const foundLanes = new Map<string, string | null>()
  const context: ThreadCmdContext = {
    cfg: c,
    actor: key ? { kind: 'session', key, name, ...paneTerminal(key, s?.terminal) } : { kind: 'owner' },
    lane,
    idle,
    closed: closed ? threadsView(closed) : undefined,
    // The session that runs it, for a verdict (#492): its own, never the one --session names; asked only then.
    // The pane herdr says it runs in must hold that session too: a session id put in the env does not pass.
    // It fails closed: no pane, no answer from herdr, or another session there is a refusal that says why.
    self: async () => {
      const { paneSelf } = await import('../services/work-verify.ts')
      const key = (target ? (await ownSession())?.key : s?.key) ?? null
      return paneSelf(key, process.env.HERDR_PANE_ID || undefined, async pane => {
        const p = await paneOf(pane)
        return p?.agent_session?.value ?? null
      })
    },
    findSession: async word => {
      // One no item goes by: a Claude session id as given; a pane of this computer with no agent in it
      // yet, by the terminal it holds, so that the session that starts there is the one (#1446).
      const byKey = async (): Promise<Party | null> => {
        if (UUID.test(word)) return { kind: 'session', key: word, name: keyName(word) }
        const pane = word.startsWith('pane-') ? await paneOf(word.slice('pane-'.length)) : undefined
        return pane
          ? { kind: 'session', key: word, name: keyName(word), ...paneTerminal(word, pane.terminal_id) }
          : null
      }
      const localFind = async (): Promise<Party | null> => {
        const w = word.toLowerCase()
        const all = await sessions()
        const items = all.filter(i =>
          [i.name, i.autoName, i.pane, i.session, i.key].some(v => v && v.toLowerCase() === w),
        )
        if (items.length > 1)
          throw new Error(
            `"${word}" names ${items.length} sessions (${items.map(i => i.pane || i.key).join(', ')}): give its pane`,
          )
        const item = items[0] ?? itemInPane(all, word)
        if (!item) return byKey()
        const party = handedParty(item, word)
        if (party.key === item.key) foundLanes.set(item.key, itemLane(item, c))
        return party
      }
      if (!c.nodes) return localFind()
      const { LOCAL, nodesConfig, parseNodeKey } = await import('../core/nodes.ts')
      const nodesCfg = nodesConfig(c.nodes, (await import('node:os')).hostname())
      if (!nodesCfg) return localFind()
      // Master with `nodes` (#693): resolve against the board aggregate (or local + offline node
      // snapshots when the web board is not running) using the same rules as `board send`, falling
      // back to paneless non-sleeping local cards that `--to` used to resolve before `nodes`.
      boardPayload ??= c.web === false ? Promise.resolve(null) : c === cfg ? boardAnswer() : fetchBoard(c.port)
      const body = await boardPayload
      const A = await import('../core/agent-send.ts')
      let own = ''
      let allItems: unknown[]
      if (body) {
        own = A.ownDeviceOf(body)
        allItems = Array.isArray(body.items) ? body.items : []
      } else {
        const { createDeviceStore } = await import('../adapters/node-store.ts')
        const { nodePart } = await import('../core/node-items.ts')
        const store = createDeviceStore()
        const remote = Object.entries(nodesCfg.devices).flatMap(([id, dev]) => {
          if (id === LOCAL || dev.revoked) return []
          const snap = store.snapshot(id)
          return snap ? (nodePart(snap.part, id)?.items ?? []) : []
        })
        own = nodesCfg.id
        allItems = [...(await sessions()), ...remote]
      }
      const hit =
        A.resolveTarget(A.targetsOf(allItems, own), word, own) ??
        A.resolveTarget(A.targetsOf(allItems, own, { includePaneless: true }), word, own)
      if (hit && 'error' in hit) {
        const { ThreadError } = await import('../adapters/work-thread-store.ts')
        throw new ThreadError('ambiguous', hit.error)
      }
      if (hit) {
        const raw = allItems.find(i => isRecord(i) && i.key === hit.target.key)
        const item = isRecord(raw) ? raw : null
        const party = item && handedParty(item as unknown as Item, word)
        if (party && party.key !== hit.target.key) return party
        foundLanes.set(hit.target.key, itemLane(item, c))
        const { key, name } = hit.target
        return { kind: 'session', key, name, ...paneTerminal(key, item?.terminal) }
      }
      const inPane = itemInPane(allItems.filter(isRecord) as unknown as Item[], word)
      if (inPane) {
        const party = handedParty(inPane, word)
        if (party.key === inPane.key) foundLanes.set(inPane.key, itemLane(inPane, c))
        return party
      }
      const at = parseNodeKey(word)
      if (at && Object.hasOwn(nodesCfg.devices, at.device) && UUID.test(at.key))
        return { kind: 'session', key: word, name: keyName(word) }
      return byKey()
    },
    findNotify: async word => {
      const A = await import('../core/agent-send.ts')
      const { findNotifyTarget } = await import('../services/work-threads.ts')
      let own = ''
      let allItems: unknown[]
      if (c.nodes) {
        const { LOCAL, nodesConfig } = await import('../core/nodes.ts')
        const nodesCfg = nodesConfig(c.nodes, (await import('node:os')).hostname())
        if (nodesCfg) {
          boardPayload ??= c.web === false ? Promise.resolve(null) : c === cfg ? boardAnswer() : fetchBoard(c.port)
          const body = await boardPayload
          if (body) {
            own = A.ownDeviceOf(body)
            allItems = Array.isArray(body.items) ? body.items : []
          } else {
            const { createDeviceStore } = await import('../adapters/node-store.ts')
            const { nodePart } = await import('../core/node-items.ts')
            const store = createDeviceStore()
            const remote = Object.entries(nodesCfg.devices).flatMap(([id, dev]) => {
              if (id === LOCAL || dev.revoked) return []
              const snap = store.snapshot(id)
              return snap ? (nodePart(snap.part, id)?.items ?? []) : []
            })
            own = nodesCfg.id
            allItems = [...(await sessions()), ...remote]
          }
        } else {
          allItems = await sessions()
        }
      } else {
        allItems = await sessions()
      }
      return findNotifyTarget(allItems, word, own, scope(c))
    },
    sessionAgent: async key => {
      const { parseNodeKey } = await import('../core/node-key.ts')
      const paired = parseNodeKey(key)
      if (!paired) return (await sessions()).find(i => i.key === key && i.session === key)?.agent ?? null
      boardPayload ??= c.web === false ? Promise.resolve(null) : c === cfg ? boardAnswer() : fetchBoard(c.port)
      const body = await boardPayload
      if ((await import('../core/agent-send.ts')).offlineDevices(body).has(paired.device)) return null
      const item = Array.isArray(body?.items)
        ? body.items.find(i => isRecord(i) && i.key === key && i.session === paired.key)
        : null
      return item?.agent === CODEX_AGENT || item?.agent === CLAUDE_AGENT ? item.agent : null
    },
    sessionLane: async key => {
      if (foundLanes.has(key)) return foundLanes.get(key) ?? null
      return itemLane({ category: readCard(key)?.category, categorySet: true })
    },
    sessionByKey: async word => {
      const item = (await sessions()).find(i => i.key === word || i.session === word)
      return item ? itemParty(item) : null
    },
    setAsk: async (question, decision, entry, grant) => {
      if (!key) return undefined
      // Decisions (#487): the question's options and default with it, while config.json turns them on.
      if (!decision || !decisionsConfig(c.decisions)) {
        const since = Date.now()
        writeCard(key, {
          ask: question,
          askSince: since,
          by: 'agent',
          decision: '',
          ...(entry && { askEntry: { id: entry, since } }),
        })
        if (grant) noteCardGrant(key, grant)
        return undefined
      }
      const { askThreadDecision } = await import('./decisions-cli.ts')
      const line = askThreadDecision({ key, name, lane }, question, decision, Date.now())
      if (grant) noteCardGrant(key, grant)
      return line
    },
    // On a node (#781): the decision its master holds for this question, on this session's card.
    setNodeAsk: (question, decision, grant) => {
      if (!key) return
      writeCard(key, { ask: question, askSince: Date.now(), by: 'agent', decision: masterHeld(decision) })
      if (grant) noteCardGrant(key, grant)
    },
    settleAsk: async info => {
      const clearPlain = (who: string | undefined): void => {
        if (!who || !info.question) return
        const card = readCard(who)
        if (card && card.decision === undefined && card.ask === info.question) writeCard(who, { ask: '', askSince: '' })
      }
      if (!decisionsConfig(c.decisions)) {
        clearPlain(info.session ?? info.asker)
        return
      }
      const { settleThreadAsk } = await import('./decisions-cli.ts')
      const settled = settleThreadAsk(info.thread, Date.now(), {
        ...(info.session && { session: info.session }),
        by: key ? 'agent' : 'owner',
      })
      const plainKey = info.session ?? info.asker
      if (plainKey && !settled.includes(plainKey)) clearPlain(plainKey)
    },
    clearNodeAsk: settled => {
      if (!key) return
      const card = readCard(key)
      if (!card) return
      if (cardDecisionOf(card.decision)?.thread?.id === settled.thread) {
        writeCard(key, { ask: '', askSince: '', decision: '' })
      } else if (card.decision === undefined && settled.question && card.ask === settled.question) {
        writeCard(key, { ask: '', askSince: '' })
      }
    },
    // Case files (#488): where a case's sessions are now and their reminders, from the board's items
    // (asked of herdr once), the archive and the schedule; asked only by brief, and by show of a
    // thread that is a case (it has a reference or a state).
    ...(threadsConfig(c.threads)?.cases && {
      cases: (await import('../services/case-sessions.ts')).boardResolvers(sessions),
    }),
    reserveAsk: async spec => {
      if (!key || !decisionsConfig(c.decisions)) return undefined
      const { reserveThreadDecision } = await import('./decisions-cli.ts')
      return reserveThreadDecision({ key, name }, spec, Date.now())
    },
    releaseAsk: async reserved => (await import('./decisions-cli.ts')).releaseDecision(reserved),
    // --session names a session: whether it is the one running the command, asked only by what needs it.
    own: async () => !target || (await ownSession())?.key === key,
    decisions: decisionsConfig(c.decisions),
    openBoard: async key => {
      const { openWeb } = await import('../services/web-open.ts')
      const r = await openWeb(c, { thread: key })
      return r.ok ? { ok: true, url: r.url } : { ok: false, error: r.error }
    },
    // An entry of a shared thread (#394): the running board sends it (as the session's post, or the
    // owner's behind the passkey); without a board it waits in the database and goes when one runs.
    sendOut: async (thread, entry) => {
      const webPort = Number(c.port) || 12422
      try {
        const res = await localFetch(c)(`http://127.0.0.1:${webPort}/api/threads/${encodeURIComponent(thread)}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-board': '1' },
          body: JSON.stringify({ op: 'send', entry }),
          signal: AbortSignal.timeout(20_000),
        })
        if (res.status === 428) return { out: 'confirm' }
        const body = (await res.json().catch(() => null)) as Record<string, unknown> | null
        if (body && typeof body.out === 'string') return body as unknown as { out: string }
        return res.status === 409 ? { out: 'queued', why: 'sharing is off on the board' } : null
      } catch {
        return null
      }
    },
  }
  if (!closed) return context
  // A closed profile (#1642) hands work to the sessions of its own profile; another is not there.
  const view = closed
  return {
    ...context,
    closedFolder: () => closedFolder(view),
    findSession: async word => {
      const w = word.toLowerCase()
      const all = await closedItems(view)
      const hits = all.filter(i => [i.name, i.autoName, i.pane, i.session, i.key].some(v => v?.toLowerCase() === w))
      const item = hits.length === 1 ? hits[0] : itemInPane(all, word)
      return item ? handedParty(item, word) : null
    },
    findNotify: async word =>
      (await import('../services/work-threads.ts')).findNotifyTarget(await closedItems(view), word, '', scope(cfg)),
  }
}

/** `board secret request|status|cancel|requests|sinks` (#273, entrypoints/secret-cli.ts): the request goes on this session's card. */
async function secretCommand(): Promise<void> {
  const own = await ownSession()
  const { secretCmd } = await import('./secret-cli.ts')
  process.exitCode = await secretCmd(rest, {
    cfg,
    session: own ? { key: own.key, name: own.name ?? '' } : null,
    out: line => console.log(line),
  })
}

/** A flag's value: `--name value` in the command's words; undefined when it is not there. */
function option(name: string): string | undefined {
  const i = flagWords.indexOf(name)
  return i >= 0 ? flagWords[i + 1] : undefined
}

/** `board backup …` (#233): the backup of the board's database (services/backup.ts). */
async function backupCmd(): Promise<void> {
  // a node's database is the master's old one: its backups are the master's (#777)
  if (isNodeOnly(cfg)) throw new Error(await onNodeLine())
  const [op = 'status', arg] = words
  const backup = await import('../services/backup.ts')
  const { activeTargets, backupConfig, isTarget, problemSentence } = await import('../core/backup.ts')
  const c = backupConfig(cfg.backup)
  if (op === 'now') {
    const r = await backup.backupNow({ cfg, force: true })
    if (r.nothing) return console.log(t('backup.cli.nothing'))
    if (!r.sent.length && !r.failed.length) return console.log(t('backup.cli.noTargets'))
    for (const s of r.sent) console.log(t('backup.cli.sent', { target: s.target, name: s.name }))
    for (const f of r.failed) console.log(t('backup.cli.failed', { target: f.target, error: f.error }))
    if (r.failed.length) process.exitCode = 1
    return
  }
  if (op === 'status') {
    const v = backup.backupView(cfg)
    if (!v.needed) console.log(t('backup.cli.nothing'))
    for (const target of activeTargets(v.config)) {
      const s = v.states[target]
      const state = s?.lastOk ? t('backup.state.ok', { when: clock(s.lastOk) }) : t('backup.state.never')
      console.log(`${target} · ${state}${s?.error ? ` · ${t('backup.state.error', { error: s.error })}` : ''}`)
    }
    for (const p of v.problems) console.log(`! ${problemSentence(p, t)}`)
    if (v.problems.length) process.exitCode = 1
    return
  }
  if (op === 'list') {
    const targets = arg ? (isTarget(arg) ? [arg] : []) : activeTargets(c)
    if (!targets.length) throw new Error(arg ? t('backup.cli.usage') : t('backup.cli.noTargets'))
    for (const target of targets) {
      const list = await backup.listAt(target, c)
      console.log(t('backup.cli.list', { target, n: list.length }))
      for (const x of list) console.log(`  ${x.name}  ${Math.ceil(x.size / 1024)} KB`)
    }
    return
  }
  if (op === 'passphrase') {
    // never an argument (it would stay in the shell's history and the process list), never typed on a terminal here
    if (process.stdin.isTTY) throw new Error(t('backup.cli.usage'))
    const { readStdin } = await import('../adapters/stdin.ts')
    const [first = '', second = ''] = (await readStdin()).split(/\r?\n/)
    const r = await backup.setPassphrase(first, second)
    if (!r.ok) throw new Error(r.error)
    return console.log(t('backup.cli.passphraseSet'))
  }
  if (op === 'folder') {
    const { editBackup } = await import('../adapters/config-file.ts')
    if (arg === 'off') {
      const r = editBackup({ folder: null })
      if (!r.ok) throw new Error(r.error)
      backup.resetTarget('folder')
      return console.log(t('backup.cli.folderOff'))
    }
    if (!arg) throw new Error(t('backup.cli.usage'))
    const folder = resolve(arg)
    const { folderProblem } = await import('../adapters/backup-store.ts')
    const problem = folderProblem(folder)
    if (problem) throw new Error(t(problem, { folder }))
    const r = editBackup({ folder })
    if (!r.ok) throw new Error(r.error)
    backup.resetTarget('folder')
    return console.log(t('backup.cli.folderSet', { folder }))
  }
  if (op === 'test' && isTarget(arg)) {
    const r = await backup.testTarget(arg, cfg)
    if (!r.ok) throw new Error(r.error ?? '')
    return console.log(t('backup.tested', { name: r.name ?? '' }))
  }
  throw new Error(t('backup.cli.usage'))
}

/** What `board backup` and `board db` say on a node (#777): the machine that holds the database, by name. */
async function onNodeLine(): Promise<string> {
  let master: string | null = null
  try {
    const { createNodeStore } = await import('../adapters/node-store.ts')
    const { pickNodeMaster } = await import('../core/nodes.ts')
    const n = nodeConfig(cfg.node)
    if (n) master = pickNodeMaster(n.id, createNodeStore().list(), new Set())?.name || null
  } catch {}
  return master ? t('backup.cli.onNode', { master }) : t('backup.cli.onNodeUnnamed')
}

/** `board db restore …` (#233) and `board db rekey …` (#696). */
async function dbCmd(): Promise<void> {
  // restore and rekey write the database a node no longer serves (#777)
  if (isNodeOnly(cfg)) throw new Error(await onNodeLine())
  const [op] = words
  if (op === 'rekey') return dbRekeyCmd()
  if (op !== 'restore') throw new Error(t('backup.cli.restoreUsage'))
  const backup = await import('../services/backup.ts')
  const { activeTargets, backupConfig, isTarget } = await import('../core/backup.ts')
  const target = option('--target')
  const file = option('--file')
  const name = option('--snapshot')
  const passFile = option('--passphrase-file')
  if (target !== undefined && !isTarget(target)) throw new Error(t('backup.cli.restoreUsage'))
  if (!target && !file) {
    const c = backupConfig(cfg.backup)
    const targets = activeTargets(c)
    if (!targets.length) throw new Error(t('backup.cli.noTargets'))
    for (const tg of targets) {
      const list = await backup.listAt(tg, c)
      console.log(t('backup.cli.list', { target: tg, n: list.length }))
      for (const x of list.slice(-10)) console.log(`  ${x.name}  ${Math.ceil(x.size / 1024)} KB`)
    }
    return console.log(t('backup.cli.restoreUsage'))
  }
  const { passphraseFrom } = await import('../core/backup-file.ts')
  let passphrase: string | null = null
  if (passFile) passphrase = passphraseFrom(readFileSync(passFile))
  else if (flagWords.includes('--passphrase-stdin')) {
    // never typed on a terminal here (it would show): piped, as `board backup passphrase` takes it
    if (process.stdin.isTTY) throw new Error(t('backup.cli.restoreUsage'))
    const { readStdin } = await import('../adapters/stdin.ts')
    passphrase = passphraseFrom(Buffer.from(await readStdin()))
  }
  const webPort = Number(cfg.port) || 12422
  // what was newer and did not open: the hours it held are not in what was restored
  const passedOver = (skipped: readonly { name: string; why: string }[]) => {
    for (const x of skipped)
      console.log(t('backup.cli.skipped', { name: x.name, why: x.why.startsWith('backup.') ? t(x.why) : x.why }))
  }
  const r = await backup
    .restore({
      from: file ? { file: resolve(file) } : { target: target as 'folder' | 'server', ...(name && { name }) },
      cfg,
      passphrase,
      by: 'user',
      replaceFile: flagWords.includes('--replace-file'),
      boardRunning: async () => {
        try {
          await fetch(`http://127.0.0.1:${webPort}/api/hello`, { signal: AbortSignal.timeout(1500) })
          return true
        } catch {
          return false
        }
      },
    })
    .catch((err: unknown) => {
      // nothing taken: what it passed over is said before why
      if (err instanceof backup.BackupError) passedOver(err.skipped)
      throw err
    })
  passedOver(r.skipped)
  if (!r.inPlace) {
    console.log(t('backup.cli.restoredFile', { from: r.from, aside: r.aside ?? '' }))
    if (r.unchecked) console.log(t('backup.cli.unchecked', { aside: r.aside ?? '' }))
    return
  }
  console.log(t('backup.cli.restored', { from: r.from, before: r.before ?? '-' }))
}

const DB_REKEY_USAGE = 'usage: board db rekey --from <old> --to <new> [--dry-run] [--json]'

/** `board db rekey --from <old> --to <new> [--dry-run] [--json]` (#696). */
async function dbRekeyCmd(): Promise<void> {
  const restArgs = flagWords.slice(1)
  if (words.length !== flagWords.length) throw new Error(DB_REKEY_USAGE)
  let from: string | undefined
  let to: string | undefined
  let dryRun = false
  let json = false
  for (let i = 0; i < restArgs.length; i++) {
    const w = restArgs[i] ?? ''
    if (w === '--dry-run') {
      dryRun = true
    } else if (w === '--json') {
      json = true
    } else if (w === '--from' || w.startsWith('--from=')) {
      if (from !== undefined) throw new Error(DB_REKEY_USAGE)
      const val = w === '--from' ? restArgs[++i] : w.slice('--from='.length)
      if (!val || val.startsWith('--')) throw new Error(DB_REKEY_USAGE)
      from = val
    } else if (w === '--to' || w.startsWith('--to=')) {
      if (to !== undefined) throw new Error(DB_REKEY_USAGE)
      const val = w === '--to' ? restArgs[++i] : w.slice('--to='.length)
      if (!val || val.startsWith('--')) throw new Error(DB_REKEY_USAGE)
      to = val
    } else {
      throw new Error(DB_REKEY_USAGE)
    }
  }
  const { formatRekeyReport, validateRekeyDevices } = await import('../core/db-rekey.ts')
  const checked = validateRekeyDevices(from, to)
  if (!checked.ok) throw new Error(`${checked.error}\n${DB_REKEY_USAGE}`)
  const { rekeyBoard } = await import('../services/db-rekey.ts')
  const report = rekeyBoard({ from: checked.from, to: checked.to, dryRun, by: 'user' })
  if (json) console.log(JSON.stringify(report, null, 2))
  else console.log(formatRekeyReport(report).join('\n'))
}

async function tunnel(): Promise<void> {
  const [op = 'status'] = words
  const webPort = Number(cfg.port) || 12422
  // The settings' checks speak the board's language; this command speaks English.
  // biome-ignore lint/correctness/useHookAtTopLevel: a language setter, not a React hook
  useLanguage('en')
  const conf = tunnelConfig(cfg.tunnel)
  /** Why the tunnel cannot run now: the first setting that does not check out, or the login not set up; null when it can. */
  const blocked = async (): Promise<string | null> => {
    const problem = tunnelProblems(conf, boardPorts(cfg.remote, webPort))[0]
    if (problem) return problem.message
    const { accessReady } = await import('../adapters/access-store.ts')
    return accessReady() ? null : 'Set up the password and the code first: Settings → Remote access… on the web board'
  }
  if (op === 'on') {
    const why = await blocked()
    if (why) throw new Error(why)
    const r = setTunnelOn(true)
    if (!r.ok) throw new Error(r.error)
    return console.log('ok · tunnel on: the board opens it in a few seconds; `board tunnel` says how it stands')
  }
  if (op === 'off') {
    const r = setTunnelOn(false)
    if (!r.ok) throw new Error(r.error)
    return console.log('ok · tunnel off')
  }
  if (op === 'test') return tunnelTest(webPort, conf.domain ? publicOrigin(conf) : '')
  if (op !== 'status') throw new Error('usage: board tunnel [on | off | test]')
  const { boardAccessView } = await import('../services/tunnel-facts.ts')
  const view = await boardAccessView(webPort, localFetch(cfg))
  if (!view) return console.log(conf.on ? 'tunnel on · the board does not run' : TUNNEL_OFF)
  const { settings, status: s, ssh } = view.tunnel
  if (!settings.on) return console.log(TUNNEL_OFF)
  const lines = [`tunnel ${s.state} since ${clock(s.since)}${settings.domain ? ` · ${publicOrigin(settings)}` : ''}`]
  // on, and the board has not started it: what holds it, as `board tunnel on` would say
  const why = s.state === 'off' ? await blocked() : null
  if (why) lines.push(`not started: ${why}`)
  if (s.state === 'reconnecting')
    lines.push(`attempt ${s.attempt ?? 1}, next try ${clock(s.nextAt ?? s.since, true)}: ${s.error ?? ''}`)
  if (s.state === 'error') {
    lines.push(`error: ${s.error ?? ''}`)
    if (s.hint) lines.push(`fix: ${t(`tunnel.hint.${s.hint}`)}`)
  }
  if (s.probe && !s.probe.ok) lines.push(`warning: the domain did not reach this board: ${s.probe.detail}`)
  lines.push(`socket ${settings.socket} · ssh ${ssh ?? 'not found'}`)
  console.log(lines.join('\n'))
}

/** What `board login link` says when a login is set already, on stderr: stdout is for the link alone. */
const LOGIN_SET = 'a login is set: `board login reset` clears it and prints a new link'

/**
 * `board login [link | reset]` on the board's own server (core/on-server.ts, services/first-login.ts):
 * the first login's one-time link on stdout, alone on its line, for the installer to show. link
 * makes a fresh code while no login is set, and exits with 3 when one is; reset clears the
 * password, the code and the passkeys, has the running board end every login, and prints a new
 * link. Both refuse on a PC (exit 1). In English, whatever language the board speaks.
 */
async function login(): Promise<void> {
  const [op = ''] = rest
  // biome-ignore lint/correctness/useHookAtTopLevel: a language setter, not a React hook
  useLanguage('en')
  if (op !== 'link' && op !== 'reset') throw new Error('usage: board login [link | reset]')
  const mode = serverModeOf(cfg.serverMode)
  if (!mode) throw new Error('board login is for the board on its own server: config.json has no serverMode')
  const problem = serverModeProblems(mode)[0]
  if (problem) throw new Error(`serverMode.${problem.field}: ${problem.message}`)
  const { accessReady } = await import('../adapters/access-store.ts')
  const { newSetupLink, resetLogin } = await import('../services/first-login.ts')
  if (op === 'link') {
    if (accessReady()) {
      console.error(`board: ${LOGIN_SET}`)
      process.exitCode = 3
      return
    }
    return console.log(newSetupLink(mode.domain))
  }
  const answered = await resetLogin(Number(cfg.port) || 12422, localFetch(cfg))
  console.error(
    `ok · the password, the code and the passkeys cleared, every login ended${answered ? '' : ' (the board does not run)'}; the link below sets a new login`,
  )
  console.log(newSetupLink(mode.domain))
}

/** `board tunnel test`: Test connection on the running board, a line for each step; one that failed exits with 1. `origin`: the domain's ('' for none). */
async function tunnelTest(webPort: number, origin: string): Promise<void> {
  let res: Response
  try {
    res = await localFetch(cfg)(`http://127.0.0.1:${webPort}/api/access`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-board': '1' },
      body: JSON.stringify({ op: 'test' }),
      signal: AbortSignal.timeout(60_000),
    })
  } catch (err) {
    if (err instanceof Error && err.name === 'TimeoutError') throw new Error('Test connection took longer than 60 s')
    throw new Error(NO_BOARD)
  }
  const body: unknown = await res.json().catch(() => null)
  const given: unknown[] = isRecord(body) && body.ok === true && Array.isArray(body.steps) ? body.steps : []
  const steps = given.filter(isStep)
  if (!steps.length || steps.length !== given.length)
    throw new Error(String((isRecord(body) && body.error) || `the web board answered ${res.status}`))
  const label: Record<TestStep['id'], string> = {
    ssh: 'ssh and the key',
    forward: 'the server takes the forward',
    domain: origin ? `through ${origin}` : 'through the domain',
  }
  const lines: string[] = []
  for (const step of steps) {
    const mark = step.ok === true ? '✓' : step.ok === false ? '✗' : '–'
    // a detail the label says already (the domain) is left out
    const detail = step.detail && !label[step.id].includes(step.detail) ? `: ${step.detail}` : ''
    lines.push(`${mark} ${label[step.id]}${detail}`)
    if (step.ok === false && step.hint) lines.push(`  ${t(`tunnel.hint.${step.hint}`)}`)
  }
  console.log(lines.join('\n'))
  if (steps.some(step => step.ok === false)) process.exitCode = 1
}

function flagValue(flag: string): string | null {
  const idx = flagWords.indexOf(flag)
  if (idx < 0) return null
  const value = flagWords[idx + 1]
  if (value === undefined || value.startsWith('--')) throw new Error(`missing ${flag.slice(2)}`)
  return value
}

/** `asked`: the conversation it is about, when that is not the card's own but one a node's MokuPilot day had before. */
type RemoteCallTarget = { key: string; device: string; name: string; asked?: string }

/** The node's MokuPilot day that went on from the conversation `word` (#1537): its node has that one's receipts. */
async function dayAfter(word: string): Promise<RemoteCallTarget | null> {
  const body = cfg.web === false ? null : await boardAnswer()
  for (const i of Array.isArray(body?.items) ? body.items : []) {
    if (!isRecord(i) || typeof i.key !== 'string' || !Array.isArray(i.dayFrom)) continue
    const at = parseNodeKey(i.key)
    if (at && i.dayFrom.some(k => typeof k === 'string' && (k === word || parseNodeKey(k)?.key === word))) {
      const name = typeof i.name === 'string' ? i.name : i.key
      return { key: i.key, device: at.device, name, asked: parseNodeKey(word)?.key ?? word }
    }
  }
  return null
}

/**
 * Resolve a `call-start` / `call-report` `--session` target when this board is a master or node,
 * returning remote target info when the session runs on another device. Plain standalone boards
 * return `null` immediately with no extra lookups. A conversation a node's day had before is that day's
 * when no session has the id (#1544), unless `receipt` finds one here: the report was queued here then.
 */
async function resolveRemoteCallTarget(
  rawTarget: string,
  receipt: () => Receipt | null,
): Promise<RemoteCallTarget | null> {
  if (!nodeConfig(cfg.node) && masterNodes()) {
    const hit = await matchMasterSession(rawTarget)
    if (hit.kind === 'remote') return { key: hit.key, device: hit.device, name: hit.name }
    if (hit.kind === 'ambiguous') throw new Error(hit.error)
    if (hit.kind === 'local') return null
    const day = receipt() ? null : await dayAfter(rawTarget)
    if (day) return day
    const at = parseNodeKey(rawTarget)
    if (at && at.device !== masterNodes()?.id) throw new Error(`no session "${rawTarget}" on the board`)
    return null
  }
  const node = nodeConfig(cfg.node)
  if (!node) return null
  const at = parseNodeKey(rawTarget)
  if (at && at.device !== node.id) return { key: rawTarget, device: at.device, name: rawTarget }
  const bare = (at ? at.key : rawTarget).toLowerCase()
  const localItems = await collect(deps).catch((): Item[] => [])
  const isLocal =
    localItems.some(i => [i.key, i.session].some(v => v && v.toLowerCase() === bare)) ||
    liveSessions().has(at ? at.key : rawTarget)
  if (isLocal) return null
  if (cfg.web !== false) {
    try {
      const look = await foreignBoardLookup(node.id)
      const m = look.match(rawTarget)
      if (m && 'error' in m) throw new Error(m.error)
      if (m) {
        return {
          key: m.key,
          device: parseNodeKey(m.key)?.device ?? '',
          name: look.nameOf(m.key) || rawTarget,
        }
      }
    } catch (err) {
      if (at) throw err
      if (err instanceof Error && /fits \d+ sessions/.test(err.message)) throw err
    }
  }
  return null
}

/**
 * What a call says to a session on another device. To a conversation a node's MokuPilot day had before it
 * goes by that one's own address (#1544), which only a board that takes it for the day answers: an older
 * one has no such session, so nothing is queued there, and sent again it is no second report.
 */
function postCall(
  { key, device, name, asked }: RemoteCallTarget,
  action: 'callstart' | 'callend' | 'callreport',
  body: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  if (!asked) return postRemoteSession(key, action, body, device, name)
  const gone = `node "${device}" does not take it for an earlier conversation of its MokuPilot day, nothing was queued: update the board there and send it again`
  return postRemoteSession(nodeKey(device, asked), action, body, device, name, gone)
}

async function resolveLocalCallSession(
  session: string,
  harness?: CallHarness | null,
): Promise<{ item: Item | null; name: string; cwd?: string }> {
  let item: Item | null = null
  try {
    item = (await collect(deps)).find(i => i.key === session || i.session === session) ?? null
  } catch {}
  if (harness === 'agy') {
    const agyItem = item && isAgyItem(item) ? item : null
    const name = agyItem?.name ?? item?.name ?? deps.agy.sessionTitle(session) ?? ''
    const cwd = agyItem?.cwd || item?.cwd || deps.agy.sessionCwd(session) || undefined
    return { item: agyItem ?? item, name, ...(cwd && { cwd }) }
  }
  const claudeName =
    item?.name ?? deps.homes.liveSessions(deps.profiles().list.map(p => p.dir)).get(session)?.session.name ?? ''
  if (harness !== 'claude' && !item && !claudeName && deps.agy.hasConversation(session)) {
    const cwd = deps.agy.sessionCwd(session) || undefined
    return { item: null, name: deps.agy.sessionTitle(session) || '', ...(cwd && { cwd }) }
  }
  const cwd = item?.cwd || undefined
  return { item, name: claudeName, ...(cwd && { cwd }) }
}

/**
 * Resolve `board call-end --call-id <id>` on a master across remote nodes when `--session` is omitted
 * and no local receipt or card wait carries `callId`. Plain standalone and node boards skip this.
 */
async function tryRemoteCallEnd(
  callId: string,
  payload: Record<string, unknown>,
  statusOnly: boolean,
): Promise<Record<string, unknown> | null> {
  if (nodeConfig(cfg.node) || !masterNodes() || cfg.web === false) return null
  const board = await boardAnswer()
  if (!board || !Array.isArray(board.items)) return null
  const { boardCall, relayLine } = await import('./node-remote-cli.ts')
  const remoteItems: { key: string; name: string; matchedWait: boolean }[] = []
  for (const raw of board.items) {
    if (!isRecord(raw) || typeof raw.key !== 'string') continue
    const at = parseNodeKey(raw.key)
    if (!at) continue
    const matchedWait = Array.isArray(raw.callIds) && raw.callIds.includes(callId)
    remoteItems.push({
      key: raw.key,
      name: typeof raw.name === 'string' && raw.name ? raw.name : raw.key,
      matchedWait,
    })
  }
  remoteItems.sort((a, b) => Number(b.matchedWait) - Number(a.matchedWait))
  for (const entry of remoteItems) {
    const r = await boardCall(cfg.port, `/api/session/${encodeURIComponent(entry.key)}/callend`, {
      ask: localFetch(cfg),
      method: 'POST',
      body: statusOnly ? { status: true, callId } : entry.matchedWait ? payload : { ...payload, onlyIfKnown: true },
    })
    if (!r) continue
    if (entry.matchedWait) {
      const plain = relayLine(r)
      if (plain) throw new Error(`${entry.name}: ${plain}`)
      if (r.body.ok !== true) {
        const rawErr = typeof r.body.error === 'string' && r.body.error ? r.body.error : `HTTP ${r.status}`
        throw new Error(`${entry.name}: ${rawErr}`)
      }
      return { ...r.body, _remoteName: entry.name, _remoteDevice: parseNodeKey(entry.key)?.device ?? '' }
    }
    if (r.status === 200 && r.body.ok === true && (r.body.found === true || isRecord(r.body.receipt))) {
      return { ...r.body, _remoteName: entry.name, _remoteDevice: parseNodeKey(entry.key)?.device ?? '' }
    }
  }
  return null
}

/**
 * Notify the source session that a fork of it went into a MokuPilot call (#1008): queued as a
 * schedule entry of kind 'call-start', due now and sent once free (waking if asleep), and sets the
 * card waiting on the call until the matching `call-report` or `call-end` clears it.
 */
async function callStart(): Promise<void> {
  const usage =
    'usage: board call-start --session <session id> [--fork <fork session id>] [--title "<title>"] --start <ISO time> [--call-id <stable-id>] [--harness claude|agy]'
  const parsedKey = target ? parseNodeKey(target) : null
  const session = parsedKey ? parsedKey.key : target
  if (!target || !session || !UUID.test(session)) throw new Error(`${usage}; the session id is a UUID`)
  const callId = flagValue('--call-id') ?? undefined
  if (flagWords.includes('--status')) {
    if (!callId) throw new Error('--status requires --call-id')
    callStartIdentity(session, callId)
    const remote = await resolveRemoteCallTarget(target, () => getReceipt(session, callId, 'start'))
    if (remote) {
      const ask = { status: true, callId, ...(remote.asked && { session: remote.asked }) }
      const r = await postRemoteSession(remote.key, 'callstart', ask, remote.device, remote.name)
      if (!isRecord(r.receipt)) throw new Error('no receipt for this session and call-id')
      return printCallStartReceipt(r.receipt as Parameters<typeof printCallStartReceipt>[0])
    }
    const receipt = getReceipt(session, callId, 'start')
    if (!receipt) throw new Error('no receipt for this session and call-id')
    return printCallStartReceipt(formatCallStartReceiptJson(receipt))
  }
  const fork = flagValue('--fork') ?? undefined
  const title = flagValue('--title') ?? undefined
  const start = flagValue('--start')
  const harness = flagValue('--harness') ?? undefined
  if (!start) throw new Error(usage)
  const parsed = parseCallStartInput({ session, fork, title, start, callId, harness })
  if ('error' in parsed) throw new Error(`${usage}; ${parsed.error}`)
  const remote = await resolveRemoteCallTarget(target, () => (callId ? getReceipt(session, callId, 'start') : null))
  if (remote) {
    const res = await postCall(remote, 'callstart', {
      ...(parsed.fork !== undefined && { fork: parsed.fork }),
      ...(parsed.title !== undefined && { title: parsed.title }),
      start: parsed.start,
      ...(parsed.callId && { callId: parsed.callId }),
      ...(parsed.harness && { harness: parsed.harness }),
    })
    if (parsed.callId && isRecord(res.receipt)) {
      return printCallStartReceipt({
        ...(res.receipt as Parameters<typeof printCallStartReceipt>[0]),
        ...(typeof res.updated === 'boolean' && { updated: res.updated }),
      })
    }
    return console.log(
      `ok · call start ${String(res.id)} for ${remote.name || session.slice(0, 8)} (on node ${remote.device}), typed in once the session is free`,
    )
  }
  const resolved = await resolveLocalCallSession(session, parsed.harness)
  const r = enqueueCallStart(parsed, { ...resolved, zone })
  if (r.receipt) return printCallStartReceipt(formatCallStartReceiptJson(r.receipt, r.updated))
  console.log(
    `ok · call start ${r.id} for ${resolved.name || session.slice(0, 8)}, typed in once the session is free · cancel: board unschedule ${r.id}${await schedulerNote()}`,
  )
}

/**
 * Close a MokuPilot call that ended without producing a report (#1008): clears that call's wait
 * on the card and queues one short end line once (idempotent by `--call-id`).
 */
async function callEnd(): Promise<void> {
  const usage =
    'usage: board call-end --call-id <stable-id> [--session <session id>] [--reason discarded|no-report] [--harness claude|agy]'
  const parsedKey = target ? parseNodeKey(target) : null
  const explicitSession = parsedKey ? parsedKey.key : target
  const callId = flagValue('--call-id') ?? undefined
  const reason = flagValue('--reason') ?? undefined
  const harness = flagValue('--harness') ?? undefined
  const parsed = parseCallEndInput({
    ...(explicitSession !== undefined && { session: explicitSession }),
    ...(callId !== undefined && { callId }),
    ...(reason !== undefined && { reason }),
    ...(harness !== undefined && { harness }),
  })
  if ('error' in parsed) throw new Error(`${usage}; ${parsed.error}`)
  const statusOnly = flagWords.includes('--status')

  if (target && explicitSession) {
    if (statusOnly) {
      callEndIdentity(explicitSession, parsed.callId)
      const remote = await resolveRemoteCallTarget(target, () => getReceipt(explicitSession, parsed.callId, 'end'))
      if (remote) {
        const r = await postRemoteSession(
          remote.key,
          'callend',
          { status: true, callId: parsed.callId, ...(remote.asked && { session: remote.asked }) },
          remote.device,
          remote.name,
        )
        if (!isRecord(r.receipt)) throw new Error('no receipt for this session and call-id')
        return printCallStartReceipt(r.receipt as Parameters<typeof printCallStartReceipt>[0])
      }
      const receipt = getReceipt(explicitSession, parsed.callId, 'end')
      if (!receipt) throw new Error('no receipt for this session and call-id')
      return printCallStartReceipt(formatCallStartReceiptJson(receipt))
    }
    const remote = await resolveRemoteCallTarget(target, () => getReceipt(explicitSession, parsed.callId, 'end'))
    if (remote) {
      const res = await postCall(remote, 'callend', {
        callId: parsed.callId,
        ...(parsed.reason && { reason: parsed.reason }),
        ...(parsed.harness && { harness: parsed.harness }),
      })
      if (isRecord(res.receipt)) {
        return printCallStartReceipt(res.receipt as Parameters<typeof printCallStartReceipt>[0])
      }
      return console.log(
        `ok · call end ${String(res.id)} for ${remote.name || explicitSession.slice(0, 8)} (on node ${remote.device})`,
      )
    }
    const resolved = await resolveLocalCallSession(explicitSession, parsed.harness)
    const r = enqueueCallEnd({ ...parsed, session: explicitSession }, resolved)
    return printCallStartReceipt(formatCallStartReceiptJson(r.receipt))
  }

  // --session omitted: resolve locally from start receipts or active card callWaits, then master remote sessions.
  const startHit = findCallStartByCallId(parsed.callId)
  if (startHit && 'ambiguous' in startHit) {
    throw new Error(
      `call-id "${parsed.callId}" matches multiple sessions (${startHit.ambiguous.join(', ')}); pass --session`,
    )
  }
  const cardHits = findCardCallWaitByCallId(parsed.callId)
  if (!startHit && cardHits.length > 1) {
    throw new Error(
      `call-id "${parsed.callId}" matches multiple cards (${cardHits.map(h => h.cardKey).join(', ')}); pass --session`,
    )
  }
  let localSession = startHit?.receipt.session
  let matchedCardItem: Item | null = null
  const firstHit = cardHits[0]
  if (!localSession && firstHit) {
    try {
      matchedCardItem = (await collect(deps)).find(i => i.key === firstHit.cardKey) ?? null
    } catch {}
    localSession = matchedCardItem?.session ?? firstHit.cardKey
  }
  if (localSession) {
    if (statusOnly) {
      const receipt = getReceipt(localSession, parsed.callId, 'end')
      if (!receipt) throw new Error('no receipt for this call-id')
      return printCallStartReceipt(formatCallStartReceiptJson(receipt))
    }
    const resolved = await resolveLocalCallSession(localSession, parsed.harness)
    const item = resolved.item ?? matchedCardItem
    const r = enqueueCallEnd({ ...parsed, session: localSession }, { ...resolved, item })
    return printCallStartReceipt(formatCallStartReceiptJson(r.receipt))
  }
  const remoteHit = await tryRemoteCallEnd(
    parsed.callId,
    {
      callId: parsed.callId,
      ...(parsed.reason && { reason: parsed.reason }),
      ...(parsed.harness && { harness: parsed.harness }),
    },
    statusOnly,
  )
  if (remoteHit) {
    if (isRecord(remoteHit.receipt)) {
      return printCallStartReceipt(remoteHit.receipt as Parameters<typeof printCallStartReceipt>[0])
    }
    return console.log(`ok · call end ${String(remoteHit.id)} for ${String(remoteHit._remoteName || parsed.callId)}`)
  }
  throw new Error(
    statusOnly
      ? 'no receipt for this call-id'
      : `no active or started call with call-id "${parsed.callId}"; pass --session to target a session directly`,
  )
}

/**
 * A MokuPilot call's results for the session it was a fork of (MokuPilot runs this once its
 * protocol is ready, from outside any pane): queued as a schedule entry of kind 'call', due now
 * and sent once the session is free, so it never cuts into a turn; a sleeping session is woken,
 * and with no board running it goes out once one runs. The scheduler frames it as information
 * (core/schedule-rules.ts promptOf), not as work to start. With --report-id it is retry-safe
 * (adapters/call-receipts.ts): the answer is its receipt as JSON, and the same report again is
 * that receipt, not another entry; --status shows the receipt.
 */
async function callReport(): Promise<void> {
  const usage =
    'usage: board call-report --session <session id> --file <report.md> [--report-id <stable-id>] [--call-id <stable-id>] [--harness claude|agy]'
  const parsedKey = target ? parseNodeKey(target) : null
  const session = parsedKey ? parsedKey.key : target
  if (!target || !session || !UUID.test(session)) throw new Error(`${usage}; the session id is a UUID`)
  const ri = flagWords.indexOf('--report-id')
  const reportId = ri >= 0 ? flagWords[ri + 1] : null
  if (ri >= 0 && (!reportId || reportId.startsWith('--'))) throw new Error('missing report-id')
  if (reportId) reportIdentity(session, reportId)
  const callIdRaw = flagValue('--call-id')
  if (callIdRaw !== null && !CALL_ID_RE.test(callIdRaw)) throw new Error(`bad call-id "${callIdRaw}"`)
  const callId = callIdRaw ?? undefined
  const harnessRaw = flagValue('--harness')
  let harness: CallHarness | undefined
  if (harnessRaw !== null) {
    const h = parseHarnessFlag(harnessRaw)
    if (h && typeof h === 'object' && 'error' in h) throw new Error(h.error)
    harness = h ?? undefined
  }
  if (flagWords.includes('--status')) {
    if (!reportId) throw new Error('--status requires --report-id')
    const remote = await resolveRemoteCallTarget(target, () => getReceipt(session, reportId))
    if (remote) {
      const r = await postRemoteSession(
        remote.key,
        'callreport',
        { status: true, reportId, ...(remote.asked && { session: remote.asked }) },
        remote.device,
        remote.name,
      )
      if (!isRecord(r.receipt)) throw new Error('no receipt for this session and report-id')
      return printReceipt(r.receipt as ReportReceiptJson)
    }
    const receipt = getReceipt(session, reportId)
    if (!receipt) throw new Error('no receipt for this session and report-id')
    return printReceipt(reportReceiptJson(receipt))
  }
  const fi = flagWords.indexOf('--file')
  const file = fi >= 0 ? (flagWords[fi + 1] ?? '') : ''
  if (!file) throw new Error(usage)
  let report: string
  try {
    report = reportId ? readReport(file) : readFileSync(file, 'utf8')
  } catch (err) {
    const e = err as NodeJS.ErrnoException
    throw new Error(`cannot read the report ${file}: ${e.code || e.message}`)
  }
  report = report
    .replace(/^\uFEFF/, '')
    .replace(/\r\n?/g, '\n')
    .trim()
  if (!report) throw new Error(`the report ${file} is empty`)
  const remote = await resolveRemoteCallTarget(target, () => (reportId ? getReceipt(session, reportId) : null))
  if (remote) {
    const res = await postCall(remote, 'callreport', {
      report,
      ...(reportId && { reportId }),
      ...(callId && { callId }),
      ...(harness && { harness }),
    })
    if (reportId && isRecord(res.receipt)) return printReceipt(res.receipt as ReportReceiptJson)
    return console.log(
      `ok · call report ${String(res.id)} for ${remote.name || session.slice(0, 8)} (on node ${remote.device}), typed in once the session is free`,
    )
  }
  const contentHash = reportHash(report)
  if (report.length > MAX_REPORT) {
    const note = `\n\n[the report goes on; all of it: ${file}]`
    report = `${report.slice(0, MAX_REPORT - note.length).trimEnd()}${note}`
  }
  // The board's own idea of the session, when herdr answers: its name for the schedule, and its
  // pane and folder, which find it again after /clear. Also falls back to agy conversations.
  const resolved = await resolveLocalCallSession(session, harness)
  const item = resolved.item
  const name = resolved.name
  const now = Date.now()
  const fields: NewEntry = {
    key: reportId ? session.toLowerCase() : (item?.key ?? session),
    name,
    ...(item?.pane && { pane: item.pane }),
    ...((item?.cwd ?? resolved.cwd) && { cwd: item?.cwd ?? resolved.cwd }),
    ...(harness && { harness }),
    kind: 'call',
    idle: true,
    text: report,
    at: now,
    next: now,
    by: 'mokupilot',
  }
  if (reportId) {
    const identity = reportIdentity(session, reportId, contentHash)
    const receipt = enqueueReport(identity, {
      findEntry: key => listEntries().find(e => isRecord(e.receipt) && e.receipt.key === key),
      createEntry: receipt => addEntry({ ...fields, receipt }),
    })
    if (!receipt.reused) clearCallStartWaitForSession(session, item?.key, callId)
    return printReceipt(reportReceiptJson(receipt))
  }
  const e = addEntry(fields)
  clearCallStartWaitForSession(session, item?.key, callId)
  console.log(
    `ok · call report ${e.id} for ${name || session.slice(0, 8)}, typed in once the session is free · cancel: board unschedule ${e.id}${await schedulerNote()}`,
  )
}

/** The agent's browser as an MCP server, on the board's own server (services/browser-mcp.ts); exits when Claude closes it. */
async function browserMcp(): Promise<void> {
  if (!onServer(cfg)) throw new Error("browser-mcp: the agents' browsers are on the board's own server only")
  const { paneOf: sessionPane, runWrapper } = await import('../services/browser-mcp.ts')
  const { desktopDir, devtoolsMcpBin } = await import('../adapters/desktop-files.ts')
  const pane = sessionPane()
  if (!pane) throw new Error('browser-mcp: no herdr pane (HERDR_PANE_ID); it runs in a session in herdr')
  const bin = devtoolsMcpBin()
  if (!bin)
    throw new Error('browser-mcp: chrome-devtools-mcp is not in place: herdr plugin action invoke agent-board.install')
  const hold = Number(process.env.BOARD_BROWSER_HOLD_MS)
  const code = await runWrapper({
    pane,
    origin: `http://127.0.0.1:${Number(cfg.port) || 12422}`,
    fetch: localFetch(cfg),
    key: readLocalKey(),
    runDir: join(desktopDir(), 'run'),
    bin,
    ...(hold > 0 && { holdMs: hold }),
  })
  process.exit(code)
}

/** `board browser ask|profile|open|run`: this session's own browser on the board's server, through the board. */
async function browser(): Promise<void> {
  const [what, ...words] = rest
  const usage =
    'usage: board browser ask <text> | board browser profile [<name>] | board browser open <url> [--ask <text>] | board browser run [--ask <text>] -- <program> [args...] | board browser login [--fields username,password,totp] [--enter] [--username <name>] [--site <domain>] [--no-wait]'
  if (what !== 'ask' && what !== 'profile' && what !== 'open' && what !== 'run' && what !== 'login')
    throw new Error(usage)
  if (!onServer(cfg)) throw new Error("board browser: the agents' browsers are on the board's own server only")
  const pane = process.env.HERDR_PANE_ID
  if (!pane) throw new Error('board browser: run it in your session (no HERDR_PANE_ID)')
  if (what === 'run') return browserRun(pane, usage)
  if (what === 'login') return browserLogin(pane, words, usage)
  const said = words.join(' ').replace(/\s+/g, ' ').trim()
  if (what === 'ask' && !said) throw new Error(usage)
  if (what === 'open') {
    const at = words.indexOf('--ask')
    const ask =
      at >= 0
        ? words
            .slice(at + 1)
            .join(' ')
            .replace(/\s+/g, ' ')
            .trim()
        : ''
    const url = (at >= 0 ? words.slice(0, at) : words)[0] ?? ''
    if (!url || (at >= 0 && !ask)) throw new Error(usage)
    const r = (await browserCall('open', { pane, url, ...(ask && { text: ask }) })) as { asked?: boolean }
    return console.log(
      r.asked
        ? 'ok · opened in your browser and asked: your card is under "Needs me" with your browser. End your turn now (no polling, no browser calls to wait): the board wakes you when the owner hands it back'
        : 'ok · opened in your browser, in a tab of its own',
    )
  }
  const r = (await browserCall(what, what === 'ask' ? { pane, text: said } : { pane, name: words[0] || null })) as {
    profile?: string | null
    copy?: boolean
  }
  if (what === 'ask')
    return console.log(
      'ok · asked: your card is under "Needs me" with your browser. End your turn now (no polling, no browser calls to wait): the board wakes you when the owner hands it back',
    )
  console.log(
    !r.profile
      ? "ok · your browser has this session's own profile"
      : r.copy
        ? `ok · a copy of the profile "${r.profile}" (another session has it): thrown away afterwards`
        : `ok · your browser has the profile "${r.profile}"; its sign-ins stay`,
  )
}

/**
 * `board browser login`: the owner's vault's login for the page with the focus in this session's
 * browser, typed in once the owner approves on the board (core/login-fill.ts). Waits for the
 * answer unless --no-wait (then the board's reminder tells it), and prints it, never a value.
 * Exit codes: 0 typed, 2 waiting (--no-wait), 3 declined, expired or not done, 4 no login for the site.
 */
async function browserLogin(pane: string, words: string[], usage: string): Promise<void> {
  const { loginArgs, LOGIN_CODES } = await import('../core/login-fill.ts')
  const a = loginArgs(words)
  if (!a.ok) throw new Error(`${a.error}\n${usage}`)
  const { wait, ...ask } = a.args
  const r = await browserCall('login', { pane, ...ask, wake: !wait })
  const id = String(r.id ?? '')
  console.log(
    `pending · ${id} · your card is under "Needs me": the owner approves the login fill on the board${wait ? '' : '. End your turn: the board wakes you with how it ended'}`,
  )
  if (!wait) {
    process.exitCode = LOGIN_CODES.pending
    return
  }
  for (;;) {
    await Bun.sleep(1000)
    const s = await browserCall('login-status', { pane, id })
    if (s.status !== 'pending') {
      console.log(String(s.text ?? s.status))
      process.exitCode = LOGIN_CODES[String(s.status)] ?? 3
      return
    }
  }
}

/** One of the agent's own calls to its browser (routes/desktop.ts /api/browser/<op>): its answer, or why not. */
async function browserCall(op: string, body: Record<string, unknown>): Promise<Record<string, unknown>> {
  let r: Record<string, unknown>
  try {
    const res = await localFetch(cfg)(`http://127.0.0.1:${Number(cfg.port) || 12422}/api/browser/${op}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(90_000),
    })
    r = (await res.json()) as Record<string, unknown>
  } catch {
    throw new Error('the board does not run: open it first (herdr plugin action invoke agent-board.open)')
  }
  if (r.ok !== true) throw new Error(typeof r.error === 'string' ? r.error : 'not done')
  return r
}

/** While `board browser run`'s program runs, its browser is used: the idle stop (15 min) waits. */
const RUN_KEEP_MS = 60_000

/**
 * `board browser run [--ask <text>] -- <program> [args...]`: the program in this terminal with the
 * session's browser up and its display (DISPLAY, XAUTHORITY), and the board's xdg-open (core/desktop.ts
 * openerScript, in a folder of its own, gone after) first on its PATH and in BROWSER, so an address it
 * opens goes to that browser, with the ask when given. Its arguments as they came: none of the
 * board's own flags is taken out of them. Exits with its code.
 */
async function browserRun(pane: string, usage: string): Promise<void> {
  const at = process.argv.indexOf('run', process.argv.indexOf('browser', 2) + 1)
  let given = process.argv.slice(at + 1)
  let ask = ''
  if (given[0] === '--ask') {
    ask = (given[1] ?? '').replace(/\s+/g, ' ').trim()
    if (!ask) throw new Error(usage)
    given = given.slice(2)
  }
  if (given[0] === '--') given = given.slice(1)
  const [program, ...argv] = given
  if (!program) throw new Error(usage)
  const { openerScript, runEnv } = await import('../core/desktop.ts')
  const { desktopDir } = await import('../adapters/desktop-files.ts')
  const r = (await browserCall('display', { pane })) as { display?: unknown; xauthority?: unknown }
  if (typeof r.display !== 'number' || typeof r.xauthority !== 'string')
    throw new Error('the board did not say the display')
  const runDir = join(desktopDir(), 'run')
  mkdirSync(runDir, { recursive: true, mode: 0o700 })
  const opener = mkdtempSync(join(runDir, 'open-'))
  try {
    writeFileSync(join(opener, 'xdg-open'), openerScript(process.execPath, import.meta.path), { mode: 0o700 })
    const env = runEnv(process.env, { display: r.display, xauthority: r.xauthority, opener, ...(ask && { ask }) })
    console.error(
      `board browser run: your browser is up (display :${r.display}); what ${program} opens goes there${ask ? ', with your ask to the owner' : ''}`,
    )
    const keep = setInterval(() => void browserCall('call', { pane }).catch(() => {}), RUN_KEEP_MS)
    const ran = await runHere(program, argv, env)
    clearInterval(keep)
    if (ran.error) throw new Error(`${program} did not start: ${messageOf(ran.error)}`)
    process.exitCode = ran.code
  } finally {
    rmSync(opener, { recursive: true, force: true })
  }
  process.exit(process.exitCode ?? 0)
}

/**
 * board update (#617): the board's update of itself now, through the running web board (POST
 * /api/self-update), whether or not the schedule is on. After an update that restarts the board it
 * waits for the new board to finish it (the record that names the new commit), 3.5 minutes at most.
 */
/**
 * `board update` on a node (#786): a node runs its master's commit, so the master ships it here
 * (Settings, Devices' Update; POST /api/nodes { op: 'update' } through the relay).
 */
async function updateFromMaster(force: boolean): Promise<void> {
  const node = nodeConfig(cfg.node)
  if (!node) return selfUpdateNow(force)
  return nodesUpdate(Number(cfg.port) || 12422, node.id, force)
}

async function selfUpdateNow(force: boolean): Promise<void> {
  if (cfg.web === false) throw new Error('board update goes through the web board, and config.json turns it off')
  const url = `http://127.0.0.1:${cfg.port ?? 12422}/api/self-update`
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'X-Board': '1', 'Content-Type': 'application/json' },
    body: JSON.stringify({ op: 'check', by: 'cli', ...(force && { force }) }),
    signal: AbortSignal.timeout(15 * 60_000),
    // Not Bun's own, 5 minutes without a byte (#1521).
    timeout: false,
  } as RequestInit).catch(() => null)
  if (!res) throw new Error('the web board does not answer, and board update goes through it (board doctor)')
  const body: unknown = await res.json().catch(() => null)
  if (!isRecord(body) || body.ok !== true || !isRecord(body.result))
    throw new Error(String((isRecord(body) && body.error) || `the web board answered ${res.status}`))
  const r = body.result
  const says = (view: unknown): string =>
    isRecord(view) && isRecord(view.standing) ? String(view.standing.text) : String(r.outcome)
  const came = (rec: Record<string, unknown>): void => {
    for (const title of Array.isArray(rec.came) ? rec.came : []) console.log(`  ${String(title)}`)
  }
  if (r.restarting !== true) {
    const bad = r.outcome === 'failed' || (r.outcome === 'skipped' && r.reason !== 'node')
    const how = r.outcome === 'failed' ? 'failed' : r.reason === 'call' || r.reason === 'move' ? 'not updated' : 'ok'
    console.log(`${how} · ${says(body.view)}`)
    if (r.outcome === 'updated') came(r)
    if (bad) process.exitCode = 1
    return
  }
  const short = (v: unknown): string => String(v ?? '').slice(0, 8)
  console.log(`ok · ${String(r.branch)} ${short(r.from)} -> ${short(r.to)}; the board and wake restart on it`)
  came(r)
  const end = Date.now() + 210_000
  while (Date.now() < end) {
    await new Promise(done => setTimeout(done, 3000))
    const view: unknown = await fetch(url, { signal: AbortSignal.timeout(5000) })
      .then(x => x.json())
      .catch(() => null)
    if (!isRecord(view) || !isRecord(view.state) || view.state.pending) continue
    const last = view.state.last
    if (!isRecord(last) || last.to !== r.to) continue
    console.log(`${last.outcome === 'updated' ? 'ok' : 'failed'} · ${says(view)}`)
    if (last.outcome !== 'updated') process.exitCode = 1
    return
  }
  console.log('failed · the board did not finish the update within 3.5 minutes (board doctor)')
  process.exitCode = 1
}

/** A retry-safe report's receipt, as JSON; delivery under way or not known exits with 2: do not replay. */
function printReceipt(receipt: ReportReceiptJson): void {
  console.log(
    JSON.stringify({
      reportId: receipt.reportId,
      session: receipt.session,
      entryId: receipt.entryId,
      state: receipt.state,
      reused: !!receipt.reused,
      ...(receipt.followedTo && { followedTo: receipt.followedTo }),
    }),
  )
  if (receipt.state === 'delivery-unknown' || receipt.state === 'dispatching') process.exitCode = 2
}

/** A retry-safe call-start/end receipt, as JSON; delivery under way or not known exits with 2: do not replay. */
function printCallStartReceipt(receipt: {
  callId: string
  session: string
  entryId: string
  state: string
  reused?: boolean
  updated?: boolean
  followedTo?: string
}): void {
  console.log(
    JSON.stringify({
      callId: receipt.callId,
      session: receipt.session,
      entryId: receipt.entryId,
      state: receipt.state,
      reused: !!receipt.reused,
      ...(receipt.updated !== undefined && { updated: receipt.updated }),
      ...(receipt.followedTo && { followedTo: receipt.followedTo }),
    }),
  )
  if (receipt.state === 'delivery-unknown' || receipt.state === 'dispatching') process.exitCode = 2
}

function fail(err: unknown): never {
  console.error(`board: ${messageOf(err)}`)
  process.exit(1)
}

main().catch(fail)
