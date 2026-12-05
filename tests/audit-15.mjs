/**
 * 第十五轮排查 —— 外部强模型（GPT-6.2 sol）对着仓库做的一次对抗式审计。
 *
 * 它报了 12 条，我逐条读码复核，确认 10 条、判 2 条不成立。共同特征还是那件事：
 * 命令退出码 0、界面不报错，但结果不对或东西漏了。
 *
 * 这一轮修的是：
 *   A  项目条目进了提示词却不带 project id → host 端 filterForeignScope 认不出来
 *   B  readJsonl 在「读」的时候就改文件 → 面板刷新能把并发写入的声明写没
 *   C  wise 只跟「上一条记录」比置信度 → 两句随口的话能顶掉明确要求过的那条
 *   D  dedupe --apply-pairs 多对共享同一个 survivor 时覆盖，证据与状态被抹掉
 *   E  ingest 报告回显被拒原文（疑似隐私的句子前 28 字进终端/面板/MCP 回执）
 *   F  import 照抄 provenance（别人的明文摘录进库），且不认自家备份信封
 *   G  再说一遍「已放下」的原句 → 报「已更新」，画像里还是没有
 *   H  host 端再按 maxChars 硬切一次，把钉住/红线切断（CLI 端本来豁免）
 *   I  面板路由在宿主没提供鉴权方法时 fail-open
 *   J  MCP/面板的参数值以 -- 开头会被 CLI 当选项（改校验、扩大修改范围）
 *
 * 覆盖：
 *   T1  只读命令不改 declarations.jsonl；写命令才隔离坏行
 *   T2  同 key 的 global 与 project 条目各成一条，注入行带 ·project:<id>
 *   T3  wise 以「上一个被采纳的值」为基准
 *   T4  --apply-pairs 多对共享 survivor 时状态与证据并集
 *   T5  ingest 报告不回显被拒原文
 *   T6  import 不照抄 provenance.excerpt，自家备份信封可回灌
 *   T7  再说一遍已放下的原句会新建一条活跃记录
 *   T8  host 不再二次截断（静态断言）
 *   T9  面板路由默认 fail-closed（静态断言）
 *   T10 MCP 拒绝以 -- 开头的参数值
 */
import { execFileSync, spawn } from 'node:child_process'
import { mkdtempSync, readFileSync, writeFileSync, existsSync, readdirSync, appendFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = join(dirname(fileURLToPath(import.meta.url)), '..')
const CLI = join(HERE, 'bin', 'profile.mjs')
const MCP = join(HERE, 'mcp', 'server.mjs')
const HOME = mkdtempSync(join(tmpdir(), 'dsh-profile-a15-'))
const env = { ...process.env, DSH_USER_PROFILE_HOME: HOME, DSH_PROFILE_DIAG: '0', DSH_PROFILE_DIR: '' }

let passed = 0
const failures = []
const check = (name, ok, detail = '') => {
  if (ok) {
    passed += 1
    console.log(`PASS  ${name}${detail ? ` — ${detail}` : ''}`)
  } else {
    failures.push(`${name}${detail ? ` — ${detail}` : ''}`)
    console.log(`FAIL  ${name}${detail ? ` — ${detail}` : ''}`)
  }
}
const cli = (args) => execFileSync(process.execPath, [CLI, ...args], { encoding: 'utf8', env, cwd: HERE })
const cliFail = (args) => {
  try {
    execFileSync(process.execPath, [CLI, ...args], { encoding: 'utf8', env, cwd: HERE, stdio: 'pipe' })
    return { ok: true, text: '' }
  } catch (error) {
    return { ok: false, text: `${error.stdout ?? ''}${error.stderr ?? ''}` }
  }
}
const read = (name) => readFileSync(join(HOME, name), 'utf8')
const exists = (name) => existsSync(join(HOME, name))
const rows = () => (exists('declarations.jsonl')
  ? read('declarations.jsonl').split('\n').filter((line) => line.trim().length > 0).map((line) => JSON.parse(line))
  : [])
const json = (name) => JSON.parse(read(name))

cli(['init'])

// ------------------------------------------------------------------ T1 读不改盘
cli(['declare', '--dim', 'taste', '--key', 'taste.dark', '--fact', '用户偏好深色界面'])
appendFileSync(join(HOME, 'declarations.jsonl'), '{"broken":\n', 'utf8')
const before = read('declarations.jsonl')
cli(['status'])
const afterRead = read('declarations.jsonl')
check('T1a 只读命令不改写 declarations.jsonl', before === afterRead,
  `长度 ${before.length} → ${afterRead.length}`)
check('T1b 只读时坏行仍在文件里（没被悄悄丢掉）', afterRead.includes('{"broken":'))
cli(['declare', '--dim', 'taste', '--key', 'taste.light', '--fact', '用户也会用浅色'])
const quarantined = readdirSync(HOME).filter((name) => name.startsWith('declarations.jsonl.bad-'))
check('T1c 写命令持锁时把坏行隔离到 .bad-* 文件', quarantined.length === 1, quarantined.join(','))
check('T1d 隔离后正文仍完好', !read('declarations.jsonl').includes('{"broken":'))

// ------------------------------------------------------------------ T2 分组按 scope
cli(['declare', '--dim', 'taste', '--key', 'taste.hook', '--fact', '偏好用 pnpm'])
cli(['declare', '--dim', 'taste', '--key', 'taste.hook', '--fact', '偏好用 yarn', '--scope', 'project', '--scope-id', 'proj-a'])
cli(['build', '--all-scopes'])
const built = json('profile.json')
const hookItems = Object.values(built.dimensions).flatMap((section) => section.items)
  .filter((item) => item.key === 'taste.hook')
check('T2a 同 key 的 global 与 project 条目各成一条', hookItems.length === 2, `items=${hookItems.length}`)
check('T2b project 条目带 scopeId', hookItems.some((item) => item.scopeId === 'proj-a'))
const inject = read('inject.md')
check('T2c 注入行带 ·project:<id>（host 才能过滤外项目）', /·project:proj-a/.test(inject),
  (inject.match(/·project[^\]]*/) ?? ['(none)'])[0])

