// Keep this module free of handler imports. The webhook needs only names.
export const commands = {
  huify: 'h',
  yasno: 'y',
  dice: 'dice',
  eightBall: '8',
  shrug: 'shrug',
  switchLayout: 'ps',
  image: 'g',
  translate: 't',
  video: 'v',
  currency: 'c',
  currencyText: 'cf',
  currencyNews: 'cs',
  currencyDebug: 'ci',
  statsAllTime: 'z',
  statsDay: 's',
  mentionAll: 'all',
  optOut: 'all_opt_out',
  optIn: 'all_opt_in',
  metrics: 'x',
  wiki: 'w',
  horoscope: 'p',
  weather: 'f',
  toggle: 'toggle',
  allowAI: 'allowai',
  disallowAI: 'disallowai',
} as const

export const translations = {
  tb: 'be',
  tr: 'ru',
  tp: 'pl',
  ts: 'sv',
  td: 'de',
  te: 'en',
} as const

export const REPLY_COMMANDS = [
  ...Object.values(commands),
  ...Object.keys(translations),
]
