import { mkdirSync } from 'node:fs'
import { resolve } from 'node:path'
import { pack } from './pack.mjs'

if (!process.argv[2]) throw Error('Provide a new output directory')
const dir = resolve(process.argv[2])
mkdirSync(dir)
console.log(await pack(dir, { resident: true }))
