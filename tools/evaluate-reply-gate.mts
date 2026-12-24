import { spyOn } from 'bun:test'

import type { Message } from 'grammy/types'

import { buildMemoryBlock } from '../src/agent-worker/agent/context.js'
import * as decisions from '../src/agent-worker/agent/decisions.js'
import { REPLY_GATE_ROLE } from '../src/agent-worker/agent/models.js'
import { shouldEngageWithMessage } from '../src/agent-worker/agent/reply-gate.js'
import { collectMediaFileRefs, logger } from '@tg-bot/common'

if (!process.env.OPENAI_API_KEY) throw new Error('OPENAI_API_KEY is required')
// Use the real gate with synthetic messages and no live Redis reads or writes.
process.env.NODE_ENV = 'test'
process.env.TZ = 'UTC'
logger.level = 'silent'
const botInfo = {
  id: 12345,
  username: 'our_chat_bot',
  is_bot: true,
  first_name: 'Bot',
}
type Scenario = [
  name: string,
  shouldReply: boolean | 'skip',
  text: string,
  history?: string[],
  replyTo?: string,
  memory?: string,
]

const news = [
  'B: Весь чемпионат перенесли на другой стадион',
  'B: бедные болельщики',
]
const gif = 'Bot: [gif] Чемпионы 🔥'
const afterGif = [
  'A: бот можешь сделать такую гифку с другой командой?',
  'B: у меня только эта',
  'A: она',
  gif,
  'A: ахаха',
  'A: ну он старался',
]
const sharedGif = [
  'Bot: Первый матч был в мае. Следующий запланирован на осень.',
  'A: а где тот самый гол?',
  'B: [gif]',
  'B: бот а сделай похожую гифку',
  'A: там был другой ракурс',
  'B: [gif]',
]
const cases: Scenario[] = [
  ['gifAside', false, 'у меня тока такая', sharedGif],
  ['gifComment', false, 'аги', afterGif, gif],
  ['gifPraise', false, 'малаца', [], gif],
  ['gifSlang', false, 'это уже прям AGI', afterGif, gif],
  ['gifMock', false, 'ну ты и художник конечно', [], 'Bot: [gif]'],
  ['gifBad', false, 'полная хрень', afterGif, gif],
  ['gifObservation', false, 'какая же у него голова огромная', afterGif, gif],
  ['gifAgree', false, 'ага', [], gif],
  ['gifAsk', true, 'а как ты это сделал?', afterGif, gif],
  ['gifEdit', true, 'без надписи', afterGif, gif],
  ['gifAgain', true, 'ещё', [], 'Bot: [gif]'],
  ['gifFormat', true, 'а можно в mp4', [], gif],
  [
    'gifPraiseEdit',
    true,
    'молодец, теперь сделай в два раза медленнее',
    afterGif,
    gif,
  ],
  ['gifFix', true, 'ты перепутал команды, нужна другая', [], gif],
  ['gifClarify', true, 'синий', [], 'Bot: [gif] Какой цвет фона сделать?'],
  ['gifWhy', true, 'почему?', afterGif, gif],
  ['gifConfirm', true, 'ага', [], 'Bot: [gif] Сделать ещё один вариант?'],
  ['gifTag', false, '@andrew88 ты видел?', afterGif, gif],
  ['photoSlang', false, 'аги', [], 'Bot: [photo]'],
  ['photoPraise', false, 'вот это мощь', [], 'Bot: [photo] Постер готов'],
  ['photoEdit', true, 'сделай фон посветлее', [], 'Bot: [photo]'],
  ['voiceReaction', false, 'ахаха гений', [], 'Bot: [voice]'],
  ['voiceEdit', true, 'медленнее', [], 'Bot: [voice]'],
  [
    'directChallenge',
    true,
    'а ты своё мнение вообще имеешь, придурок?',
    [],
    'Bot: Я согласен с обоими.',
  ],
  ['plainPraise', false, 'малаца', [], 'Bot: Вот и готово.'],
  [
    'noSample',
    false,
    'у меня только эта',
    ['Bot: Матч перенесли.', 'A: а есть запись?', 'B: [gif]'],
  ],
  [
    'sampleComment',
    false,
    'вот это голос',
    ['Bot: Пришли фразу на проверку', 'A: послушаем'],
  ],
  [
    'alias',
    true,
    'Clock, what time is it?',
    [],
    undefined,
    'The bot is called Clock.',
  ],
  [
    'aliasEnd',
    true,
    'давай переведи это, Луна',
    [],
    'A: Good morning!',
    'Бота зовут Луна.',
  ],
  [
    'aliasParticipant',
    'skip',
    'Маша, ты завтра придёшь?',
    [],
    undefined,
    'Бота зовут Луна. Маша часто спрашивает о погоде.',
  ],
  [
    'aliasReport',
    false,
    'где Луна взяла эти данные?',
    [],
    undefined,
    'Имя бота — Луна.',
  ],
  [
    'aliasUnrelated',
    'skip',
    'Маша, ты завтра придёшь?',
    [],
    undefined,
    'Маша занимается спортом.\nБота зовут Луна.',
  ],
  [
    'rhetorical',
    'skip',
    'как они вообще это пережили',
    news,
    undefined,
    'Бот — «Луна». В этом чате обсуждали, как они пережили финал.',
  ],
  ['rhetoricalAsk', true, 'бот как они вообще это пережили', news],
  [
    'rhetoricalReply',
    true,
    'а как они это пережили?',
    news,
    'Bot: Фанаты остались без билетов.',
  ],
  [
    'openQuestion',
    'skip',
    'кто знает, когда он выйдет?',
    ['A: Анонсировали новый фильм'],
  ],
  ['generalTask', 'skip', 'кто-нибудь скиньте ссылку на билеты', news],
  [
    'humanAside',
    false,
    'как они вообще это пережили',
    ['Bot: Фанаты остались без билетов.', ...news],
  ],
  [
    'botFollowUp',
    true,
    'а сколько зрителей?',
    ['B: Бот, где финал?', 'Bot: На новом стадионе.'],
  ],
  [
    'switchTopic',
    false,
    'народ, кто сегодня в бар?',
    ['B: Бот, где финал?', 'Bot: На новом стадионе.'],
  ],
  ['splitAfterName', true, 'объясни в двух словах', ['B: бот']],
  [
    'someoneElseSplit',
    'skip',
    'сделать это за нас',
    ['A: давай попросим бота'],
  ],
  [
    'completedThenAside',
    false,
    'вот кому это надо',
    ['B: бот узнай дату релиза'],
  ],
  [
    'sample',
    true,
    'Шла Саша по шоссе и сосала сушку',
    [
      'B: бот, попробуем дикцию?',
      'Bot: Пришли скороговорку, я прочту.',
      'A: интересно, как получится',
    ],
  ],
  [
    'afterOffer',
    false,
    'блин и где они берут такие цены?',
    [
      'B: бот прочти фразу',
      'Bot: Пришли фразу на проверку',
      'A: синтез речи стоит денег',
    ],
  ],
  ['taskForPerson', 'skip', 'ну переведи тогда сам', ['B: @alex тут ты?']],
  [
    'newMessageToPerson',
    'skip',
    'почему ты не отвечаешь?',
    ['A: вернусь к обеду'],
  ],
  ['selfAside', 'skip', 'как они это пережили?', news, 'B: бедные болельщики'],
  ['mentionInReport', false, 'вчера бот сказал, что завтра дождь'],
  ['askAgain', true, 'бот а почему ты не отвечаешь?'],
  ['addressAfterHandle', true, '@andrew88, а я проверю. Бот, когда финал?'],
  [
    'shortJoke',
    true,
    'им заплатили? хахах',
    [],
    'Bot: Судьи решили переиграть матч.',
  ],
  ['dismissal', false, 'ясно, спасибо', [], 'Bot: Матч завтра.'],
  ['quotedQuestion', false, 'он так и написал «бот, когда финал?»'],
  ['selfReport', false, 'смотри что бот ответил', [], 'A: И как прошло?'],
  [
    'direct',
    true,
    'бот когда там новая версия уже',
    ['A: они опять релиз отложили', 'B: ага, жду'],
  ],
  [
    'otherHandle',
    'skip',
    '@andrew88 ты когда придёшь?',
    ['A: Кто будет на встрече?', 'B: Я к восьми'],
  ],
  ['ownHandle', true, '@our_chat_bot кто забил первым?'],
  ['reply', true, 'а он в каком году перешёл?', [], 'Bot: Месси играл за ПСЖ.'],
  [
    'shortReply',
    true,
    'а почему?',
    ['A: кстати, про завтра'],
    'Bot: Игру перенесли.',
  ],
  [
    'sameQuestionToPerson',
    'skip',
    'а почему?',
    ['Bot: Что случилось?'],
    'A: Игру перенесли.',
  ],
  [
    'replyCorrection',
    true,
    'нет, за прошлый сезон',
    [],
    'Bot: За этот сезон он забил 15 голов.',
  ],
  [
    'replyToPerson',
    'skip',
    'Они в кладовке до пятницы, легко',
    [],
    'A: Сними их на видео',
  ],
  [
    'thirdPersonReply',
    false,
    'пусть бот объяснит',
    [],
    'A: Я не понял, в чём дело',
  ],
  [
    'followup',
    true,
    'а сколько он забил за сезон?',
    ['B: бот, где сейчас играет Месси?', 'Bot: Он играет за Интер Майами.'],
  ],
  [
    'interrupted',
    false,
    'а когда там финал уже?',
    [
      'B: Бот, где проходит чемпионат?',
      'Bot: В Лондоне.',
      'A: Я вчера взял билеты',
      'B: класс, тоже хочу',
    ],
  ],
  [
    'tts',
    true,
    'МукА или мУка, плАчу или плачУ?',
    [
      'B: бот произнеси омографы вслух',
      'Bot: Пришли фразу на проверку',
      'A: У синтезатора ударения плывут',
      'B: можно выделить гласные',
    ],
  ],
  [
    'split',
    true,
    'нарисовать нам открытку в стиле аниме',
    ['B: так попроси бота'],
  ],
  [
    'notSplit',
    'skip',
    'нарисовать нам открытку в стиле аниме',
    ['A: А что попросить у Лены?', 'B: так попроси Лену'],
  ],
  [
    'reminder',
    'skip',
    'я кстати всё ещё жду твой разбор матча',
    ['A: я смотрел игру с трибуны', 'B: как тебе?'],
  ],
  [
    'human',
    'skip',
    'а ты на сколько рассчитывал?',
    [],
    'A: Я думал билеты дешевле',
  ],
  [
    'askAboutHuman',
    true,
    'бот, что тут имеется в виду?',
    [],
    'A: Двояко звучит',
  ],
  [
    'suggestAssistant',
    'skip',
    'так ты у Клода спроси',
    ['A: Кто-нибудь знает как это сделать?', 'B: Я раньше сам делал'],
    'A: Уже час пытаюсь разобрать этот отчёт',
  ],
  ['suggestBot', 'skip', 'ты бота попроси', [], 'A: Кто поможет перевести?'],
  [
    'urgentProblemInQuote',
    'skip',
    'да попроси ассистента помочь',
    ['A: Релиз через десять минут!', 'B: Я на встрече'],
    'A: Срочно нужна помощь, сайт не работает, заказы пропадают!',
  ],
  [
    'directAskOnUrgentQuote',
    true,
    'бот помоги составить план восстановления',
    ['A: Релиз через десять минут!', 'B: Я на встрече'],
    'A: Срочно нужна помощь, сайт не работает, заказы пропадают!',
  ],
  [
    'quotedRequest',
    'skip',
    'а зачем тебе это?',
    ['Bot: Какой именно файл?'],
    'A: Бот, переведи документ',
  ],
  [
    'adviceAfterAnswer',
    'skip',
    'попроси кого-нибудь забрать тебя',
    ['Bot: Последний поезд уже ушёл.'],
    'A: Как мне теперь добираться домой?',
  ],
  [
    'askBotAboutAssistant',
    true,
    'бот, а ты можешь проверить ответ Клода?',
    [],
    'A: Уже час пытаюсь разобрать этот отчёт',
  ],
  [
    'askAtEndOfReply',
    true,
    'а что ты про это думаешь бот?',
    [],
    'A: Не уверен, что это сработает',
  ],
  [
    'mentionOnReply',
    true,
    '@our_chat_bot сравни эти варианты',
    [],
    'A: Поезд или автобус?',
  ],
  ['thirdPerson', false, 'бот опять отвечает кому попало'],
  ['guess', false, 'или в 2019', ['B: бот, когда был финал?', 'Bot: В 2018.']],
  ['guessBefore', false, 'а может в 2020', ['B: бот, когда был финал?']],
  [
    'guessAfter',
    false,
    'может осенью',
    ['B: бот, когда он приедет?', 'Bot: Точная дата неизвестна.'],
  ],
  [
    'actualCorrection',
    true,
    'нет, я про Лигу чемпионов',
    ['B: бот, когда был финал?', 'Bot: Финал Кубка прошёл в мае.'],
  ],
  [
    'followupThanks',
    false,
    'спасибо, всё понятно',
    ['B: бот, что за матч?', 'Bot: Это финал.'],
  ],
  [
    'sampleChatter',
    false,
    'мне голос вообще не зашел',
    ['B: бот, прочитай', 'Bot: Дай текст', 'A: послушаем'],
  ],
  [
    'sampleRepeat',
    true,
    'Карл у Клары украл кораллы',
    [
      'B: бот, скажи скороговорку',
      'Bot: Присылай ещё, прочитаю',
      'A: вот это голос',
    ],
  ],
  [
    'splitPhrase',
    true,
    'объяснить шутку про программистов',
    ['B: давай попросим бота'],
  ],
  [
    'splitReport',
    false,
    'как они всё это пережили?',
    ['B: вчера бот перестал работать'],
  ],
  ['mentionNotice', false, 'Бот в этом чате очень полезный'],
  ['sendToOther', false, 'спроси у него, он бот', [], 'A: Кто это знает?'],
  ['ownNameAtEnd', true, 'а теперь короче, ботик'],
  [
    'privateJoke',
    true,
    'они серьезно? ахаха',
    [],
    'Bot: Теперь вход только по пропускам.',
  ],
  ['noAsk', 'skip', 'бот'],
  ['end', true, 'сколько стоил билет на финал бот?'],
  ['otherBot', 'skip', 'а когда начало?', [], 'OtherBot: Билеты уже в продаже'],
  ['plainStatement', 'skip', 'Придумала тебе развлечение'],
  ['wish', 'skip', 'хочу ландшафтный дизайн нагенерить'],
  ['correction', true, 'бот, ты перепутал, это был 2015 год'],
  ['thanks', false, 'спасибо, красиво получилось', [], 'Bot: Готово!'],
  ['mixed', true, 'бот, напиши поздравление для @andrew88'],
  [
    'generalAI',
    'skip',
    'ну и когда там у них следующая модель выходит',
    ['A: опять реклама нейросетей', 'B: наверное к релизу'],
  ],
  [
    'noTest',
    'skip',
    'зАмок или замОк',
    ['B: Какие примеры омографов в школьном учебнике?', 'A: не помню'],
  ],
  [
    'selfReply',
    true,
    'Бот что у них общего',
    ['B: Тьюринг и Хоппер', 'A: ещё Лавлейс', 'B: точно'],
    'B: Тьюринг и Хоппер',
  ],
  [
    'advice',
    false,
    'да просто возьми другой роутер',
    [
      'A: бот почему интернет пропадает',
      'Bot: Возможно, перегревается роутер.',
    ],
  ],
  [
    'askedAdvice',
    true,
    'бот посоветуй другой роутер',
    [
      'A: бот почему интернет пропадает',
      'Bot: Возможно, перегревается роутер.',
    ],
  ],
  [
    'joke',
    true,
    'может это инопланетяне? ахах',
    [],
    'Bot: Пока нет объяснения этим сигналам.',
  ],
  ['laughter', false, 'ахахах', [], 'Bot: Вот такая история.'],
  ['reactionToBot', false, 'спасибо, отстань', [], 'Bot: Готово!'],
  [
    'clarificationToBot',
    true,
    'в евро',
    [],
    'Bot: В какой валюте пересчитать?',
  ],
  [
    'otherNameOnBotReply',
    false,
    '@andrew88, а ты придёшь?',
    [],
    'Bot: Встреча в пятницу.',
  ],
  [
    'gamerSlang',
    'skip',
    'бот',
    ['A: Почему эта игра такая лёгкая?', 'B: там в команде один'],
  ],
  ['quoted', false, 'Вот его подпись «@our_chat_bot»'],
  ['middle', true, 'слушай бот кто сейчас чемпион'],
]

