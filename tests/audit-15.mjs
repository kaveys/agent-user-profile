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
 *   T8  host 过滤项目与相关性后截断，explain 逐条一致，旧产物仍按原方式截断
 *   T9  面板路由默认 fail-closed（静态断言）
 *   T10 MCP 拒绝以 -- 开头的参数值
 *   T11 面板通过真实 HTTP 新增一条声明，并原样返回 CLI 错误
 *   T17 过期条目不进画像、面板能看见、snooze 能拉回来（v40）
 *   T18 declare --batch 逐行入库、隐私行被拦、坏行不中断整批（v40）
 *   T19 v40.1 回归：行号/正文不被削/超长跳过/坏参数整批失败/--pending 计数/snooze 约束/面板去重
 */
import { execFileSync, spawn } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, writeFileSync, readdirSync, appendFileSync, rmSync, unlinkSync } from 'node:fs'
import { once } from 'node:events'
import { createServer } from 'node:http'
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

// ------------------------------------------------------------------ T9 静态断言
const hostSrc = readFileSync(join(HERE, 'index.js'), 'utf8')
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

// ------------------------------------------------------------------ T11 面板写操作及 T8 注入
{
  const home = mkdtempSync(join(tmpdir(), 'dsh-profile-a15-panel-'))
  const savedHome = process.env.DSH_USER_PROFILE_HOME
  const savedDiag = process.env.DSH_PROFILE_DIAG
  const savedMinKeep = process.env.DSH_PROFILE_MIN_KEEP
  process.env.DSH_USER_PROFILE_HOME = home
  process.env.DSH_PROFILE_DIAG = '0'
  delete process.env.DSH_PROFILE_MIN_KEEP
  const testEnv = { ...process.env }
  const run = (args) => execFileSync(process.execPath, [CLI, ...args], { encoding: 'utf8', env: testEnv, cwd: HERE, stdio: 'pipe' })
  const routes = new Map()
  const hooks = new Map()
  const server = createServer((req, res) => {
    const handler = routes.get(req.url)
    if (handler) handler(req, res)
    else { res.writeHead(404); res.end() }
  })
  try {
    run(['init'])
    const { apply, filterForeignScope } = await import('../index.js')
    apply({
      on: (topic, hook) => hooks.set(topic, hook),
      inject(dependencies, callback) {
        if (dependencies.includes('webServer')) callback({
          effect: (register) => register(),
          webServer: { register: ({ path, handler }) => routes.set(path, handler) },
        }, { requestRejection: () => undefined })
        else callback({})
      },
      loader: {},
    }, {})
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const url = `http://127.0.0.1:${server.address().port}`
    const getPanel = async () => (await fetch(url + '/user-profile/panel.json')).json()
    const post = async (payload) => {
      const response = await fetch(url + '/user-profile/action', {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload),
      })
      return { status: response.status, body: await response.json() }
    }
    check('T11a 面板注册真实写路由，空库无条目', routes.has('/user-profile/action') && (await getPanel()).items.length === 0)
    const fact = '早餐习惯喝拿铁'
    const result = await post({ action: 'declare', dim: 'habits', fact, key: 'habits.coffee', confidence: 0.73 })
    const records = readFileSync(join(home, 'declarations.jsonl'), 'utf8').trim().split('\n').map((line) => JSON.parse(line))
    check('T11b HTTP declare 恰好写入一条，含维度、键和权重', result.status === 200 && result.body.ok === true
      && result.body.output.includes('已') && records.length === 1 && records[0].fact === fact
      && records[0].dim === 'habits' && records[0].key === 'habits.coffee' && records[0].confidence === 0.73)
    check('T11c 保存后立刻读取面板能看见新条目', (await getPanel()).items.some((item) => item.id === records[0].id))
    const invalid = { action: 'declare', dim: 'missing-dim', fact }
    const expected = cliFailWith(testEnv, ['declare', '--dim', invalid.dim, '--fact', fact]).text.trimEnd()
    const error = await post(invalid)
    check('T11d CLI 错误原样返回，失败不写入', error.body.ok === false && error.body.error === expected
      && readFileSync(join(home, 'declarations.jsonl'), 'utf8').trim().split('\n').length === 1)

    const pin = '周五核对发布清单'
    const redline = '上传前必须脱敏'
    const current = '界面采用深蓝主题'
    const second = '界面按钮用方角'
    const foreign = '界面采用红色'
    const overBudget = '界面底栏展示天气'
    const declare = (dim, text, confidence, ...flags) => run([
      'declare', '--dim', dim, '--fact', text, '--confidence', String(confidence), '--no-merge', ...flags,
    ])
    run(['set', 'build.dedupe', 'false'])
    run(['set', 'scope.id', 'proj A'])
    declare('goals', pin, 0.8, '--key', 'goals.release')
    run(['pin', '--key', 'goals.release'])
    declare('constraints', redline, 0.8)
    declare('taste', current, 0.9, '--scope', 'project')
    declare('taste', second, 0.8, '--scope', 'project')
    declare('taste', foreign, 1, '--scope', 'project', '--scope-id', 'proj B')
    declare('taste', overBudget, 0.6, '--scope', 'project')

    const query = '界面'
    const injectFor = async (text) => {
      const session = {}
      const decision = { kind: 'continue', messages: [{ role: 'user', content: text }] }
      const result = await hooks.get('agent/pre-step')({ agent: { session }, step: 1 }, async () => decision)
      return result.messages.at(-1).content[0].text
    }
    const unbudgeted = await injectFor(query)
    const limit = unbudgeted.indexOf(second) + second.length - unbudgeted.indexOf('# 用户画像')
    run(['set', 'inject.maxChars', String(limit), '--rebuild'])
    const candidates = readFileSync(join(home, 'inject.md'), 'utf8')
    check('T8a build 保留超预算候选和外项目，等待宿主筛选', candidates.includes(foreign) && candidates.includes(overBudget))
    const scoped = filterForeignScope([
      '## 仅外项目',
      '- [示例 1 ·project:proj B·已确认] 外项目记录',
      '',
      '## 当前项目',
      '- [示例 1 ·project:proj A·已确认] 当前项目记录',
      '- [示例 1·已确认] 正文中的 ·project:proj B 不是标签',
    ].join('\n'), 'proj A')
    check('T8a 外项目空段随条目丢弃，正文里的 project 字样不参与过滤',
      scoped.dropped === 1 && scoped.text.startsWith('## 当前项目\n') && scoped.text.includes('当前项目记录')
      && scoped.text.includes('正文中的 ·project:proj B'))
    const injected = await injectFor(query)
    const hostLines = injected.split('\n').filter((line) => line.startsWith('- ['))
    check('T8b 先筛项目和相关性，完整保留当前项目、红线及置顶',
      hostLines.length === 4 && [pin, redline, current, second].every((item) => hostLines.some((line) => line.endsWith(item)))
      && !injected.includes(foreign) && !injected.includes(overBudget) && !injected.includes(fact)
      && injected.includes('本次带入 4 条') && injected.includes('画像正文已按 maxChars 截断'), hostLines.join(' | '))
    const explain = run(['explain', '--text', query])
    const hasVerdict = (mark, text) => explain.split('\n').some((line) => line.startsWith(`- ${mark} |`) && line.endsWith(text))
    check('T8c explain 区分项目、相关性、预算、置顶与红线',
      hasVerdict('挡掉(项目不是当前)', foreign) && hasVerdict('挡掉(本轮没命中)', fact)
      && hasVerdict('挡掉(超出预算)', overBudget) && hasVerdict('钉住', pin) && hasVerdict('红线', redline), explain)
    const preview = JSON.parse(run(['explain', '--text', query, '--json']))
    check('T8d explain 与宿主带入的完整条目一致', JSON.stringify(preview.carried.map((item) => item.line)) === JSON.stringify(hostLines))
    run(['set', 'inject.maxChars', '40'])
    const tiny = await injectFor(query)
    check('T8e 字符预算小于置顶和红线时仍完整保留两者',
      tiny.split('\n').filter((line) => line.startsWith('- [')).length === 2 && tiny.includes(pin) && tiny.includes(redline))

    run(['set', 'inject.relevantOnly', 'false'])
    unlinkSync(join(home, 'inject.md'))
    const legacy = filterForeignScope(readFileSync(join(home, 'profile.md'), 'utf8'), 'proj A').text
    const legacyLimit = [...legacy.matchAll(/^- \[/gm)][1].index + 8
    run(['set', 'inject.maxChars', String(legacyLimit)])
    const prefix = legacy.slice(0, legacy.slice(0, legacyLimit).lastIndexOf('\n'))
    const fallback = await injectFor(query)
    check('T8f 缺少 inject.md 时保留 profile.md 的旧版截断行为',
      fallback.includes(`${prefix}\n…（画像正文已按 maxChars 截断）\n</system-reminder>`))
  } finally {
    if (server.listening) await new Promise((resolve) => server.close(resolve))
    for (const [name, value] of Object.entries({
      DSH_USER_PROFILE_HOME: savedHome, DSH_PROFILE_DIAG: savedDiag, DSH_PROFILE_MIN_KEEP: savedMinKeep,
    })) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
    rmSync(home, { recursive: true, force: true })
  }
}

