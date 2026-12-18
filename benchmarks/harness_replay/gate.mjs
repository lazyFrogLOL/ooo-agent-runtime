// Pure, offline part of the installed plugin. No registration or execution.
import { readFileSync } from 'node:fs'
import { predict, namedPackages, searchIntent, keyOf } from '../../dsh-plugin/installed/predict.mjs'
import { scopes } from '../../dsh-plugin/installed/history.mjs'
import { testCommand, testIntent, exactTest } from '../../dsh-plugin/installed/test-policy.mjs'

function inspect({text,cwd,calls}) {
  const fresh=/(?:重新|实时|最新|即时|此刻|再取|再做一次|刷新|\b(?:fresh|latest|recheck|again|refresh)\b)/iu.test(text)
  const hints=predict(text).filter(h=>!fresh||h.name!=='web_fetch')
  const keys=new Set(hints.map(h=>keyOf(h.name,h.args,cwd)).filter(Boolean))
  const commands=calls.filter(c=>c.name==='bash' && testCommand(c.args.command))
  const test=commands.some(({args})=>{
    const pin={cwd,command:args.command,inputs:[],timeoutMs:args.timeoutMs??120000,sha256:'0'.repeat(64),action:'项目回归'}
    return !!testIntent(text,cwd,[pin]) && exactTest(args,pin)
  })
  return {hints:hints.length, match:calls.filter(c=>keys.has(keyOf(c.name,c.args,cwd))).length,
    manifest:!fresh&&namedPackages(text).length>0, search:searchIntent(text),
    scope:scopes(text,cwd).length>0, test, testCommands:commands.length}
}
process.stdout.write(JSON.stringify(JSON.parse(readFileSync(0,'utf8')).map(inspect)))