// ------------------------------------------------------------------ T3 wise 以被采纳值为基准
const wiseHome = mkdtempSync(join(tmpdir(), 'dsh-profile-a15-wise-'))
const wiseEnv = { ...env, DSH_USER_PROFILE_HOME: wiseHome }
const wiseCli = (args) => execFileSync(process.execPath, [CLI, ...args], { encoding: 'utf8', env: wiseEnv, cwd: HERE })
wiseCli(['init'])
wiseCli(['declare', '--dim', 'constraints', '--key', 'constraints.upload', '--fact', '对外发布前必须彻底脱敏', '--confidence', '1'])
wiseCli(['declare', '--dim', 'constraints', '--key', 'constraints.upload', '--fact', '偶尔可以先不脱敏', '--confidence', '0.6'])
wiseCli(['declare', '--dim', 'constraints', '--key', 'constraints.upload', '--fact', '这次就不脱敏了吧', '--confidence', '0.7'])
wiseCli(['build', '--all-scopes'])
const wiseProfile = JSON.parse(readFileSync(join(wiseHome, 'profile.json'), 'utf8'))
const wiseFacts = Object.values(wiseProfile.dimensions).flatMap((section) => section.items)
  .filter((item) => item.key === 'constraints.upload')
  .map((item) => item.text)
check('T3 两句低置信度的话顶不掉明确要求过的那条', wiseFacts.length === 1 && wiseFacts[0].includes('彻底脱敏'),
  wiseFacts.join(' | ') || '(empty)')

// ------------------------------------------------------------------ T4 --apply-pairs 共享 survivor
cli(['declare', '--dim', 'habits', '--key', 'habits.a', '--fact', '习惯先给结论再给证据', '--confidence', '0.9'])
const keepId = rows().find((row) => row.fact.includes('先给结论')).id
cli(['declare', '--dim', 'habits', '--key', 'habits.b', '--fact', '喜欢先说结论再说理由', '--confidence', '0.7', '--no-merge'])
const drop1 = rows().find((row) => row.fact.includes('先说结论再说理由')).id
cli(['declare', '--dim', 'habits', '--key', 'habits.c', '--fact', '结论要放在最前面', '--confidence', '0.8', '--no-merge'])
const drop2 = rows().find((row) => row.fact.includes('结论要放在最前面')).id
cli(['pin', '--id', drop2])
cli(['dedupe', '--apply-pairs', `${keepId}|${drop1},${keepId}|${drop2}`])
const afterPairs = rows()
const survivor = afterPairs.find((row) => row.id === keepId)
check('T4a 两次合并后 survivor 仍在', survivor !== undefined)
check('T4b 证据并集（两条被并的都记在 mergedFrom）',
  Array.isArray(survivor?.mergedFrom) && survivor.mergedFrom.length === 2,
  `mergedFrom=${survivor?.mergedFrom?.length ?? 0}`)
check('T4c 置信度取并集里的最大值', Number(survivor?.confidence) === 0.9, `confidence=${survivor?.confidence}`)
check('T4d 被并侧的置顶不丢', typeof survivor?.pinnedAt === 'string', `pinnedAt=${survivor?.pinnedAt ?? 'none'}`)
check('T4e 被吸收的行确实消失', !afterPairs.some((row) => row.id === drop1 || row.id === drop2))

// ------------------------------------------------------------------ T5 ingest 不回显被拒原文
const ingestOut = cli(['ingest', '--text', '我的密码是 Abc12345! 记住这句话。还有用户喜欢深色模式。'])
check('T5 ingest 报告不含被拒原文片段', !ingestOut.includes('Abc12345') && !ingestOut.includes('我的密码'),
  ingestOut.split('\n').filter((line) => line.includes('疑似隐私')).join(' | '))