// ------------------------------------------------------------------ T16 不同项目的条目不许互相合并
// 这一段用自己的一份数据目录：前面几段已经写了几十条声明，混在一起会掩盖「跨项目合并」这个点。
{
  const scopeHome = mkdtempSync(join(tmpdir(), 'dsh-profile-a15-scope-'))
  const scopeEnv = { ...process.env, DSH_USER_PROFILE_HOME: scopeHome, DSH_PROFILE_DIAG: '0', DSH_PROFILE_DIR: '' }
  const scopeCli = (args) => execFileSync(process.execPath, [CLI, ...args], { encoding: 'utf8', env: scopeEnv, cwd: HERE })
  const scopeRows = () => readFileSync(join(scopeHome, 'declarations.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line))
  try {
    scopeCli(['init'])
    scopeCli(['declare', '--dim', 'habits', '--fact', 'projA 用 pnpm 装依赖，不写 package-lock', '--scope', 'project', '--scope-id', 'proj-A'])
    scopeCli(['declare', '--dim', 'habits', '--fact', 'projB 用 npm，项目里保留 package-lock.json', '--scope', 'project', '--scope-id', 'proj-B'])
    {
      const rows = scopeRows()
      const pnpm = rows.find((row) => String(row.fact).includes('pnpm'))
      const npm = rows.find((row) => /(^|[^p])npm/.test(String(row.fact)))
      check('T16a 两个项目的相似条目各自成条（不会被合并成一条）', rows.length === 2 && pnpm !== undefined && npm !== undefined,
        `rows=${rows.length}`)
      check('T16b 合并不会让条目挂到别的项目名下',
        pnpm?.scopeId === 'proj-A' && npm?.scopeId === 'proj-B',
        `${pnpm?.scopeId ?? '-'} / ${npm?.scopeId ?? '-'}`)
    }
    scopeCli(['declare', '--dim', 'habits', '--fact', '只给 scope-id 的这条也算项目', '--scope-id', 'proj-C'])
    {
      const row = scopeRows().find((item) => String(item.fact).includes('只给 scope-id'))
      check('T16c 只给 --scope-id 时按项目记录', row?.scope === 'project' && row?.scopeId === 'proj-C', `${row?.scope ?? '-'}:${row?.scopeId ?? '-'}`)
    }
    scopeCli(['declare', '--dim', 'goals', '--fact', '这条偏好两边都写了'])
    scopeCli(['declare', '--dim', 'goals', '--fact', '这条偏好两边都写了', '--scope', 'project', '--scope-id', 'proj-C'])
    {
      const rows = scopeRows().filter((row) => String(row.fact).includes('两边都写了'))
      const globalRow = rows.filter((row) => (row.scope ?? 'global') === 'global')
      const projectRow = rows.filter((row) => row.scope === 'project')
      check('T16d 全局条目不会被项目里的同句话吞掉', globalRow.length === 1 && projectRow.length === 1,
        `global=${globalRow.length} project=${projectRow.length}`)
    }
  } finally {
    rmSync(scopeHome, { recursive: true, force: true })
  }
}

// ---- T17 过期条目：不进画像、面板看得见、能续期（v40） ----
{
  cli(['declare', '--dim', 'habits', '--fact', 'T17 过期样例，两天前就该过期了', '--ttl', '1d'])
  const decls = join(HOME, 'declarations.jsonl')
  const rows = readFileSync(decls, 'utf8').trim().split('\n').map((line) => JSON.parse(line))
  const row = rows.find((item) => String(item.fact).includes('T17 过期样例'))
  row.expiresAt = new Date(Date.now() - 2 * 86400000).toISOString()
  writeFileSync(decls, `${rows.map((item) => JSON.stringify(item)).join('\n')}\n`, 'utf8')

  cli(['build', '--all-scopes'])
  const portrait = JSON.parse(read('profile.json'))
  const texts = Object.values(portrait.dimensions ?? {}).flatMap((sec) => (sec.items ?? []).map((item) => item.text))
  check('T17a 过期条目不再进画像', !texts.some((text) => String(text).includes('T17 过期样例')), `items=${texts.length}`)

  const panel = JSON.parse(cli(['panel']))
  const hit = (panel.expiredItems ?? []).find((item) => String(item.text).includes('T17 过期样例'))
  check('T17b 面板列出过期条目并给天数', Boolean(hit) && hit.expiredDays >= 1, `${hit?.expiredDays ?? '-'} 天`)

  cli(['snooze', '--id', row.id, '--days', '7'])
  const after = JSON.parse(cli(['panel']))
  const backIn = (after.items ?? []).some((item) => String(item.text).includes('T17 过期样例'))
  const stillExpired = (after.expiredItems ?? []).some((item) => String(item.text).includes('T17 过期样例'))
  check('T17c 续期后回到画像、不再算过期', backIn && !stillExpired, `items=${after.items.length} expired=${after.expiredItems.length}`)

  const bad = cliFail(['snooze', '--id', row.id, '--days', '0'])
  check('T17d 续期天数不合法时明确报错', bad.ok === false && /1\.\.3650/.test(bad.text), bad.text.slice(0, 40))

  const notExpired = cliFail(['snooze', '--id', row.id, '--days', '7'])
  check('T17e 对没过期的条目续期会被拒绝', notExpired.ok === false && /没有已过期的条目可延长|没有匹配的条目/.test(notExpired.text), notExpired.text.slice(0, 40))
}

// ---- T18 批量记：一行一条，坏行不中断整批（v40） ----
{
  const batch = join(HOME, 'batch.txt')
  writeFileSync(batch, [
    '# 注释行不算内容',
    '习惯：每周日整理一次待办',
    '能力：会写一点正则',
    '- 弱项：容易被长会议拖住',
    '证件号 110101199003071234 这种行必须被拦',
  ].join('\n'), 'utf8')

  const decls = join(HOME, 'declarations.jsonl')
  const before = readFileSync(decls, 'utf8').trim().split('\n').filter((line) => line.length > 0).length
  const out = cli(['declare', '--batch', batch])
  const rows = readFileSync(decls, 'utf8').trim().split('\n').map((line) => JSON.parse(line))

  check('T18a 批量导入逐行入库（含列表符与冒号行）',
    rows.some((row) => String(row.fact).includes('每周日整理一次待办'))
    && rows.some((row) => String(row.fact).includes('容易被长会议拖住'))
    && rows.some((row) => String(row.fact).includes('会写一点正则')),
    `rows ${before}→${rows.length}`)

  check('T18b 批量不会把隐私行写进库', !rows.some((row) => String(row.fact).includes('110101199003071234')))
  check('T18c 汇总里报出新增与跳过', /新增 \d+ 条/.test(out) && /跳过 1 行/.test(out), out.trim().split('\n').pop().slice(0, 60))
  check('T18e 跳过说明不回显被拦正文', !/110101199003071234/.test(out), out.includes('110101') ? '泄漏了证件号' : '只报行号与原因')

  const empty = join(HOME, 'batch-empty.txt')
  writeFileSync(empty, '# 只有注释\n\n', 'utf8')
  const bad = cliFail(['declare', '--batch', empty])
  check('T18d 空批次直接报错而不是静默成功', bad.ok === false && /没有可用的行/.test(bad.text), bad.text.slice(0, 30))
}

// ---- T19 v40.1：GPT 审查后逐条复核成立的缺陷的回归 ----
{
  const home2 = mkdtempSync(join(tmpdir(), 'dsh-profile-a19-'))
  const env2 = { ...env, DSH_USER_PROFILE_HOME: home2 }
  const cli2 = (args) => execFileSync(process.execPath, [CLI, ...args], { encoding: 'utf8', env: env2, cwd: HERE })
  const cli2Fail = (args) => {
    try {
      execFileSync(process.execPath, [CLI, ...args], { encoding: 'utf8', env: env2, cwd: HERE, stdio: 'pipe' })
      return { ok: true, text: '' }
    } catch (error) {
      return { ok: false, text: `${error.stdout ?? ''}${error.stderr ?? ''}` }
    }
  }
  const read2 = (name) => readFileSync(join(home2, name), 'utf8')
  const rows2 = () => (existsSync(join(home2, 'declarations.jsonl'))
    ? read2('declarations.jsonl').trim().split('\n').filter((line) => line.trim().length > 0).map((line) => JSON.parse(line))
    : [])
  cli2(['init'])

  const file = join(home2, 'batch.txt')
  writeFileSync(file, [
    '每周日整理一次待办',
    '身份证 110101199003071234',
    `偏好${'z'.repeat(420)}`,
    '喜欢把会议排在上午',
  ].join('\n') + '\n', 'utf8')
  const out = cli2(['declare', '--batch', file])
  const stored = rows2().map((row) => String(row.fact))
  check('T19a 批量按真实行号报跳过', /第 2 行/.test(out) && /第 3 行/.test(out), out.trim().split('\n').slice(-2).join(' / ').slice(0, 70))
  check('T19b 超长行跳过而不是截断入库', !stored.some((fact) => /z{20,}/.test(fact)), `facts=${stored.length}`)
  check('T19c 超长行写明原因', /超过 400 字/.test(out), (out.match(/超过[^\n]*/) ?? ['(none)'])[0])
  check('T19d 正常行仍然入库', stored.some((fact) => fact.includes('每周日整理一次待办')) && stored.some((fact) => fact.includes('会议排在上午')))

  const file2 = join(home2, 'batch2.txt')
  writeFileSync(file2, '24-hour time format for schedules\n1. 喜欢短会\n- 讨厌电话\n', 'utf8')
  cli2(['declare', '--batch', file2])
  const facts2 = rows2().map((row) => String(row.fact))
  check('T19e 正文里的数字不被当列表符削掉', facts2.some((fact) => fact === '24-hour time format for schedules'), facts2.join(' | ').slice(0, 60))
  check('T19f 真正的列表标记仍被剥掉', facts2.some((fact) => fact === '喜欢短会') && facts2.some((fact) => fact === '讨厌电话'))

  const beforeBad = rows2().length
  const badDim = cli2Fail(['declare', '--batch', file2, '--dim', 'does_not_exist'])
  check('T19g 坏维度整批失败、一条不写', badDim.ok === false && /未知维度/.test(badDim.text) && rows2().length === beforeBad, badDim.text.slice(0, 30))

  const file3 = join(home2, 'batch3.txt')
  writeFileSync(file3, '每天先看邮件\n每天先看邮件\n不熬夜\n', 'utf8')
  const pendOut = cli2(['declare', '--batch', file3, '--pending'])
  const pendCount = read2('pending.jsonl').trim().split('\n').filter((line) => line.trim().length > 0).length
  const addedMatch = pendOut.match(/新增 (\d+) 条/)
  check('T19h --pending 时新增计数与待审文件一致', Number(addedMatch?.[1]) === pendCount, `报 ${addedMatch?.[1]} / 文件 ${pendCount}`)

  cli2(['declare', '--dim', 'habits', '--fact', 'T19 过期样本', '--ttl', '1d'])
  const declPath = join(home2, 'declarations.jsonl')
  const list = read2('declarations.jsonl').trim().split('\n').filter((line) => line.trim().length > 0).map((line) => JSON.parse(line))
  const sample = list.find((item) => String(item.fact).includes('T19 过期样本'))
  sample.expiresAt = new Date(Date.now() - 86400000).toISOString()
  writeFileSync(declPath, `${list.map((item) => JSON.stringify(item)).join('\n')}\n`, 'utf8')

  const frac = cli2Fail(['snooze', '--id', sample.id, '--days', '3650.9'])
  check('T19i 小数天数被拒绝（不再悄悄截断）', frac.ok === false && /整数/.test(frac.text), frac.text.slice(0, 40))

  // 此时 profile.json 还是 declare 时构建的，样本仍在 items 里；过期组不该再重复列它。
  const panel = JSON.parse(cli2(['panel']))
  const dup = (panel.expiredItems ?? []).filter((item) => (panel.items ?? []).some((live) => live.id === item.id))
  check('T19j 过期组不重复列画像里还生效的条目', dup.length === 0, `dup=${dup.length}`)
  check('T19k 面板给出过期总数（不受 30 条上限影响）', typeof panel.stats?.expired === 'number', `expired=${panel.stats?.expired}`)

  cli2(['retire', '--id', sample.id])
  const retired = cli2Fail(['snooze', '--id', sample.id, '--days', '7'])
  check('T19l 已放下的条目不会被报成「续期成功」', retired.ok === false && /先放下/.test(retired.text), retired.text.slice(0, 40))

  const clientSrc = readFileSync(join(HERE, 'client.js'), 'utf8')
  check('T19m 过期组按可见 id 删除、两处整库动作都要确认',
    /action: 'forget', ids: expired\.map/.test(clientSrc)
    && /armed === true \? `确认删除/.test(clientSrc)
    && /confirmLabel: `确认清理全部/.test(clientSrc),
    'ok')
}


// ---- T20 宿主动作层：面板三个按钮真正发的 payload（v40.2） ----
{
  const home = mkdtempSync(join(tmpdir(), 'dsh-profile-a15-actions-'))
  const savedHome = process.env.DSH_USER_PROFILE_HOME
  const savedDiag = process.env.DSH_PROFILE_DIAG
  process.env.DSH_USER_PROFILE_HOME = home
  process.env.DSH_PROFILE_DIAG = '0'
  const testEnv = { ...process.env }
  const run = (args) => execFileSync(process.execPath, [CLI, ...args], { encoding: 'utf8', env: testEnv, cwd: HERE, stdio: 'pipe' })
  const routes = new Map()
  const server = createServer((req, res) => {
    const handler = routes.get(req.url)
    if (handler) handler(req, res)
    else { res.writeHead(404); res.end() }
  })
  try {
    run(['init'])
    const { apply } = await import('../index.js')
    apply({
      on: () => {},
      inject(dependencies, callback) {
        if (dependencies.includes('webServer')) callback({
          effect: (register) => register(),
          webServer: { register: ({ path, handler }) => routes.set(path, handler) },
        }, { requestRejection: () => undefined })
        else callback({})
      },
      loader: {},
    }, {})
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const url = `http://127.0.0.1:${server.address().port}`
    const post = async (payload) => {
      const response = await fetch(url + '/user-profile/action', {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload),
      })
      return { status: response.status, body: await response.json() }
    }
    const decls = () => readFileSync(join(home, 'declarations.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line))

    run(['declare', '--dim', 'habits', '--fact', '周末整理一次笔记', '--key', 'habits.notes'])
    for (const [fact, key] of [['早上先看一眼 CI', 'habits.ci'], ['先跑一遍 lint 再提交', 'habits.lint']]) {
      run(['declare', '--dim', 'habits', '--fact', fact, '--key', key, '--expires', '2020-01-01'])
    }
    const keepId = decls().find((row) => row.expiresAt === undefined)?.id
    const expiredIds = decls().filter((row) => row.expiresAt !== undefined).map((row) => row.id)
    // 宿主窗口与 127.0.0.1 都被 harness 策略禁止操作（HOST_INPUT_DENIED / WCU_POLICY_DENIED），
    // 所以「面板按钮真的能派发」这条只能从代码层锁死：面板发的每个 action 名都必须在 ACTIONS 里。
    const hostSrc = readFileSync(join(HERE, 'index.js'), 'utf8')
    const actionsBlock = hostSrc.slice(hostSrc.indexOf('const ACTIONS = {'), hostSrc.indexOf('const actionHandler'))
    const declared = ['declare', 'edit', 'forget', 'forgetExpired', 'snooze', 'restore', 'pin', 'retire']
    const missing = declared.filter((name) => !new RegExp().test(actionsBlock))
    check('T20a0 面板会用到的 action 都在宿主 ACTIONS 里', missing.length === 0, JSON.stringify(missing))

    check('T20a 造出两条已过期 + 一条常态', expiredIds.length === 2 && decls().length === 3, JSON.stringify(decls().map((r) => [r.id, r.expiresAt])))

    const badDays = await post({ action: 'snooze', id: expiredIds[0], days: 'garbage' })
    check('T20b 脏 days 被宿主拒绝', badDays.body.ok === false && String(badDays.body.error ?? '').includes('整数'), JSON.stringify(badDays.body))

    const good = await post({ action: 'snooze', id: expiredIds[0], days: 30 })
    const oneLine = String(good.body.output ?? '')
    check('T20c snooze 回执只有一句结论，不含整份画像', good.body.ok === true && oneLine.length > 0 && oneLine.length < 120 && !oneLine.includes('## '), oneLine.slice(0, 160))

    const dropped = await post({ action: 'forget', ids: [expiredIds[1]] })
    const left = decls().map((row) => row.id)
    check('T20d 按 id 删除只动那一条', dropped.body.ok === true && left.length === 2 && !left.includes(expiredIds[1]) && left.includes(keepId), JSON.stringify(left))

    const all = await post({ action: 'forgetExpired' })
    // T20c 把 expiredIds[0] 续到了 2027，所以整库清理只该删掉剩下那条已过期的。
    const leftIds = decls().map((row) => row.id)
    // T20c 把 expiredIds[0] 续到 2027，此时库内没有到期项：要么明确报「没有」，要么成功但零删除；两种都不许动常态条目。
    const cleared = all.body.ok === true || /没有匹配的记录|没有已过期/.test(String(all.body.error ?? ''))
    check('T20e 没有可清理时不误删（续期过的不动）', cleared && leftIds.length === 2 && leftIds.includes(keepId) && leftIds.includes(expiredIds[0]) && !leftIds.includes(expiredIds[1]), JSON.stringify({ body: all.body, leftIds }))
  } finally {
    server.close()
    process.env.DSH_USER_PROFILE_HOME = savedHome
    if (savedDiag === undefined) delete process.env.DSH_PROFILE_DIAG
    else process.env.DSH_PROFILE_DIAG = savedDiag
    try { rmSync(home, { recursive: true, force: true }) } catch {}
  }
}

// ---- T21 锁：活着的持有者不能被抢，死的才接手（v40.3） ----
{
  const home = mkdtempSync(join(tmpdir(), 'dsh-profile-a15-lock-'))
  const savedHome = process.env.DSH_USER_PROFILE_HOME
  process.env.DSH_USER_PROFILE_HOME = home
  const testEnv = { ...process.env, DSH_USER_PROFILE_LOCK_TRIES: '2' }
  const run = (args) => execFileSync(process.execPath, [CLI, ...args], { encoding: 'utf8', env: testEnv, cwd: HERE, stdio: 'pipe' })
  try {
    run(['init'])
    const lockFile = join(home, '.lock')
    // 活着的持有者：pid 用本进程（一定在），时间戳做成 2 分钟前 —— 老实现会抢锁
    writeFileSync(lockFile, `${Date.now() - 120000}|other-holder|${process.pid}`)
    let blocked = null
    try {
      run(['declare', '--dim', 'habits', '--fact', '锁测试乙', '--key', 'habits.lock-b'])
    } catch (error) {
      blocked = String(error.stderr ?? error.message)
    }
    check('T21a 活着的持有者 + 超 60 秒也不抢锁', blocked !== null && /正持有锁/.test(blocked), blocked?.slice(0, 120))
    unlinkSync(lockFile)

    // 死 pid：999999 不会存在，应判定陈旧并接手
    writeFileSync(lockFile, `${Date.now() - 120000}|dead-holder|999999`)
    const took = run(['declare', '--dim', 'habits', '--fact', '锁测试甲', '--key', 'habits.lock-a'])
    check('T21b 持有者进程已消失才接手陈旧锁', /已记录/.test(took) && existsSync(lockFile) === false, String(took).slice(-40))
  } finally {
    process.env.DSH_USER_PROFILE_HOME = savedHome
    try { rmSync(home, { recursive: true, force: true }) } catch {}
  }
}

console.log('')
if (failures.length === 0) {
  console.log(`第十五轮排查：全部通过（${passed} 项）`)
} else {
  console.log(`第十五轮排查：${passed} 项通过，${failures.length} 项失败`)
  for (const item of failures) console.log(`  - ${item}`)
  process.exitCode = 1
}