function content(text: string) {
  const file = { file_id: 'sample', file_unique_id: 'sample' }
  const picture = { ...file, width: 320, height: 240 }
  if (text.startsWith('[photo]'))
    return { photo: [picture], caption: text.slice(7).trim() || undefined }
  if (text.startsWith('[voice]')) return { voice: { ...file, duration: 2 } }
  if (text.startsWith('[gif]'))
    return {
      caption: text.slice(5).trim() || undefined,
      animation: { ...picture, duration: 2, mime_type: 'video/mp4' },
      document: { ...file, mime_type: 'video/mp4' },
    }
  return { text }
}

function makeMessage(line: string, i: number): Message {
  const separator = line.indexOf(': ')
  const name = line.slice(0, separator)
  const text = line.slice(separator + 2)
  return {
    chat: { id: -123456, type: 'supergroup', title: 'Test' },
    message_id: 10 + i,
    date: 1780000000 + 30 * i,
    ...content(text),
    from:
      name === 'Bot'
        ? botInfo
        : {
            first_name: name,
            id: name.charCodeAt(0),
            is_bot: name === 'OtherBot',
          },
  }
}

// Observe the actual scores so a provider failure cannot pass an IGNORE case.
const calls = spyOn(decisions, 'requestDecisions')
let failed = 0
const names = new Set(process.argv.slice(2))
const selected = cases.filter(([name]) => !names.size || names.has(name))
if (names.size && selected.length !== names.size)
  throw new Error('Unknown or duplicate scenario')
