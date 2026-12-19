import { throwDice } from '../dice'

describe('throwDice', () => {
  test('pads the result to three digits in the Telegram message', () => {
    expect(throwDice(6, () => 1)).toEqual(`<pre>
  ___
/     \\
| 001 |
\\     /
  ¯¯¯</pre>`)
  })
  test.each([
    [1, 2],
    [6, 6],
    [1000, 999],
  ])('limits the roll for %i sides to %i', (sides, max) => {
    const roll = throwDice(sides, (limit) => limit)
    expect(roll).toContain('| ' + String(max).padStart(3, '0') + ' |')
  })
})
