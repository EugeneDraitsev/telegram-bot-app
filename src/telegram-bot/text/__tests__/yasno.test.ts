import { mock, setSystemTime, spyOn } from 'bun:test'

import { yasnyfy } from '../yasno'

describe('yasnyfy', () => {
  afterEach(() => {
    setSystemTime()
    mock.restore()
  })

  test.each([
    ['2016-11-10', '2016', 'Ясна'],
    ['2017-11-10', '2k17', 'Ясно'],
    ['2018-11-10', '20!8', 'Ясно'],
    ['2019-11-10', '2k19', 'Ясно'],
    ['2019-04-01', '1 Апреля 19 года', 'Ясно😐'],
    ['2021-11-10', '2️⃣0️⃣2️⃣1️⃣', 'Ясно'],
  ])('formats quoted and empty messages on %s', (date, year, reply) => {
    setSystemTime(new Date(date + 'T12:00:00Z'))
    expect(yasnyfy('тест')).toBe(`\n\\>${year}\n\\>тест\n${reply}`)
    expect(yasnyfy('')).toBe(`\n\\>${year}\n${reply}`)
  })

  test('uses the Imperial date for 2020', () => {
    setSystemTime(new Date('2020-11-10T12:00:00Z'))
    expect(yasnyfy('тест')).toMatch(/^\n\\>0 \d{3} 020\\\.M3\n\\>тест\nЯсно$/)
    expect(yasnyfy('')).toMatch(/^\n\\>0 \d{3} 020\\\.M3\nЯсно$/)
  })

  test.each([
    [2022, 0, '² ⁰ ² ²'],
    [2022, 0.5, '２０２２'],
    [2023, 0, '||202 :3||'],
    [2023, 0.25, '||2023||'],
    [2023, 0.5, '||MMXXIII||'],
    [2023, 0.75, '023\\.M3||'],
  ] as const)('selects the %i variant at %f', (year, value, expected) => {
    setSystemTime(new Date(`${year}-11-10T12:00:00Z`))
    spyOn(Math, 'random').mockReturnValue(value)
    expect(yasnyfy('тест')).toContain(expected)
  })
})
