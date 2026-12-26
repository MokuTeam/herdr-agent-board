// Texts of moving a session to the other agent in its pane (#1117, `board switch`), merged into strings.ts.

import type { Lang } from '../types.ts'

export const SWITCH_STRINGS: Record<Lang, Record<string, string | string[]>> = {
  en: {
    'switch.err.otherTarget': 'board switch moves a session to Claude Code or agy. For {agent}, use board handoff',
    'switch.err.otherAgent':
      'Refused: board switch moves Claude Code and agy sessions only. For {agent}, use board handoff',
    'switch.err.starting': 'Refused: “{name}” is still starting',
    'switch.err.asleep':
      'Refused: “{name}” is asleep and wake is off, so what wake keeps of it would outlast the move. Turn wake on (Settings → Sleep and wake), or wake it, then switch',
    'switch.err.woke':
      'Not moved: “{name}” is no longer asleep as wake left it (woken, or its pane taken meanwhile). Nothing was changed; switch it again',
    'switch.err.folderGone':
      'Refused: the folder of “{name}” is gone ({cwd}), and its pane was closed when it went to sleep: there is nowhere to start it',
    'switch.err.noPane': 'Refused: “{name}” does not run in a herdr pane, so there is no pane to move it in',
    'switch.err.self':
      'Refused: “{name}” cannot move itself while it runs this command. Run board switch from another terminal',
    'switch.err.sameClaude': '“{name}” already runs in Claude Code. To move it to another profile, use board move',
    'switch.err.sameAgy': '“{name}” already runs in agy',
    'switch.err.noFolder': 'Refused: “{name}” has no working folder recorded',
    'switch.err.working': 'Refused: “{name}” is in the middle of a turn. Wait until it finishes, then switch',
    'switch.err.dialog': 'Refused: a dialog waits in the terminal of “{name}”. Answer it, then switch',
    'switch.err.helpers': 'Refused: “{name}” has helpers or background tasks running. Wait for them, then switch',
    'switch.err.draft': 'Refused: there is unsent text in the input box of “{name}”. Send or clear it, then switch',
    'switch.err.gone': 'Refused: “{name}” is no longer in its pane',
    'switch.err.noAgy': 'Refused: agy is not on PATH on this computer',
    'switch.err.noClaude': 'Refused: {program} is not on PATH on this computer',
    'switch.err.noBoard':
      'Refused: board is not on PATH on this computer, and the pane starts the session through it (board doctor)',
    'switch.err.noProfile': 'Refused: there is no Claude profile {profile} with its folder on this computer',
    'switch.err.profileNotPlain':
      'Refused: the profile id {profile} is not a plain word (letters, digits, . _ -), so a pane cannot be given it',
    'switch.err.noSession':
      'Refused: herdr has not given the session id of “{name}” yet, so its conversation cannot be found. Try again in a moment',
    'switch.err.moving': 'Refused: “{name}” is being moved already',
    'switch.err.leaving':
      'Refused: “{name}” is on its way to another device. If that move was cut off, try again in an hour',
    'switch.moving':
      '“{name}” is being moved to the other agent: nothing is typed into its pane until the move ends. Try again in a minute',
    'switch.err.unfinished':
      'Refused: an earlier move of “{name}” was cut short. The web board finishes or undoes it at its next look, then switch again',
    'switch.err.kept': 'Refused: {why}. To give that move up: {how}',
    'switch.err.unreadable': 'Refused: the record of an earlier move of “{name}” does not read. To remove it: {how}',
    'switch.kept': '{why}. Nothing is typed into its pane until the move ends; to give it up: {how}',
    'switch.paneKept':
      'A move of “{name}” to the other agent is kept as it is: nothing is typed into pane {pane} until it is given up. To give it up: {how}',
    'switch.giveUp.none': 'No move of {key} is open: nothing to give up',
    'switch.gaveUp.unreadable':
      'Removed the record of a move of {key}: it did not read, so nothing was finished or undone, and what that move left in its pane is as it is',
    'switch.err.giveUpWhich': 'Refused: {key} names more than one move. Give one up by its own command: {list}',
    'switch.err.giveUpHalf':
      'Refused: the card of “{name}” stopped half way while following {target} (card-rekey.json), so the move cannot be given up until that ends',
    'switch.gaveUp': 'Gave up the move of “{name}”: its card, its threads and the log {log} stay with {source}',
    'switch.gaveUp.sourceIn': '{source} runs in pane {pane}',
    'switch.gaveUp.sourceOff':
      '{source} runs nowhere, so the board does not show its card until it is started again: {resume}',
    'switch.gaveUp.sourceGone': '{source} runs nowhere, so the board does not show its card until it is started again',
    'switch.gaveUp.targetIn': '{target} {session} runs in pane {pane} as a session of its own, with its files',
    'switch.gaveUp.targetOff': '{target} {session} stays a session of its own with its files, and runs nowhere',
    'switch.gaveUp.waiting':
      '{count} schedule entries wait for “{name}”: they go once it runs again, else a one-off entry is missed after {minutes} minutes of trying',
    'switch.gaveUp.wake': 'Wake no longer holds pane {pane}',
    'switch.err.nodeLost':
      'The answer of node "{device}" did not come back: the link dropped after the move was asked, so it may still run there. Its card shows how it ends',
    'switch.gaveUp.wakeSession': 'Wake no longer holds session {session}',
    'switch.err.scheduled':
      'Refused: “{name}” has a {kind} waiting in the schedule ({id}). Let it run or remove it, then switch',
    'switch.err.plugin':
      'Refused: the separate herdr-wake plugin runs on this computer. Turn the plugin off, or use board handoff',
    'switch.err.wakeDown':
      'Refused: wake is on but does not run, so it cannot be told to leave the pane alone. Start it (Settings → Sleep and wake), then switch',
    'switch.err.wakeOld':
      'Refused: wake started before board switch existed. Restart it (Settings → Sleep and wake), then switch',
    'switch.err.wakeOldAsleep':
      'Refused: “{name}” is asleep, and the wake that runs now is from an older build, which could wake it during the move. Restart wake (Settings → Sleep and wake), then switch',
    'switch.err.head': 'Refused: the head of the log {log} of “{name}” cannot be read: {why}',
    'switch.err.headOther': 'Refused: the log {log} of “{name}” names another session as its head: {head}',
    'switch.err.lostMark':
      'Refused: the head of the log {log} lost the mark of {session}, which the board wrote. Read from the start, its history would come back twice',
    'switch.err.noTranscript': 'Refused: the conversation of “{name}” is not on disk: {file}',
    'switch.err.rewound':
      'Refused: the conversation of “{name}” was rewound to before the point the log read last, so what follows is a fork',
    'switch.err.changedWhileRead': 'Refused: the conversation of “{name}” changed on disk while it was read. Try again',
    'switch.err.agyCut':
      'Refused: “{name}” would hand agy {size} bytes of conversation, above the limit of {limit}: agy may not show its model the start of the conversation, and would not say so. Compact it in Claude Code with /compact and move again, or move anyway with --allow-cut',
    'switch.cut': 'agy may not show its model the start of the conversation: {size} bytes, above the limit of {limit}',
    'switch.err.imageMissing':
      'Refused: the log of “{name}” does not hold an image of the conversation ({image}), so the conversation cannot be written for agy',
    'switch.toolsCut':
      'Tool results agy will show its model cut after their first 48 KiB (agy tells the model so): {count}',
    'switch.err.agyRunning':
      'Refused: step {step} (type {type}) of “{name}” still runs in agy. Wait for it, then switch',
    'switch.err.agyGate': 'Refused: the board does not read or write agy conversations here: {reasons}',
    'switch.err.agyNoDb':
      'Refused: agy has no conversation on this computer to check its storage against. Open agy once, then switch',
    'switch.err.empty': 'Refused: the conversation of “{name}” holds nothing to move',
    'switch.err.stayed':
      'Not moved: “{name}” did not leave its pane (a turn, a background task or text in its input box)',
    'switch.err.stuck': 'Not moved: “{name}” left its pane, but its process still runs. It was started again',
    'switch.err.write':
      'Not moved: the conversation for {target} could not be written: {why}. “{name}” was started again',
    'switch.err.paneTaken': 'Not moved: pane {pane} no longer shows a shell prompt, so nothing was typed there',
    'switch.err.notReady': 'Not moved: {target} did not come up in pane {pane} in time. “{name}” was started again',
    'switch.err.writeAsleep':
      'Not moved: the conversation for {target} could not be written: {why}. “{name}” sleeps on as it did',
    'switch.err.notReadyAsleep':
      'Not moved: {target} did not come up in pane {pane} in time. “{name}” sleeps on as it did',
    'switch.err.notReadyKept':
      '{target} did not come up in pane {pane} in time and still runs there: the move stays open, and the web board looks at it again in a while to finish or undo it',
    'switch.err.commit':
      '{target} runs in pane {pane}, but the card did not follow it: {why}. The web board tries again in a while',
    'switch.err.commitStuck':
      '{target} runs in pane {pane}, but the card cannot follow it: {why}. The move stays stuck until it is given up',
    'switch.giveUp.how': 'To give it up: {how}',
    'switch.giveUp.onMaster': '{cmd} on {master}',
    'switch.err.targetUsedKept':
      '{target} did not come up in pane {pane} in time, and its conversation holds turns the move did not write: nothing was removed, and the move stays open',
    'switch.err.slowKept':
      '{target} did not come up in pane {pane} in time, and something still runs there in front of the shell: nothing was removed, and the move stays open',
    'switch.err.noWeb': 'board switch goes through the web board, and config.json turns it off',
    'switch.err.node':
      'Refused: this board is a node of {master}, so its sessions are moved from there (board switch on that board, or its page)',
    'switch.err.webDown': 'the web board does not answer, and board switch goes through it (board doctor)',
    'switch.ok': 'ok · moved “{name}” to {target} in pane {pane} ({session})',
    'switch.startsOn': 'Model: {model}',
    'switch.notBack':
      'It last ran there on {last}, which may have no room for the whole conversation now. To pick it: /model {last} in the session, or --model {last} with the move',
    'switch.left': 'Not carried over as it was: {list}',
    'switch.imagesLost': 'Images not carried over, each with a note in its place in the conversation ({count}): {list}',
    'switch.imageLost': '{name} (step {step}): {why}',
    'switch.imagesMore': 'and {n} more',
    'switch.image.gone': 'its file is gone',
    'switch.image.size': 'its file has another size than agy recorded',
    'switch.image.notImage': 'its file is not a PNG, JPEG, GIF or WebP image',
    'switch.image.large': 'its file is over the limit for one image',
    'switch.image.total': 'the newer images of the conversation took the limit for all together',
    'switch.image.place': "it is not a plain file in agy's own folder",
    'switch.image.unread': 'its file could not be read',
    'switch.image.noFile': 'agy kept neither the image nor a file of it',
    'switch.undone': 'Also: {list}',
    'switch.undone.tabLeft': 'pane {pane}, opened for the move, was left open: it shows no shell prompt',
    'switch.undone.tabClose': 'pane {pane}, opened for the move, could not be closed: {why}',
    'switch.undone.lineLeft': 'the wake line of “{name}” was not typed back into pane {pane}: it shows no shell prompt',
    'switch.recover.rolledBack': 'A move of “{name}” was cut short: undone{woken}',
    'switch.recover.resume': '“{name}” runs nowhere now; to start it again: {resume}',
    'switch.recover.asleep': '“{name}” sleeps on as it did, and wakes as before',
    'switch.recover.woken': ', and “{name}” started again in pane {pane}',
    'switch.recover.committed': 'A move of “{name}” to {target} was cut short after {target} came up: finished',
    'switch.wakeUnforgotten':
      '“{name}” moved to {target}, but wake did not forget its old session ({why}): the web board asks wake again at every look, and has it hold the old session meanwhile',
    'switch.wakeIsOff': 'wake is off',
    'switch.recover.forgot': 'Wake forgot the old session of “{name}”: its move to {target} is finished',
    'switch.gaveUp.willForget':
      'Gave up waiting for wake: “{name}” moved to {target}, and the record of the move is removed. Wake did not forget its old session {session} yet ({why}): that is written down for wake, which forgets it at its next look or start. Do not wake it, as its conversation goes on in {target}',
    'switch.gaveUp.unforgotten':
      'Gave up waiting for wake: “{name}” moved to {target}, and the record of the move is removed. Wake still keeps its old session {session} asleep ({why}): do not wake it, as its conversation goes on in {target}',
    'switch.recover.targetUsed':
      'A move of “{name}” to {target} was cut short after {target} had been used: nothing was removed. Check pane {pane}',
    'switch.recover.notYet':
      'A move of “{name}” was cut short while {target} was starting in pane {pane}: looked at again once its start has had time',
    'switch.recover.unsure':
      'A move of “{name}” was cut short, and herdr does not yet say which session runs in pane {pane}: looked at again in a while',
    'switch.recover.paneTaken':
      'A move of “{name}” was cut short, and pane {pane} now runs something else: nothing was undone',
    'switch.recover.slow':
      'A move of “{name}” was cut short after the line of {target} was typed, and something still runs in pane {pane} in front of the shell: nothing was removed',
    // The page's (#1119): the card's menu, its dialog, and the move on the card.
    'switch.menu.agy': 'Switch to agy…',
    'switch.menu.claude': 'Switch to Claude…',
    'switch.menu.giveUp': 'Give up the move',
    'switch.menu.copyGiveUp': 'Command that gives the move up',
    'switch.title': 'Switch “{name}” to {target}',
    'switch.about':
      'Moves the session to {target} in its own pane, with its whole conversation, not a summary. The card stays the same card: its lane, note, threads, time, schedule and chain go along.',
    'switch.aboutAsleep':
      'It is asleep, and the move does not wake it: {target} starts with its conversation in its pane, or in a new tab where wake closed it.',
    'switch.profile': 'Profile',
    'switch.profileAuto': 'Its last one in Claude Code, else the default',
    'switch.model': 'Model',
    'switch.modelDefault': 'the default of {target}',
    'switch.modelBack': 'as before in {target}',
    'switch.trust': 'Trust the folder',
    'switch.trustNote': 'Answers Yes if {target} asks whether to trust the session’s own folder or its repository',
    'switch.travel':
      'What does not travel as it was (an image the other agent does not take, an agy step that had not settled) is listed by kind and count when the move ends. There is no undo: the same item on the moved card moves it back.',
    'switch.start': 'Switch to {target}',
    'switch.cancel': 'Cancel',
    'switch.close': 'Close',
    'switch.busy': 'Switching…',
    'switch.going': 'Moving. It goes on if you close this window or reload the page, and the card shows how it went.',
    'switch.anyway': 'Move anyway',
    'switch.anywayNote': 'If you move it anyway, agy’s model will not see the start of the conversation.',
    'switch.lost':
      'The board’s answer did not come back (the connection dropped, or something on the way answered in its place). The move may still be running: the card shows how it ends.',
    'switch.card.moving': 'Moving to {target}',
    'switch.card.kept': 'Move kept',
    'switch.card.giveUp': 'Give up',
    'switch.card.giveUpSure': 'Give up?',
    'switch.card.giveUpArmed':
      'Press again to give the move up: the card stays with the source; while the source runs nowhere, its card is off the board and its schedule entries can be missed. The target stays a session of its own',
    'switch.card.gaveUp': 'Move given up: the card follows at the board’s next look',
    'switch.card.giveUpArmedWake':
      'Press again to stop waiting for wake: the card stays where it moved. Wake is asked once more to forget the old session; if it does not, the record of the move goes, and wake forgets the old session at its next look or start',
    'switch.card.gaveUpWake': 'Stopped waiting for wake: the line goes at the board’s next look',
    'switch.card.moved': 'Moved to {target}',
    'switch.card.notMoved': 'Not moved to {target}',
    'switch.phase.checked': 'reading the conversation',
    'switch.phase.exiting': 'leaving its pane',
    'switch.phase.asleep': 'writing it for {target}',
    'switch.phase.written': 'written for {target}',
    'switch.phase.starting': 'starting {target}',
    'switch.phase.committing': 'the card follows',
    'switch.keptUnread': 'A move of “{name}” is kept as it is, and its record does not say why',
  },
  ru: {
    'switch.err.otherTarget':
      'board switch переносит сессию только в Claude Code или agy. Для {agent} есть board handoff',
    'switch.err.otherAgent':
      'Отказ: board switch переносит только сессии Claude Code и agy. Для {agent} есть board handoff',
    'switch.err.starting': 'Отказ: «{name}» ещё запускается',
    'switch.err.asleep':
      'Отказ: «{name}» спит, а wake выключен, и то, что wake о ней хранит, переживёт перенос. Включи wake (Settings → Sleep and wake) или разбуди её, потом переноси',
    'switch.err.woke':
      'Не перенесено: «{name}» уже не спит так, как её оставил wake (её разбудили или заняли её панель). Ничего не изменено; перенеси снова',
    'switch.err.folderGone':
      'Отказ: папки «{name}» больше нет ({cwd}), а её панель закрыли, когда она уснула: запустить её негде',
    'switch.err.noPane': 'Отказ: «{name}» работает не в панели herdr, переносить её некуда',
    'switch.err.self':
      'Отказ: «{name}» не может перенести сама себя, пока выполняет эту команду. Запусти board switch из другого терминала',
    'switch.err.sameClaude': '«{name}» уже работает в Claude Code. Перенести в другой профиль: board move',
    'switch.err.sameAgy': '«{name}» уже работает в agy',
    'switch.err.noFolder': 'Отказ: у «{name}» не записана рабочая папка',
    'switch.err.working': 'Отказ: «{name}» сейчас на ходу. Дождись конца хода, потом переноси',
    'switch.err.dialog': 'Отказ: в терминале «{name}» открыт диалог. Ответь на него, потом переноси',
    'switch.err.helpers': 'Отказ: у «{name}» работают помощники или фоновые задачи. Дождись их, потом переноси',
    'switch.err.draft': 'Отказ: в поле ввода «{name}» неотправленный текст. Отправь или очисти его, потом переноси',
    'switch.err.gone': 'Отказ: «{name}» больше нет в её панели',
    'switch.err.noAgy': 'Отказ: agy нет в PATH на этом компьютере',
    'switch.err.noClaude': 'Отказ: {program} нет в PATH на этом компьютере',
    'switch.err.noBoard':
      'Отказ: board нет в PATH на этом компьютере, а панель запускает сессию через него (board doctor)',
    'switch.err.noProfile': 'Отказ: на этом компьютере нет профиля Claude {profile} с его папкой',
    'switch.err.profileNotPlain':
      'Отказ: id профиля {profile} не простое слово (буквы, цифры, . _ -), панели его не передать',
    'switch.err.noSession': 'Отказ: herdr ещё не дал id сессии «{name}», её разговор не найти. Попробуй чуть позже',
    'switch.err.moving': 'Отказ: «{name}» уже переносится',
    'switch.err.leaving':
      'Отказ: «{name}» переносится на другое устройство. Если тот перенос оборвался, попробуй снова через час',
    'switch.moving':
      '«{name}» сейчас переносится в другой агент: пока перенос не закончится, в его панель ничего не вводится. Попробуй через минуту',
    'switch.err.unfinished':
      'Отказ: прошлый перенос «{name}» прервался. Веб-доска доделает или отменит его, когда посмотрит снова, потом переноси снова',
    'switch.err.kept': 'Отказ: {why}. Отказаться от того переноса: {how}',
    'switch.err.unreadable': 'Отказ: запись о прежнем переносе «{name}» не читается. Убрать её: {how}',
    'switch.kept': '{why}. Пока перенос не закончится, в панель ничего не вводится; отказаться от него: {how}',
    'switch.paneKept':
      'Перенос «{name}» в другой агент оставлен как есть: в панель {pane} ничего не вводится, пока от него не откажутся. Отказаться: {how}',
    'switch.giveUp.none': 'Открытого переноса {key} нет: отказываться не от чего',
    'switch.gaveUp.unreadable':
      'Запись о переносе {key} удалена: она не читалась, поэтому ничего не доделано и не отменено, а то, что перенос оставил в панели, осталось как есть',
    'switch.err.giveUpWhich':
      'Отказ: {key} подходит к нескольким переносам. Откажись от одного его собственной командой: {list}',
    'switch.err.giveUpHalf':
      'Отказ: карточка «{name}» остановилась на полпути к {target} (card-rekey.json), и от переноса нельзя отказаться, пока это не закончится',
    'switch.gaveUp': 'От переноса «{name}» отказались: карточка, её треды и лог {log} остаются у {source}',
    'switch.gaveUp.sourceIn': 'Сессия {source} работает в панели {pane}',
    'switch.gaveUp.sourceOff':
      'Сессия {source} нигде не запущена, поэтому доска не показывает её карточку, пока её не запустят снова: {resume}',
    'switch.gaveUp.sourceGone':
      'Сессия {source} нигде не запущена, поэтому доска не показывает её карточку, пока её не запустят снова',
    'switch.gaveUp.targetIn': 'Сессия {target} {session} работает в панели {pane} отдельно, со своими файлами',
    'switch.gaveUp.targetOff': 'Сессия {target} {session} остаётся отдельной, со своими файлами, и нигде не запущена',
    'switch.gaveUp.waiting':
      'В расписании для «{name}» ждут записей: {count}. Они уйдут, когда она снова заработает, а разовая запись пропадёт как пропущенная после {minutes} минут попыток',
    'switch.gaveUp.wake': 'Wake больше не держит панель {pane}',
    'switch.err.nodeLost':
      'Ответ узла «{device}» не дошёл: связь оборвалась уже после запроса переноса, так что он, возможно, ещё идёт там. Чем он кончится, покажет его карточка',
    'switch.gaveUp.wakeSession': 'Wake больше не держит сессию {session}',
    'switch.err.scheduled':
      'Отказ: у «{name}» в расписании ждёт {kind} ({id}). Дай ему выполниться или удали, потом переноси',
    'switch.err.plugin':
      'Отказ: на этом компьютере работает отдельный плагин herdr-wake. Выключи плагин или используй board handoff',
    'switch.err.wakeDown':
      'Отказ: wake включён, но не работает, и ему не сказать оставить панель в покое. Запусти его (Settings → Sleep and wake), потом переноси',
    'switch.err.wakeOld':
      'Отказ: wake запущен до появления board switch. Перезапусти его (Settings → Sleep and wake), потом переноси',
    'switch.err.wakeOldAsleep':
      'Отказ: «{name}» спит, а запущенный wake из старой сборки и может разбудить её во время переноса. Перезапусти wake (Settings → Sleep and wake), потом переноси',
    'switch.err.head': 'Отказ: не читается голова лога {log} у «{name}»: {why}',
    'switch.err.headOther': 'Отказ: лог {log} у «{name}» называет головой другую сессию: {head}',
    'switch.err.lostMark':
      'Отказ: голова лога {log} потеряла отметку {session}, которую писала доска. При чтении с начала её история пришла бы дважды',
    'switch.err.noTranscript': 'Отказ: разговора «{name}» нет на диске: {file}',
    'switch.err.rewound':
      'Отказ: разговор «{name}» откатили раньше места, до которого лог читал в прошлый раз, дальше уже развилка',
    'switch.err.changedWhileRead': 'Отказ: разговор «{name}» изменился на диске, пока его читали. Попробуй ещё раз',
    'switch.err.agyCut':
      'Отказ: «{name}» передал бы agy {size} байт разговора, больше предела {limit}: agy может не показать модели начало разговора и не скажет об этом. Сожми его в Claude Code командой /compact и перенеси снова, или перенеси всё равно с --allow-cut',
    'switch.cut': 'agy может не показать модели начало разговора: {size} байт, больше предела {limit}',
    'switch.err.imageMissing':
      'Отказ: в логе «{name}» нет картинки из разговора ({image}), поэтому разговор не записать для agy',
    'switch.toolsCut':
      'Результатов инструментов, которые agy покажет модели обрезанными после первых 48 КиБ (agy скажет ей об этом): {count}',
    'switch.err.agyRunning': 'Отказ: шаг {step} (тип {type}) у «{name}» ещё идёт в agy. Дождись его, потом переноси',
    'switch.err.agyGate': 'Отказ: доска здесь не читает и не пишет разговоры agy: {reasons}',
    'switch.err.agyNoDb':
      'Отказ: у agy на этом компьютере нет ни одного разговора, чтобы сверить хранилище. Открой agy один раз, потом переноси',
    'switch.err.empty': 'Отказ: в разговоре «{name}» нечего переносить',
    'switch.err.stayed': 'Не перенесено: «{name}» не вышла из панели (ход, фоновая задача или текст в поле ввода)',
    'switch.err.stuck': 'Не перенесено: «{name}» вышла из панели, но её процесс ещё работает. Её запустили снова',
    'switch.err.write': 'Не перенесено: разговор для {target} не записался: {why}. «{name}» запустили снова',
    'switch.err.paneTaken': 'Не перенесено: в панели {pane} больше нет приглашения оболочки, туда ничего не набрано',
    'switch.err.notReady': 'Не перенесено: {target} не поднялся в панели {pane} вовремя. «{name}» запустили снова',
    'switch.err.writeAsleep': 'Не перенесено: разговор для {target} не записался: {why}. «{name}» спит, как спала',
    'switch.err.notReadyAsleep':
      'Не перенесено: {target} не поднялся в панели {pane} вовремя. «{name}» спит, как спала',
    'switch.err.notReadyKept':
      '{target} не поднялся в панели {pane} вовремя и всё ещё там: перенос остаётся открытым, веб-доска посмотрит на него снова чуть позже и доделает или отменит',
    'switch.err.commit':
      '{target} работает в панели {pane}, но карточка за ним не переехала: {why}. Веб-доска попробует ещё раз чуть позже',
    'switch.err.commitStuck':
      '{target} работает в панели {pane}, но карточка за ним переехать не может: {why}. Перенос застрял, пока от него не откажутся',
    'switch.giveUp.how': 'Отказаться от него: {how}',
    'switch.giveUp.onMaster': '{cmd} на {master}',
    'switch.err.targetUsedKept':
      '{target} не поднялся в панели {pane} вовремя, а в его разговоре есть ходы, которых перенос не писал: ничего не удалено, перенос остаётся открытым',
    'switch.err.slowKept':
      '{target} не поднялся в панели {pane} вовремя, а там перед оболочкой ещё что-то работает: ничего не удалено, перенос остаётся открытым',
    'switch.err.noWeb': 'board switch идёт через веб-доску, а config.json её выключает',
    'switch.err.node':
      'Отказ: эта доска узел {master}, и её сессии переносятся оттуда (board switch на той доске или её страница)',
    'switch.err.webDown': 'веб-доска не отвечает, а board switch идёт через неё (board doctor)',
    'switch.ok': 'ok · «{name}» перенесена в {target} в панели {pane} ({session})',
    'switch.startsOn': 'Модель: {model}',
    'switch.notBack':
      'В прошлый раз там была {last}, но весь разговор в неё может уже не поместиться. Выбрать её: /model {last} в сессии или --model {last} при переносе',
    'switch.left': 'Перенесено не как было: {list}',
    'switch.imagesLost': 'Картинки не перенесены, на месте каждой в разговоре стоит пометка ({count}): {list}',
    'switch.imageLost': '{name} (шаг {step}): {why}',
    'switch.imagesMore': 'и ещё {n}',
    'switch.image.gone': 'файла больше нет',
    'switch.image.size': 'размер файла не тот, что записал agy',
    'switch.image.notImage': 'файл не картинка PNG, JPEG, GIF или WebP',
    'switch.image.large': 'файл больше предела для одной картинки',
    'switch.image.total': 'предел на все картинки заняли более новые',
    'switch.image.place': 'это не обычный файл в папке самого agy',
    'switch.image.unread': 'файл не прочитался',
    'switch.image.noFile': 'agy не сохранил ни картинку, ни её файл',
    'switch.undone': 'Ещё: {list}',
    'switch.undone.tabLeft': 'панель {pane}, открытая для переноса, оставлена: в ней нет приглашения оболочки',
    'switch.undone.tabClose': 'панель {pane}, открытая для переноса, не закрылась: {why}',
    'switch.undone.lineLeft':
      'строка пробуждения «{name}» не набрана снова в панели {pane}: в ней нет приглашения оболочки',
    'switch.recover.rolledBack': 'Перенос «{name}» прервался: отменён{woken}',
    'switch.recover.resume': '«{name}» сейчас нигде не запущена; запустить снова: {resume}',
    'switch.recover.asleep': '«{name}» спит, как спала, и просыпается как раньше',
    'switch.recover.woken': ', «{name}» снова запущена в панели {pane}',
    'switch.recover.committed': 'Перенос «{name}» в {target} прервался, когда {target} уже поднялся: доделан',
    'switch.wakeUnforgotten':
      '«{name}» перенесена в {target}, но wake не забыл её старую сессию ({why}): веб-доска просит wake снова при каждом просмотре и тем временем велит ему держать старую сессию',
    'switch.wakeIsOff': 'wake выключен',
    'switch.recover.forgot': 'Wake забыл старую сессию «{name}»: её перенос в {target} закончен',
    'switch.gaveUp.willForget':
      'Ждать wake больше не стали: «{name}» перенесена в {target}, запись о переносе удалена. Wake ещё не забыл её старую сессию {session} ({why}): это записано для него, и он забудет её при следующем просмотре или запуске. Не буди её, разговор продолжается в {target}',
    'switch.gaveUp.unforgotten':
      'Ждать wake больше не стали: «{name}» перенесена в {target}, запись о переносе удалена. Wake всё ещё хранит её старую сессию {session} спящей ({why}): не буди её, разговор продолжается в {target}',
    'switch.recover.targetUsed':
      'Перенос «{name}» в {target} прервался, когда в {target} уже работали: ничего не удалено. Проверь панель {pane}',
    'switch.recover.notYet':
      'Перенос «{name}» прервался, пока {target} запускался в панели {pane}: посмотрю снова, когда у запуска пройдёт время',
    'switch.recover.unsure':
      'Перенос «{name}» прервался, а herdr пока не говорит, какая сессия в панели {pane}: посмотрю снова чуть позже',
    'switch.recover.paneTaken': 'Перенос «{name}» прервался, а в панели {pane} теперь другое: ничего не отменено',
    'switch.recover.slow':
      'Перенос «{name}» прервался, когда строку {target} уже набрали, а в панели {pane} перед оболочкой ещё что-то работает: ничего не удалено',
    // The page's (#1119): the card's menu, its dialog, and the move on the card.
    'switch.menu.agy': 'Перенести в agy…',
    'switch.menu.claude': 'Перенести в Claude…',
    'switch.menu.giveUp': 'Отказаться от переноса',
    'switch.menu.copyGiveUp': 'Команда отказа от переноса',
    'switch.title': 'Перенести «{name}» в {target}',
    'switch.about':
      'Переносит сессию в {target} в её же панели, со всем разговором, а не пересказом. Карточка остаётся той же: полоса, заметка, треды, время, расписание и цепочка идут с ней.',
    'switch.aboutAsleep':
      'Она спит, и перенос её не будит: {target} запускается с её разговором в её панели или в новой вкладке, если wake её панель закрыл.',
    'switch.profile': 'Профиль',
    'switch.profileAuto': 'Последний в Claude Code, иначе по умолчанию',
    'switch.model': 'Модель',
    'switch.modelDefault': 'как по умолчанию в {target}',
    'switch.modelBack': 'как раньше в {target}',
    'switch.trust': 'Доверять папке',
    'switch.trustNote': 'Ответит «да», если {target} спросит, доверять ли собственной папке сессии или её репозиторию',
    'switch.travel':
      'Что не перенеслось как было (картинка, которую другой агент не берёт, шаг agy, который не закончился), перечисляется по видам и числу в конце переноса. Отмены нет: тот же пункт на перенесённой карточке переносит её обратно.',
    'switch.start': 'Перенести в {target}',
    'switch.cancel': 'Отмена',
    'switch.close': 'Закрыть',
    'switch.busy': 'Переношу…',
    'switch.going':
      'Переношу. Перенос продолжится, если закрыть это окно или перезагрузить страницу, а карточка покажет, чем он кончился.',
    'switch.anyway': 'Перенести всё равно',
    'switch.anywayNote': 'Если перенести всё равно, модель agy не увидит начало разговора.',
    'switch.lost':
      'Ответ доски не дошёл (связь оборвалась, или вместо доски ответил кто-то по дороге). Перенос, возможно, ещё идёт: карточка покажет, чем он кончится.',
    'switch.card.moving': 'Переносится в {target}',
    'switch.card.kept': 'Перенос оставлен',
    'switch.card.giveUp': 'Отказаться',
    'switch.card.giveUpSure': 'Отказаться?',
    'switch.card.giveUpArmed':
      'Нажмите ещё раз, чтобы отказаться от переноса: карточка остаётся у исходной сессии; пока та нигде не запущена, карточки нет на доске и записи расписания могут не сработать. Целевая сессия остаётся отдельной',
    'switch.card.gaveUp': 'От переноса отказались: карточка догонит при следующем взгляде доски',
    'switch.card.giveUpArmedWake':
      'Нажмите ещё раз, чтобы больше не ждать wake: карточка остаётся там, куда перенесена. Wake ещё раз попросят забыть старую сессию; если он не забудет, запись о переносе удаляется, а старую сессию wake забудет при следующем просмотре или запуске',
    'switch.card.gaveUpWake': 'Ждать wake больше не стали: строка уйдёт при следующем взгляде доски',
    'switch.card.moved': 'Перенесена в {target}',
    'switch.card.notMoved': 'Не перенесена в {target}',
    'switch.phase.checked': 'чтение разговора',
    'switch.phase.exiting': 'выход из панели',
    'switch.phase.asleep': 'запись для {target}',
    'switch.phase.written': 'записано для {target}',
    'switch.phase.starting': 'запуск {target}',
    'switch.phase.committing': 'карточка переезжает',
    'switch.keptUnread': 'Перенос «{name}» оставлен как есть, а в его записи не сказано почему',
  },
}