// ------------------------------------------------------------------ T6 import 的 provenance 与备份信封
const bad = join(tmpdir(), `a15-import-${Date.now()}.json`)
writeFileSync(bad, JSON.stringify([{
  dim: 'taste',
  key: 'taste.plain',
  fact: '用户喜欢简洁的界面',
  provenance: { kind: 'import', at: new Date().toISOString(), excerpt: '我的手机号是 13800138000' },
}]), 'utf8')
cli(['import', '--file', bad])
const imported = rows().find((row) => row.key === 'taste.plain')
check('T6a 导入不照抄 provenance.excerpt 的明文', !JSON.stringify(imported?.provenance ?? {}).includes('13800138000'),
  JSON.stringify(imported?.provenance?.excerpt ?? ''))
cli(['backup', '--out', join(HOME, 'bak')])
const backupFile = join(HOME, 'bak', readdirSync(join(HOME, 'bak')).find((name) => name.endsWith('.json')))
const backupText = readFileSync(backupFile, 'utf8')
const freshHome = mkdtempSync(join(tmpdir(), 'dsh-profile-a15-restore-'))
const freshEnv = { ...env, DSH_USER_PROFILE_HOME: freshHome }
const freshCli = (args) => execFileSync(process.execPath, [CLI, ...args], { encoding: 'utf8', env: freshEnv, cwd: HERE })
freshCli(['init'])
const restored = cliFailWith(freshEnv, ['import', '--file', backupFile])
check('T6b 自家备份信封可以直接回灌', restored.ok && !/没有可导入的条目/.test(restored.text), restored.text.split('\n')[0])
function cliFailWith(customEnv, args) {
  try {
    const text = execFileSync(process.execPath, [CLI, ...args], { encoding: 'utf8', env: customEnv, cwd: HERE, stdio: 'pipe' })
    return { ok: true, text }
  } catch (error) {
    return { ok: false, text: `${error.stdout ?? ''}${error.stderr ?? ''}` }
  }
}
check('T6c 备份里的敏感内容已被脱敏', !backupText.includes('13800138000'), 'no plaintext phone in backup')

// ------------------------------------------------------------------ T7 再说一遍已放下的原句
const retireFact = '喜欢用表情包回消息'
cli(['declare', '--dim', 'interests', '--key', 'interests.meme', '--fact', retireFact])
cli(['retire', '--key', 'interests.meme'])
cli(['build', '--all-scopes'])
cli(['declare', '--dim', 'interests', '--key', 'interests.meme', '--fact', retireFact])
cli(['build', '--all-scopes'])
const memeItems = Object.values(json('profile.json').dimensions).flatMap((section) => section.items)
  .filter((item) => item.key === 'interests.meme')
check('T7 再说一遍已放下的原句会回到画像（不是「已更新」却还是没有）', memeItems.length === 1,
  `items=${memeItems.length}`)

// ------------------------------------------------------------------ T8/T9 静态断言
const hostSrc = readFileSync(join(HERE, 'index.js'), 'utf8')
check('T8 host 不再二次按 maxChars 硬切（budgeted 分支存在）',
  hostSrc.includes('budgeted = false') && hostSrc.includes('!budgeted && limit > 0'))
check('T9 面板无宿主闸门时改走本机同源围栏（不是裸奔）',
  hostSrc.includes('DSH_PROFILE_PANEL_OPEN')
  && hostSrc.includes('sec-fetch-site')
  && hostSrc.includes('panel rejected: loopback host and same-origin required')
  && !/if \(status === undefined\) return false\n            \/\/ 旧实现/.test(hostSrc))

// ------------------------------------------------------------------ T10 MCP 拒绝 -- 开头的值
const mcpCall = async (args) => new Promise((resolve) => {
  const child = spawn(process.execPath, [MCP], { env, cwd: HERE, stdio: ['pipe', 'pipe', 'pipe'] })
  let buffer = ''
  let sent = false
  child.stdout.on('data', (chunk) => {
    buffer += chunk.toString()
    for (const line of buffer.split('\n')) {
      if (!line.trim().startsWith('{')) continue
      let msg
      try { msg = JSON.parse(line) } catch { continue }
      if (msg.id === 2) {
        child.kill()
        resolve(msg)
      }
    }
  })
  const write = (obj) => child.stdin.write(`${JSON.stringify(obj)}\n`)
  write({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'a15', version: '1' } } })
  if (!sent) {
    sent = true
    write({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'profile_declare', arguments: { dim: 'taste', fact: '--ttl 1', key: 'taste.x' } } })
  }
  setTimeout(() => { child.kill(); resolve(undefined) }, 12000)
})
const mcpReply = await mcpCall()
const mcpText = JSON.stringify(mcpReply ?? {})
check('T10 MCP 拒绝以 -- 开头的参数值', /不能以 -- 开头/.test(mcpText), mcpText.slice(0, 160))

console.log('')
if (failures.length === 0) {
  console.log(`第十五轮排查：全部通过（${passed} 项）`)
} else {
  console.log(`第十五轮排查：${passed} 项通过，${failures.length} 项失败`)
  for (const item of failures) console.log(`  - ${item}`)
  process.exitCode = 1
}
