import { puntoSwitcher } from '../punto-switcher'

test.each([
  ['ghbdtn', 'привет'],
  ['ghbdtnbrb dctv', 'приветики всем'],
  ['руддщ еруку', 'hello there'],
  ['', ''],
])('puntoSwitcher(%j) returns %j', (input, expected) => {
  expect(puntoSwitcher(input)).toBe(expected)
})
