// Write the resulting patch OUTSIDE the untrusted project, in a local profile.
import { realpath } from 'node:fs/promises'
import { digestInputs, testCommand } from './test-policy.mjs'

const [command,seconds,...inputs]=process.argv.slice(2)
const timeoutMs=Number(seconds)*1000
if (!testCommand(command) || !Number.isSafeInteger(timeoutMs) || timeoutMs<5000 || timeoutMs>300000 || !inputs.length)
  throw Error("Usage: node pin-test.mjs 'node --test tests/parser.test.mjs' 120 tests src")
const cwd=await realpath(process.cwd())
const sha256=await digestInputs(cwd,inputs)
const config={earlyTests:[{command,cwd,inputs,sha256,timeoutMs}]}
console.log(JSON.stringify([{id:'ooo-resident',name:'dsh-ooo',config}],null,2))
