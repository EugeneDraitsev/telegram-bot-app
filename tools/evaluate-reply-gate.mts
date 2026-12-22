import { spyOn } from 'bun:test'

import type { Message } from 'grammy/types'

import {
  buildMemoryBlock,
  historyPreview,
} from '../src/agent-worker/agent/context.js'
import * as decisions from '../src/agent-worker/agent/decisions.js'
import { REPLY_GATE_ROLE } from '../src/agent-worker/agent/models.js'
import { shouldEngageWithMessage } from '../src/agent-worker/agent/reply-gate.js'
import { logger } from '@tg-bot/common'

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
]

const cases: Scenario[] = [
  [
    'direct',
    true,
    'бот когда там новая версия уже',
    ['A: они опять релиз отложили', 'B: ага, жду'],
  ],
  [
    'otherHandle',
    false,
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
    false,
    'нарисовать нам открытку в стиле аниме',
    ['A: А что попросить у Лены?', 'B: так попроси Лену'],
  ],
  [
    'reminder',
    false,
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
  ['noAsk', false, 'бот'],
  ['end', true, 'сколько стоил билет на финал бот?'],
  ['otherBot', false, 'а когда начало?', [], 'OtherBot: Билеты уже в продаже'],
  ['plainStatement', false, 'Придумала тебе развлечение'],
  ['wish', false, 'хочу ландшафтный дизайн нагенерить'],
  ['correction', true, 'бот, ты перепутал, это был 2015 год'],
  ['thanks', false, 'спасибо, красиво получилось', [], 'Bot: Готово!'],
  ['mixed', true, 'бот, напиши поздравление для @andrew88'],
  [
    'generalAI',
    false,
    'ну и когда там у них следующая модель выходит',
    ['A: опять реклама нейросетей', 'B: наверное к релизу'],
  ],
  [
    'noTest',
    false,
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
    false,
    'бот',
    ['A: Почему эта игра такая лёгкая?', 'B: там в команде один'],
  ],
  ['quoted', false, 'Вот его подпись «@our_chat_bot»'],
  ['middle', true, 'слушай бот кто сейчас чемпион'],
]

function makeMessage(line: string, i: number): Message {
  const separator = line.indexOf(': ')
  const name = line.slice(0, separator)
  const text = line.slice(separator + 2)
  return {
    chat: { id: -123456, type: 'supergroup', title: 'Test' },
    message_id: 10 + i,
    date: 1780000000 + 30 * i,
    text,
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
const selected = cases.filter(
  ([name]) => !process.argv[2] || name === process.argv[2],
)
if (!selected.length) throw new Error('Unknown scenario: ' + process.argv[2])
for (const [name, expected, text, lines = [], reply] of selected) {
  const prev = lines.map(makeMessage)
  const message = makeMessage('B: ' + text, 20)
  if (reply)
    message.reply_to_message = {
      ...makeMessage(reply, 1),
      reply_to_message: undefined,
    }
  calls.mockClear()
  const actual = await shouldEngageWithMessage({
    message,
    textContent: text,
    hasMedia: false,
    botInfo,
    previousMessageFromOurBot: prev.at(-1)?.from?.id === botInfo.id,
    recentHistory: historyPreview(prev, 10),
    memoryBlock: buildMemoryBlock('', ''),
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