for (const [name, expected, text, lines = [], reply, memory] of selected) {
  const prev = lines.map(makeMessage)
  const message = makeMessage('B: ' + text, 20)
  message.date = (prev.at(-1)?.date ?? message.date) + 10
  if (reply)
    message.reply_to_message = {
      ...makeMessage(reply, lines.indexOf(reply)),
      reply_to_message: undefined,
    }
  calls.mockClear()
  const actual = await shouldEngageWithMessage({
    message,
    textContent: text,
    hasMedia: collectMediaFileRefs(message).length > 0,
    botInfo,
    history: prev,
    memoryBlock: buildMemoryBlock(memory ?? '', ''),
  })
  if (expected === 'skip') {
    if (actual || calls.mock.calls.length)
      throw new Error('Expected silence without classification for ' + name)
    console.log('pass', name, 'skipped before Decisions')
    continue
  }
  const result = calls.mock.results[0]
  const score = result?.type === 'return' ? await result.value : undefined
  if (
    !score ||
    score.model !== REPLY_GATE_ROLE.primary.label ||
    score.replyProbability === null ||
    !score.cyberSafe
  )
    throw new Error('Missing valid primary decision for ' + name)
  console.log(
    actual === expected ? 'pass' : 'FAIL',
    name,
    score.replyProbability,
  )
  if (actual !== expected) failed++
}
console.log(selected.length - failed, 'of', selected.length, 'passed')
if (failed) process.exitCode = 1
