// The texts of the board's update of itself from git (#617): Settings → Updates…, board doctor's
// line and `board update`. English and Russian; strings.ts merges them into the dictionaries.
import type { Lang } from '../types.ts'

export const UPDATE_STRINGS: Record<Lang, Record<string, string | string[]>> = {
  en: {
    'set.updates': 'Updates…',
    'selfUpdate.title': 'Updates',
    'selfUpdate.master': 'These settings apply to the master board ({id}). Its nodes follow that version.',
    'selfUpdate.about':
      'The board takes new commits of the branch its folder is on, by itself. It only fast-forwards: it never switches branches, merges or resets.',
    'selfUpdate.switch': 'Update by itself',
    'selfUpdate.every': 'How often',
    'selfUpdate.every.hour': 'Every hour',
    'selfUpdate.every.day': 'Once a day at',
    'selfUpdate.at': 'Time of the daily check',
    'selfUpdate.checkNow': 'Check now',
    'selfUpdate.checking': 'Checking…',
    'selfUpdate.loading': 'Reading how updates stand…',
    'selfUpdate.loadError': 'Could not read how updates stand: {error}',
    'selfUpdate.on': 'On {branch} at {commit}',
    'selfUpdate.noCheckout': 'This copy of the board is not a git checkout.',
    'selfUpdate.archive': 'Installed from an archive at {commit}. The first check turns it into a git checkout.',
    'selfUpdate.nodeNote': "This computer is a node: it takes its master's version, not the branch.",
    'selfUpdate.lastCheck': 'Last check {when}',
    'selfUpdate.came': 'What came in {when}',
    'selfUpdate.cameNone': 'Nothing came in yet.',
    'selfUpdate.notYet': 'On; not checked yet.',
    'selfUpdate.current': 'Up to date at {commit}.',
    'selfUpdate.updated': 'Updated to {commit}.',
    'selfUpdate.restarting': 'Updated to {to}: the board and wake are restarting on it.',
    'selfUpdate.notBack':
      "The board did not come back after updating to {to}. It came from {from}: look at the board's pane for why.",
    'selfUpdate.skipped.node': "This computer is a node: it follows its master's version.",
    'selfUpdate.skipped.no-checkout': 'Skipped: this copy of the board is not a git checkout.',
    'selfUpdate.skipped.archive-dirty':
      'Skipped: files in this folder differ from .archive-commit; restore them or clone by hand. {detail}',
    'selfUpdate.skipped.archive': 'Skipped: could not turn this archive install into a git checkout. {detail}',
    'selfUpdate.skipped.detached': 'Skipped: the checkout is on no branch (a detached HEAD).',
    'selfUpdate.skipped.no-upstream': 'Skipped: {branch} has no upstream branch to take commits from.',
    'selfUpdate.skipped.dirty': 'Skipped: files of the checkout are changed. Commit or undo them. {detail}',
    'selfUpdate.skipped.fetch': 'Skipped: git fetch failed. Tried again at the next check. {detail}',
    'selfUpdate.skipped.diverged': '{branch} went its own way from its upstream ({detail}): update it by hand.',
    'selfUpdate.skipped.lockfiles': 'Skipped: package.json or bun.lock was added or removed upstream: update by hand.',
    'selfUpdate.skipped.busy': 'Waiting: {detail}. Tried again in 5 minutes.',
    'selfUpdate.skipped.call':
      'Waiting for a MokuPilot call: the restart would cut it off. The update goes in once the call ends; board update --force does not wait.',
    'selfUpdate.skipped.move':
      "Waiting for a session's move to another device: the restart would cut it off. The update goes in once the move ends; board update --force does not wait.",
    'selfUpdate.waitsLong': [
      'MokuPilot calls or session moves have held the update for {n} hour: the restart would cut one off. It goes in once none is on; board update --force does not wait.',
      'MokuPilot calls or session moves have held the update for {n} hours: the restart would cut one off. It goes in once none is on; board update --force does not wait.',
    ],
    'selfUpdate.behind.title': 'The board has not updated',
    'selfUpdate.behind.body': [
      'MokuPilot calls or session moves have held its update for {n} hour. It goes in once none is on; board update --force does not wait.',
      'MokuPilot calls or session moves have held its update for {n} hours. It goes in once none is on; board update --force does not wait.',
    ],
    'selfUpdate.skipped.restart':
      'Skipped: nothing would start this board again after the update (it does not run under run.ts).',
    'selfUpdate.skipped.running': 'An update is under way.',
    'selfUpdate.failed.install': 'bun install failed; the checkout stayed at {from}. {detail}',
    'selfUpdate.failed.page':
      'The page of {to} does not build; the board stayed at {from}. Tried again at the next check. {detail}',
    'selfUpdate.failed.merge': 'The fast-forward to {to} failed; the checkout stayed at {from}. {detail}',
    'selfUpdate.failed.installer':
      'Updated to {to}, but the installer failed: hooks and skills may be the old ones. {detail}',
    'selfUpdate.failed.not-back': 'The update to {to} did not finish: {detail}.',
    'selfUpdate.failed.wake': 'Updated to {to}, but wake did not come back: Settings → Sleep and wake….',
    'selfUpdate.err.setting': 'The update setting is not one the board knows.',
    'selfUpdate.err.op': 'Unknown request.',
    'selfUpdate.doctor': 'Updates itself from git',
    'selfUpdate.doctor.off': 'Off: Settings → Updates… turns it on.',
    'selfUpdate.doctor.fix': 'Settings → Updates…, or board update to try now',
    'selfUpdate.doctor.fixInstaller':
      'The next check runs it again; to run it now: herdr plugin action invoke agent-board.install',
    'selfUpdate.doctor.fixCall': 'To update now and cut the call or the move off: board update --force',
    'selfUpdate.doctor.fixBack':
      "The board's pane shows the error. Once a fix is upstream, git pull in the board's folder brings it: run.ts restarts the board on any code change.",
  },
  ru: {
    'set.updates': 'Обновления…',
    'selfUpdate.title': 'Обновления',
    'selfUpdate.master': 'Настройки действуют на мастер-Борде ({id}). Её версию получают подключённые узлы.',
    'selfUpdate.about':
      'Доска сама берёт новые коммиты ветки, на которой стоит её папка. Только перемотка вперёд: ветку не меняет, не сливает и не сбрасывает.',
    'selfUpdate.switch': 'Обновляться самой',
    'selfUpdate.every': 'Как часто',
    'selfUpdate.every.hour': 'Каждый час',
    'selfUpdate.every.day': 'Раз в день в',
    'selfUpdate.at': 'Время ежедневной проверки',
    'selfUpdate.checkNow': 'Проверить сейчас',
    'selfUpdate.checking': 'Проверка…',
    'selfUpdate.loading': 'Читаю, как дела с обновлениями…',
    'selfUpdate.loadError': 'Не удалось прочитать состояние обновлений: {error}',
    'selfUpdate.on': 'Ветка {branch}, коммит {commit}',
    'selfUpdate.noCheckout': 'Эта копия доски не git-checkout.',
    'selfUpdate.archive': 'Установлена из архива, коммит {commit}. Первая проверка сделает из неё git-checkout.',
    'selfUpdate.nodeNote': 'Этот компьютер узел: он берёт версию своего мастера, а не ветку.',
    'selfUpdate.lastCheck': 'Последняя проверка {when}',
    'selfUpdate.came': 'Что пришло {when}',
    'selfUpdate.cameNone': 'Пока ничего не приходило.',
    'selfUpdate.notYet': 'Включено; проверки ещё не было.',
    'selfUpdate.current': 'Свежая версия, {commit}.',
    'selfUpdate.updated': 'Обновлена до {commit}.',
    'selfUpdate.restarting': 'Обновлена до {to}: доска и wake перезапускаются.',
    'selfUpdate.notBack':
      'Доска не вернулась после обновления до {to}. Была на {from}: причина на экране панели доски.',
    'selfUpdate.skipped.node': 'Этот компьютер узел: он следует версии мастера.',
    'selfUpdate.skipped.no-checkout': 'Пропущено: эта копия доски не git-checkout.',
    'selfUpdate.skipped.archive-dirty':
      'Пропущено: файлы в папке отличаются от .archive-commit; восстановите их или клонируйте руками. {detail}',
    'selfUpdate.skipped.archive': 'Пропущено: не удалось превратить эту копию из архива в git-checkout. {detail}',
    'selfUpdate.skipped.detached': 'Пропущено: checkout не на ветке (detached HEAD).',
    'selfUpdate.skipped.no-upstream': 'Пропущено: у {branch} нет upstream-ветки.',
    'selfUpdate.skipped.dirty': 'Пропущено: файлы checkout изменены. Закоммитьте или отмените. {detail}',
    'selfUpdate.skipped.fetch': 'Пропущено: git fetch не прошёл. Повтор при следующей проверке. {detail}',
    'selfUpdate.skipped.diverged': '{branch} разошлась со своим upstream ({detail}): обновите руками.',
    'selfUpdate.skipped.lockfiles':
      'Пропущено: package.json или bun.lock добавлен или удалён в upstream: обновите руками.',
    'selfUpdate.skipped.busy': 'Ждёт: {detail}. Повтор через 5 минут.',
    'selfUpdate.skipped.call':
      'Ждёт конца звонка MokuPilot: перезапуск его оборвёт. Обновится, когда звонок закончится; board update --force не ждёт.',
    'selfUpdate.skipped.move':
      'Ждёт конца переноса сессии на другое устройство: перезапуск его оборвёт. Обновится, когда перенос закончится; board update --force не ждёт.',
    'selfUpdate.waitsLong': [
      'Звонки MokuPilot или переносы сессий держат обновление уже {n} час: перезапуск их оборвал бы. Обновится, когда их не будет; board update --force не ждёт.',
      'Звонки MokuPilot или переносы сессий держат обновление уже {n} часа: перезапуск их оборвал бы. Обновится, когда их не будет; board update --force не ждёт.',
      'Звонки MokuPilot или переносы сессий держат обновление уже {n} часов: перезапуск их оборвал бы. Обновится, когда их не будет; board update --force не ждёт.',
    ],
    'selfUpdate.behind.title': 'Доска не обновилась',
    'selfUpdate.behind.body': [
      'Звонки MokuPilot или переносы сессий держат её обновление уже {n} час. Обновится, когда их не будет; board update --force не ждёт.',
      'Звонки MokuPilot или переносы сессий держат её обновление уже {n} часа. Обновится, когда их не будет; board update --force не ждёт.',
      'Звонки MokuPilot или переносы сессий держат её обновление уже {n} часов. Обновится, когда их не будет; board update --force не ждёт.',
    ],
    'selfUpdate.skipped.restart': 'Пропущено: после обновления доску некому запустить снова (она не под run.ts).',
    'selfUpdate.skipped.running': 'Обновление уже идёт.',
    'selfUpdate.failed.install': 'bun install не прошёл; checkout остался на {from}. {detail}',
    'selfUpdate.failed.page':
      'Страница версии {to} не собирается; доска осталась на {from}. Повтор при следующей проверке. {detail}',
    'selfUpdate.failed.merge': 'Перемотка до {to} не прошла; checkout остался на {from}. {detail}',
    'selfUpdate.failed.installer':
      'Обновлена до {to}, но установщик не прошёл: хуки и скиллы могут быть старыми. {detail}',
    'selfUpdate.failed.not-back': 'Обновление до {to} не закончилось: {detail}.',
    'selfUpdate.failed.wake': 'Обновлена до {to}, но wake не вернулся: Настройки → Сон и пробуждение….',
    'selfUpdate.err.setting': 'Такой настройки обновлений доска не знает.',
    'selfUpdate.err.op': 'Неизвестный запрос.',
    'selfUpdate.doctor': 'Обновляется сама из git',
    'selfUpdate.doctor.off': 'Выключено: включается в Настройки → Обновления….',
    'selfUpdate.doctor.fix': 'Настройки → Обновления…, или board update, чтобы попробовать сейчас',
    'selfUpdate.doctor.fixInstaller':
      'Следующая проверка запустит его снова; запустить сейчас: herdr plugin action invoke agent-board.install',
    'selfUpdate.doctor.fixCall': 'Обновить сейчас, оборвав звонок или перенос: board update --force',
    'selfUpdate.doctor.fixBack':
      'Ошибка на экране панели доски. Когда исправление будет в upstream, git pull в папке доски его принесёт: run.ts перезапускает доску на любое изменение кода.',
  },
}
