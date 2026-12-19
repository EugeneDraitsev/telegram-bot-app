import type { WeatherData } from '@tg-bot/common'

const DESCRIPTIONS = [
  'небольшой проливной дождь с грозой',
  'переменная облачность с прояснениями',
  'сильный снегопад и метель',
  'туман, местами гололедица',
]

export const makeWeather = (
  overrides: Partial<WeatherData> = {},
): WeatherData => ({
  city: 'Минск',
  country: 'BY',
  countryFlag: '🇧🇾',
  temperature: -3,
  feelsLike: -8,
  humidity: 86,
  windSpeed: 4,
  windDirection: 'СЗ',
  description: 'небольшой снег',
  icon: '🌨',
  hourly: Array.from({ length: 8 }, (_, index) => ({
    hour: (15 + index * 3) % 24,
    temperature: -6 + index,
    description: DESCRIPTIONS[index % DESCRIPTIONS.length],
    icon: '🌨',
    precipitationChance: index * 13,
  })),
  forecast: [
    { tempHigh: 1, tempLow: -6, description: 'снег', icon: '🌨' },
    { tempHigh: 3, tempLow: -2, description: 'облачно', icon: '☁️' },
    { tempHigh: 6, tempLow: 0, description: 'ясно', icon: '☀️' },
  ],
  ...overrides,
})
