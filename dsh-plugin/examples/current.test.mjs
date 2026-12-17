import { test } from 'node:test'
import { readFileSync } from 'node:fs'

test('read a current order', () => {
  const { amount } = JSON.parse(readFileSync('dsh-plugin/examples/order.json', 'utf8'))
  console.log(JSON.stringify({ amount }))
})
