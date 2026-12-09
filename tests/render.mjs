/**
 * client.js 渲染烟测：不依赖宿主、不开浏览器。
 *
 * 为什么要这个：设置页 bundle 是手写的（没有构建、没有类型检查），
 * 只有 node --check 只能证明「语法对」，证明不了「渲染不炸」。
 * 这里用一套极小的 hooks 运行时（useState/useCallback/useEffect/createElement）
 * 把真正的 ProfileSection 渲染成树，逐个页签走一遍，抓运行时错误与文案缺失。
 *
 * 用法：node _render.mjs
 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = join(dirname(fileURLToPath(import.meta.url)), '..')
const CLI = join(HERE, 'bin', 'profile.mjs')

let failures = 0
const check = (name, ok, detail) => {
  if (ok) {
    process.stdout.write(`  PASS  ${name}\n`)
  } else {
    failures += 1
    process.stdout.write(`  FAIL  ${name}${detail === undefined ? '' : `\n        ${detail}`}\n`)
  }
}

// ---------------------------------------------------------------- 假 React

let hookStore = []
let hookCursor = 0
let dirty = false
let effects = []
// 每个函数组件一份自己的 hooks 存放区（按组件函数身份区分），
// 否则父组件与子组件会抢同一个 slot —— 那是假失败，不是代码有问题。
const stores = new Map()

function renderComponent(type, props) {
  const savedStore = hookStore
  const savedCursor = hookCursor
  hookStore = stores.get(type) ?? []
  hookCursor = 0
  const output = type(props ?? {})
  stores.set(type, hookStore)
  hookStore = savedStore
  hookCursor = savedCursor
  return output
}

function useState(initial) {
  const index = hookCursor
  hookCursor += 1
  // setter 必须绑住「它自己那份 store」：effect 里的异步回调执行时，
  // 全局 hookStore 早就切到别的组件了，按全局写会写错地方。
  const store = hookStore
  if (!(index in store)) store[index] = typeof initial === 'function' ? initial() : initial
  const setter = (next) => {
    const value = typeof next === 'function' ? next(store[index]) : next
    if (value !== store[index]) {
      store[index] = value
      dirty = true
    }
  }
  return [store[index], setter]
}

function useCallback(fn) {
  return fn
}

function useEffect(fn) {
  effects.push(fn)
}

function createElement(type, props, ...children) {
  const flat = children.flat(Infinity).filter((child) => child !== null && child !== undefined && child !== false && child !== true)
  // React 把子节点放在 props.children 里，函数组件靠解构拿——少了这一步，
  // 任何 <Section>{...}</Section> 形式的组件都会渲染成空壳。
  const withChildren = { ...(props ?? {}), children: flat.length <= 1 ? flat[0] : flat }
  return { type, props: withChildren, children: flat }
}

const ReactStub = { useState, useCallback, useEffect, createElement }

// ---------------------------------------------------------------- 假宿主

// 必须自己造一份数据：CI 的 runner 上没有 ~/.dsh/user-profile，
// 之前直接读真实目录 → 条目页为空 → 三条断言在 Linux 上必然失败（Windows 上因为有本地画像才通过）。
const home = mkdtempSync(join(tmpdir(), 'dsh-render-'))
const env = { ...process.env, DSH_USER_PROFILE_HOME: home, DSH_PROFILE_DIAG: '0' }
const cli = (args) => execFileSync(process.execPath, [CLI, ...args], { encoding: 'utf8', timeout: 30000, env })
cli(['init'])
cli(['declare', '--dim', 'constraints', '--fact', '用户要求上传前必须彻底脱敏', '--confidence', '0.9', '--core'])
cli(['declare', '--dim', 'taste', '--fact', '用户要求界面有留白和层次', '--confidence', '0.8'])
cli(['declare', '--dim', 'habits', '--fact', '用户习惯先给结论再给证据', '--confidence', '0.6'])
cli(['build', '--all-scopes'])

const panelJson = cli(['panel'])
const panel = JSON.parse(panelJson)
check('payload 不再包含存储路径', panel.paths === undefined)
check('payload 不再包含活跃/工具统计', panel.activity === undefined && panel.toolMix === undefined && panel.hours === undefined)
check('payload 统计只剩面向用户的键', !Object.prototype.hasOwnProperty.call(panel.stats ?? {}, 'avgSteps') && !Object.prototype.hasOwnProperty.call(panel.stats ?? {}, 'toolCalls'))
check('payload 带恢复点列表', Array.isArray(panel.snapshots), `snapshots=${Array.isArray(panel.snapshots) ? panel.snapshots.length : 'missing'}`)

let panelData = panel
const posted = []
let actionError = ''
const fetchStub = async (url, options) => {
  if (String(url).startsWith('/user-profile/panel.json')) {
    return { ok: true, status: 200, json: async () => panelData }
  }
  if (url === '/user-profile/action' && options?.method === 'POST') {
    const payload = JSON.parse(options.body)
    posted.push(payload)
    if (actionError !== '') return { ok: true, status: 200, json: async () => ({ ok: false, error: actionError }) }
    if (payload.action === 'declare') {
      cli(['declare', '--fact', payload.fact, '--dim', payload.dim, '--key', payload.key, '--confidence', String(payload.confidence)])
      panelData = JSON.parse(cli(['panel']))
    }
  }
  return { ok: true, status: 200, json: async () => ({ ok: true, output: 'stub' }) }
}

let captured = null
globalThis.window = {
  __ModuleLoader__: {
    load({ id, factory }) {
      captured = { id, factory }
    },
  },
}
globalThis.fetch = fetchStub

// ---------------------------------------------------------------- 加载 bundle

const source = readFileSync(join(HERE, 'client.js'), 'utf8')
// bundle 是浏览器脚本（非 ESM），用 Function 在受控作用域里执行
new Function('window', 'fetch', 'require', source)(globalThis.window, fetchStub, (name) => {
  if (name === 'react') return ReactStub
  throw new Error(`bundle 试图 require 宿主包：${name}`)
})

check('bundle 注册了模块', captured !== null && captured.id === 'dsh-user-profile')
const mod = captured.factory((name) => {
  if (name === 'react') return ReactStub
  throw new Error(`factory 试图 require 宿主包：${name}`)
})
check('导出 apply', typeof mod.apply === 'function')
check('导出 inject 不依赖宿主客户端包', Array.isArray(mod.inject) && mod.inject.every((dep) => !String(dep).startsWith('@deepseek-ai/')))
let applyWithoutSlotsThrew = null
try {
  mod.apply({})
} catch (error) {
  applyWithoutSlotsThrew = error
}
check('没有 slots 的宿主：apply 不抛', applyWithoutSlotsThrew === null, applyWithoutSlotsThrew?.message)

// ---------------------------------------------------------------- 抓注册的组件

let section = null
let registration = null
const ctx = {
  slots: {
    inject(key, callback) {
      callback()
    },
    register(options, component) {
      registration = options
      section = component
    },
  },
}
mod.apply(ctx)
check('注册到 settings.section', registration?.name === 'settings.section')
check('section id = user-profile', registration?.id === 'user-profile')
check('label 返回「用户画像」', registration?.label?.() === '用户画像')

// ---------------------------------------------------------------- 渲染

function textOf(node) {
  if (node === null || node === undefined || node === false) return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).join(' ')
  if (typeof node.type === 'function') return textOf(renderComponent(node.type, node.props))
  return (node.children ?? []).map(textOf).join(' ')
}

function findNode(node, predicate) {
  if (node === null || typeof node !== 'object') return undefined
  if (predicate(node)) return node
  if (typeof node.type === 'function') return findNode(renderComponent(node.type, node.props), predicate)
  for (const child of node.children ?? []) {
    const found = findNode(child, predicate)
    if (found !== undefined) return found
  }
}

async function settle(Component, props) {
  effects = []
  let tree = null
  for (let pass = 0; pass < 8; pass += 1) {
    dirty = false
    tree = renderComponent(Component, props)
    const pending = effects
    effects = []
    for (const effect of pending) effect()
    // 等待异步 load() 落地后重渲染
    await new Promise((resolve) => setTimeout(resolve, 40))
    if (!dirty) break
  }
  return tree
}

const tabs = ['概览', '条目', '待审', '冲突与历史', '维度', '设置', '备份与重置']
const seen = {}

for (const tab of tabs) {
  // 通过点击页签按钮切换：找到标签为 tab 的按钮并调用它的 onClick
  let tree = await settle(section, {})
  const press = (node) => {
    if (node === null || node === undefined || node === false) return false
    if (Array.isArray(node)) return node.some(press)
    if (typeof node !== 'object') return false
    // 页签上有计数时文案是「冲突与历史 1」，所以用前缀匹配
    if (node.type === 'button' && textOf(node).trim().startsWith(tab) && typeof node.props?.onClick === 'function') {
      node.props.onClick()
      return true
    }
    if (typeof node.type === 'function') return false
    return (node.children ?? []).some(press)
  }
  const pressed = press(tree)
  if (pressed) {
    // 页签状态变更后再渲染一次
    for (let pass = 0; pass < 3; pass += 1) {
      dirty = false
      tree = renderComponent(section, {})
      for (const effect of effects) effect()
      effects = []
      await new Promise((resolve) => setTimeout(resolve, 30))
    }
    tree = renderComponent(section, {})
  }
  let text = ''
  try {
    text = textOf(tree)
  } catch (error) {
    check(`页签「${tab}」渲染`, false, String(error?.stack ?? error).split('\n').slice(0, 3).join(' | '))
    continue
  }
  seen[tab] = text

  check(`页签「${tab}」渲染出内容`, text.length > 20, text.slice(0, 120))
}

// 每个页签至少要有它自己的关键文案，防止「切了页签但内容没变」
// 待审页的文案随数据而变：有候选才出现「全部接受 / 候选未计入画像」，没候选是空态 —— 两种都算对
const pendingNeedles = (panel.pending ?? []).length > 0
  ? ['候选未计入画像', '全部接受']
  : ['没有待审候选']
const expectations = {
  概览: ['画像条目', '你确认过的', '优先级分布', '当前策略'],
  条目: ['全部维度', '按权重', '条'],
  待审: pendingNeedles,
  冲突与历史: ['冲突判定', '历史留档'],
  维度: ['画像大类', '新增维度'],
  设置: ['每次任务前自动参考画像', '保存并重建', '自动合并重复条目', 'WebDAV 地址', '只带入和本轮相关的条目'],
  备份与重置: ['恢复点', '导出备份', '批量导入', '体检条目', '扫描敏感信息', '上传到 WebDAV', '导出时加密'],
}
for (const [tab, needles] of Object.entries(expectations)) {
  const text = seen[tab] ?? ''
  const missing = needles.filter((needle) => !text.includes(needle))
  check(`页签「${tab}」关键文案齐全`, missing.length === 0, missing.length === 0 ? undefined : `缺少：${missing.join('、')}`)
}

// 外壳：状态胶囊 + 版本行 + 主行动按钮，任何页签都在
const shellText = seen['概览'] ?? ''
check('外壳显示状态与版本行', shellText.includes('条已确认') && shellText.includes('按优先级排列'), shellText.slice(0, 120))
check('外壳有「立即更新」主按钮', shellText.includes('立即更新'))
// 权重可改：条目页每行都有 +/- 步进，编辑态有权重输入框
const itemText = seen['条目'] ?? ''
check('条目页有权重加减按钮', itemText.includes('＋') && itemText.includes('－'), itemText.slice(0, 80))
check('条目页显示权重等级（高/中/低）', /高|中|低/.test(itemText))
// 溯源：条目副行要说清「这条是谁说的、什么时候」的形态（数据里有 provenance 才显示）
check('条目页副行保留更新时间', itemText.includes('更新于'), itemText.slice(0, 80))
check('概览有画像健康度', /画像健康度/.test(seen['概览'] ?? ''), '健康度卡应出现在概览')
check('备份页有宿主能力区', /宿主能力/.test(seen['备份与重置'] ?? ''), '宿主能力应出现在备份与重置')
check('备份页有「从别的 AI 搬回来」入口', /从别的 AI 搬回来/.test(seen['备份与重置'] ?? '') && /先看看怎么归类/.test(seen['备份与重置'] ?? ''), '导入入口应出现在备份与重置')
check('备份页有体检 / 脱敏 / 备份三组入口', /体检条目/.test(seen['备份与重置'] ?? '') && /脱敏/.test(seen['备份与重置'] ?? '') && /WebDAV/.test(seen['备份与重置'] ?? ''))

check('设置页移除旧版相关性门槛', !seen['设置'].includes('相关性门槛'))
const chooseTab = async (label) => {
  const tree = await settle(section, {})
  const button = findNode(tree, (node) => node.type === 'button' && textOf(node).trim().startsWith(label))
  button.props.onClick()
  return settle(section, {})
}
panelData = { ...panel, items: [] }
const emptyOverview = await chooseTab('概览')
check('空概览指向条目页表单', textOf(emptyOverview).includes('「一句话记下来」表单') && findNode(emptyOverview, (node) => node.type === 'form') === undefined)
const emptyItems = await chooseTab('条目')
const form = findNode(emptyItems, (node) => node.type === 'form')
const control = (name) => findNode(form, (node) => node.props?.['aria-label'] === name)
const weight = findNode(form, (node) => node.type === 'input' && node.props.type === 'number')
check('空条目页渲染新增表单和高级字段', control('一句话记下来') !== undefined && control('维度')?.children.length === panel.dimensions.length
  && textOf(form).includes('高级') && weight?.props.value === '0.80' && weight?.props.min === '0.40' && weight?.props.max === '1.00'
  && textOf(emptyItems).includes('上方「一句话记下来」表单'))
if (form !== undefined) {
  const fact = '用户做饭时喜欢先准备好食材'
  for (const [input, value] of [[control('一句话记下来'), fact], [control('维度'), 'habits'], [control('key（可留空）'), 'habits.prep'], [weight, '0.74']]) {
    input.props.onChange({ target: { value } })
  }
  const searching = await settle(section, {})
  findNode(searching, (node) => node.props?.placeholder?.startsWith('搜索内容')).props.onChange({ target: { value: '找不到这一条' } })
  const submit = async () => {
    const tree = await settle(section, {})
    await findNode(tree, (node) => node.type === 'form').props.onSubmit({ preventDefault() {} })
    return settle(section, {})
  }
  actionError = 'dsh-profile: 未知维度\n可用维度见设置'
  const failed = await submit()
  check('保存失败显示原始消息，保留输入', textOf(findNode(failed, (node) => node.props?.role === 'alert')) === actionError
    && findNode(failed, (node) => node.props?.placeholder === '一句话记下来').props.value === fact)
  actionError = ''
  const refreshed = await submit()
  const expected = { action: 'declare', fact, dim: 'habits', key: 'habits.prep', confidence: 0.74 }
  check('提交新增表单发送 declare payload', JSON.stringify(posted.at(-1)) === JSON.stringify(expected))
  check('保存后刷新并显示新条目，清空筛选与内容输入', textOf(refreshed).includes(fact)
    && findNode(refreshed, (node) => node.props?.placeholder === '一句话记下来').props.value === ''
    && findNode(refreshed, (node) => node.props?.placeholder?.startsWith('搜索内容')).props.value === '')

  // v40：「已过期」组 —— 这些条目不在 items 里，只在 expiredItems 里，必须单独渲染出来
  panelData = {
    ...panel,
    expiredItems: [{
      id: 'dcl_exp_1',
      dim: 'habits',
      dimLabel: '习惯与节奏',
      key: 'habits.old',
      text: '早上先看一眼 CI',
      expiresAt: '2026-01-01T00:00:00.000Z',
      expiredDays: 3,
    }],
  }
  const expiredView = await chooseTab('条目')
  const expiredText = textOf(expiredView)
  check('条目页列出已过期条目', expiredText.includes('已过期 1 条') && expiredText.includes('3 天前到期'), expiredText.slice(-160))
  const extend = findNode(expiredView, (node) => node.type === 'button' && textOf(node).trim() === '延长 30 天')
  check('过期条目带「延长 30 天」按钮', extend !== undefined)
  if (extend !== undefined) {
    extend.props.onClick()
    await settle(section, {})
    const last = posted.at(-1)
    check('点「延长 30 天」发出 snooze 请求', last?.action === 'snooze' && last?.days === 30, JSON.stringify(last))
  }
  // 「清掉这些」两段确认：第一下只换文案、不发请求；第二下才按可见 id 删除。
  panelData = {
    ...panel,
    stats: { ...panel.stats, expired: 3 },
    expiredItems: [
      { id: 'dcl_exp_1', dim: 'habits', dimLabel: '习惯与节奏', key: 'habits.old', text: '早上先看一眼 CI', expiresAt: '2026-01-01T00:00:00.000Z', expiredDays: 3 },
      { id: 'dcl_exp_2', dim: 'habits', dimLabel: '习惯与节奏', key: 'habits.old2', text: '先跑一遍 lint', expiresAt: '2026-01-02T00:00:00.000Z', expiredDays: 2 },
    ],
  }
  let confirmView = await chooseTab('条目')
  const beforeCount = posted.length
  const armButton = () => findNode(confirmView, (node) => node.type === 'button' && ['清掉这些', '确认删除 2 条'].includes(textOf(node).trim()))
  check('「清掉这些」默认不是确认态', textOf(armButton()).trim() === '清掉这些', textOf(armButton()).trim())
  armButton().props.onClick()
  confirmView = await settle(section, {})
  check('第一下只换成确认文案，不发请求', textOf(armButton()).trim() === '确认删除 2 条' && posted.length === beforeCount,
    `${textOf(armButton()).trim()} / ${posted.length - beforeCount}`)
  armButton().props.onClick()
  await settle(section, {})
  const bulk = posted.at(-1)
  check('第二下按可见 id 发 forget，而不是 --expired',
    bulk?.action === 'forget' && JSON.stringify(bulk?.ids) === JSON.stringify(['dcl_exp_1', 'dcl_exp_2']), JSON.stringify(bulk))

  const dataTab = await chooseTab('备份与重置')
  check('数据页「清理到期记录」写明范围与条数', textOf(dataTab).includes('含未显示') && textOf(dataTab).includes('3 条'), textOf(dataTab).slice(-140))
  const wholeButton = () => findNode(currentTree, (node) => node.type === 'button'
    && ['清理到期记录', '确认清理全部 3 条'].includes(textOf(node).trim()))
  let currentTree = dataTab
  check('整库清理默认不是确认态', textOf(wholeButton()).trim() === '清理到期记录', textOf(wholeButton()).trim())
  const beforeWhole = posted.length
  wholeButton().props.onClick()
  currentTree = await settle(section, {})
  check('第一下换成「确认清理全部 3 条」，不发请求', textOf(wholeButton()).trim() === '确认清理全部 3 条' && posted.length === beforeWhole,
    `${textOf(wholeButton()).trim()} / ${posted.length - beforeWhole}`)
  wholeButton().props.onClick()
  await settle(section, {})
  check('第二下才发 forgetExpired', posted.at(-1)?.action === 'forgetExpired', JSON.stringify(posted.at(-1)))
  panelData = panel
}

try { rmSync(home, { recursive: true, force: true }) } catch {}
process.stdout.write(failures === 0 ? '\n渲染烟测全部通过\n' : `\n渲染烟测失败 ${failures} 项\n`)
process.exit(failures === 0 ? 0 : 1)







