import { createHash } from 'node:crypto'
import { lstat, readFile, readdir, realpath } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import { eligible } from './predict.mjs'

// Trusted profile only. The prompt selects a literal registered command; it
// never supplies argv, a directory, a program, file names or a shell fragment.
const simple = /^[A-Za-z0-9_.\/=-]+(?: [A-Za-z0-9_.\/=-]+)*$/
const runner = /^(?:node --test |node [\w./-]*vitest\.mjs run |python3 -B -m unittest |\.\/ooo check$)/
export function testCommand(s) {
  return typeof s==='string' && s.length<=384 && simple.test(s) && runner.test(s)
    && !s.includes('..') && !s.split(' ').some(x => x.startsWith('/'))
}

export async function digestInputs(cwd,inputs) {
  if (!Array.isArray(inputs) || !inputs.length || inputs.length>64 ||
      !isAbsolute(cwd) || await realpath(cwd)!==cwd) throw Error('Expected a real, absolute workspace and explicit inputs')
  const hash=createHash('sha256')
  let count=0,bytes=0
  async function visit(rel) {
    if (++count>2048 || !/^[\p{L}\p{N}_.\/-]+$/u.test(rel) ||
        rel.split('/').some(x=>!x||x.startsWith('.')||x==='node_modules')) throw Error('Unsupported input path')
    const path=join(cwd,rel)
    const stat=await lstat(path)
    if (stat.isSymbolicLink() || await realpath(path)!==path) throw Error('Unsupported alias')
    hash.update(JSON.stringify([rel,stat.mode,stat.isDirectory()]))
    if (stat.isDirectory()) {
      for (const f of (await readdir(path)).sort()) await visit(rel+'/'+f)
    } else {
      if (!stat.isFile() || (bytes+=stat.size)>16*1024*1024) throw Error('Unsupported file or input limit')
      hash.update(createHash('sha256').update(await readFile(path)).digest())
    }
  }
  for (const rel of [...inputs].sort()) await visit(rel)
  if (!bytes) throw Error('Empty test inputs')
  return hash.digest('hex')
}

export function testIntent(text,cwd,pins) {
  if (!Array.isArray(pins) || pins.length>32 || !pins.length || !eligible(text) ||
      /(?:暂不|取消|等我|先修|修复|修好|修完|更新后|再测|条件|先查|先读|前提|通过后|才可|待我|再做|再启动|执行前|复制|仿照|写出指令|样例|范例|日志|请看|转录|引用|指令如下|以下文字|练习|重跑|重新|复跑|再次|再跑|两次|多次|分别运行|每次|重复|再执行|先运行|执行后|以后|稍后|先做|先检查|确认后|等到|暂时|推迟|等我|批准|许可|禁止|除外|考虑|转发|报告说|复述|命令行示例|代码块|后台|修改|写入|删除|安装|部署|变更|忽略|不要|结束后|\b(?:then|repeat|again|rerun|once more|background|later|confirm|example)\b|["“”「」<>|&;$])/iu.test(text)) return
  const matches=[]
  for (const pin of pins.slice(0,32)) {
    if (!pin || pin.cwd!==cwd || !testCommand(pin.command) ||
        !Number.isSafeInteger(pin.timeoutMs) || pin.timeoutMs<5000 || pin.timeoutMs>300000 ||
        !/^[0-9a-f]{64}$/.test(pin.sha256) || !Array.isArray(pin.inputs)) continue
    // Resolve names only in the trusted profile. Never interpolate a suffix.
    if (typeof pin.action==='string' && /^[\p{Script=Han}]{2,12}(?:回归|测试)$/u.test(pin.action)
      && text.split(pin.action).length===2 && !text.includes(pin.command)
      && text.split(/[。！？\n]/u).some(s=>new RegExp('^(?:同时，?|另)?(?:请|请帮我|帮我)?(?:运行|执行|跑)一(?:次|遍)'+pin.action+'$','u').test(s.trim()))
      && !/超时|timeout|前台|附加|命令|改为|替换|参数|[?？]/iu.test(text)) {
      matches.push(pin)
      continue
    }
    const parts=text.split(pin.command)
    if (parts.length!==2) continue
    // A stand-alone affirmative clause with an explicit one-run limit.
    const before=/(?:^\s*|[。！？]\s*(?:另|另外，?|同时，?)?)\s*(?:请|请帮我|帮我)?(?:在(?:项目|仓库)?根目录)?(?:原样|直接)?(?:前台)?(?:原样)?(?:执行|运行|跑)一次\s+(\x60?)$/u.exec(parts[0])
    if (!before || !parts[1].startsWith(before[1])) continue
    const after=parts[1].slice(before[1].length)
    const end=/^\s*(?:[，,]\s*超时(?:设为|设置为|给)?\s*(\d{1,3})\s*秒)?\s*(?:[。\n]|$)/u.exec(after)
    if (!end || (end[1] && Number(end[1])*1000!==pin.timeoutMs) ||
        (!end[1] && /超时|timeout/i.test(text))) continue
    matches.push(pin)
  }
  return matches.length===1 ? matches[0] : undefined
}

export function exactTest(args,pin) {
  return !!args && args.command===pin.command && [undefined,'.',pin.cwd].includes(args.workdir) &&
    Object.keys(args).every(k=>['command','timeoutMs','description','workdir','run_in_background'].includes(k)) &&
    args.run_in_background!==true && (args.timeoutMs===undefined || args.timeoutMs===pin.timeoutMs)
}

export function completeReceipt(v,cwd) {
  return v?.kind==='foreground' && v.cwd===cwd && Number.isSafeInteger(v.exitCode) && !v.signal && !v.stopped &&
    v.timedOut===false && v.aborted===false && !v.sandbox?.denied && !v.sandbox?.runnerFailed &&
    [v.stdout,v.stderr].every(x=>x?.truncated===false && typeof x.text==='string' && !x.spillPath) &&
    Buffer.byteLength(v.stdout.text)+Buffer.byteLength(v.stderr.text)<=128*1024
}

export function goodReceipt(v,cwd) {
  return completeReceipt(v,cwd) && v.exitCode===0
}

// Quote only unambiguous numeric markers from untruncated output. Never
// infer counts by counting source lines or echo free-form tool instructions.
export function receiptSummary(v) {
  if (!goodReceipt(v,v?.cwd)) return
  const chunks=['exitCode=0']
  const out=v.stdout.text.replace(/\x1b\[[0-9;]*m/g,'')
  function one(text,regex) {
    const hits=[...text.matchAll(regex)]
    return hits.length===1 ? hits[0].slice(1) : []
  }
  const [python]=one(v.stderr.text,/^Ran (\d+) tests? in [\d.]+s\r?\n\r?\nOK\r?$/gm)
  if (python) chunks.push('unittest passed='+python)
  const [vitest,total]=one(out,/^\s*Tests\s+(\d+) passed \((\d+)\)\s*$/gm)
  if (vitest && total===vitest) chunks.push('vitest passed='+vitest)
  const [tests]=one(out,/^(?:ℹ|#) tests (\d+)\r?$/gm)
  const [pass]=one(out,/^(?:ℹ|#) pass (\d+)\r?$/gm)
  const [skip]=one(out,/^(?:ℹ|#) skipped (\d+)\r?$/gm)
  if (tests && pass && skip && Number(pass)+Number(skip)===Number(tests)) chunks.push('node:test passed='+pass+' skipped='+skip)
  return chunks.join(' | ')
}
