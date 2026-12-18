// Write the resulting patch OUTSIDE the untrusted project, in a local profile.
import { realpath } from 'node:fs/promises'
import { digestInputs, testCommand } from './test-policy.mjs'

const argv=process.argv.slice(2)
const allowBackground=argv[0]==='--jobs' && !!argv.shift()
const action=argv[0]==='--action' ? argv.splice(0,2)[1] : undefined
if (action!==undefined && !/^[\p{Script=Han}]{2,12}(?:回归|测试)$/u.test(action)) throw Error('Invalid action')
const [command,seconds,...inputs]=argv
const timeoutMs=Number(seconds)*1000
if (!testCommand(command) || !Number.isSafeInteger(timeoutMs) || timeoutMs<5000 || timeoutMs>300000 || !inputs.length)
  throw Error("Usage: node pin-test.mjs [--jobs] [--action 项目回归] 'node --test tests/parser.test.mjs' 120 tests src")
const cwd=await realpath(process.cwd())
const sha256=await digestInputs(cwd,inputs)
const config={earlyTests:[{command,action,allowBackground,cwd,inputs,sha256,timeoutMs}]}
console.log(JSON.stringify([{id:'ooo-resident',name:'dsh-ooo',config}],null,2))
