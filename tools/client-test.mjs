// 用构建产物 lib/client.js 验证客户端半区的 DSH 0.4 契约：
//  - 模块工厂经 window.__ModuleLoader__.load 注册，id 正确；
//  - inject 导出为 ['slots', 'remote']；
//  - apply 在 settings.section 槽位注册 { name, id, order, label }（0.4 的 list slot 契约，label 可为 thunk）；
//  - 页面加载时先 ctx.remote.$mount(TYPERT_REMOTE)，再用 ctx.inject(['remote:memoryShare']) 取命名空间服务，
//    经 scope.remote[NAMESPACE] 属性访问（0.4 关联服务键是冒号，点号只是 P19 过渡兼容）；
//  - 服务读回后渲染条目、编辑走 update、删除走 forget，并验证清理函数移除槽位与样式。
// 不依赖 React 运行时：用最小 hooks 桩驱动 MemoryPage（useState/useCallback/useEffect）。
// 用法：node tools/client-test.mjs
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const code = readFileSync(resolve(root, 'lib/client.js'), 'utf8')

const checks = []
const check = (name, condition) => checks.push({ name, ok: Boolean(condition) })

/* ---------------- 0.4 客户端运行时桩 ---------------- */

const document = {
  styles: [],
  createElement(tag) {
    const node = {
      tag,
      dataset: {},
      textContent: '',
      removed: false,
      remove() {
        node.removed = true
        const index = document.styles.indexOf(node)
        if (index >= 0) document.styles.splice(index, 1)
      },
    }
    return node
  },
  head: {
    appendChild(node) { document.styles.push(node) },
  },
}

let loaded = null
const window = { __ModuleLoader__: { load(definition) { loaded = definition } } }
new Function('window', 'document', code)(window, document)

check('bundle 经 window.__ModuleLoader__.load 注册且 id 正确', loaded !== null && loaded.id === 'dsh-plugin-memory-share')
check('bundle 不再含旧点号关联键 remote.${...}', !code.includes('remote.${'))

const hooks = { slots: [], effects: [], index: 0, scheduled: false, tree: null }
const sameDeps = (a, b) => Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((value, index) => Object.is(value, b[index]))

const fakeReact = {
  createElement(type, props, ...children) {
    return { type, props: props ?? {}, children }
  },
  useState(initial) {
    const i = hooks.index++
    if (!(i in hooks.slots)) hooks.slots[i] = typeof initial === 'function' ? initial() : initial
    const set = (value) => {
      const next = typeof value === 'function' ? value(hooks.slots[i]) : value
      if (Object.is(next, hooks.slots[i])) return
      hooks.slots[i] = next
      scheduleRender()
    }
    return [hooks.slots[i], set]
  },
  useCallback(fn, deps) {
    const i = hooks.index++
    const prev = hooks.slots[i]
    if (prev !== undefined && sameDeps(prev.deps, deps)) return prev.fn
    hooks.slots[i] = { fn, deps }
    return fn
  },
  useEffect(fn, deps) {
    const i = hooks.index++
    const prev = hooks.slots[i]
    if (prev === undefined || !sameDeps(prev.deps, deps)) {
      hooks.slots[i] = { deps }
      hooks.effects.push(fn)
    }
  },
}

const tick = () => new Promise((resolveTick) => setImmediate(resolveTick))
async function settle(rounds = 24) {
  for (let i = 0; i < rounds; i += 1) await tick()
}
function scheduleRender() {
  if (hooks.scheduled) return
  hooks.scheduled = true
  queueMicrotask(() => {
    hooks.scheduled = false
    renderPage()
  })
}

/* ---------------- 远端服务 / 槽位桩 ---------------- */

const store = [{
  id: 'm1',
  text: '记忆正文',
  scope: 'user',
  key: '',
  tags: [],
  createdAt: 1,
  updatedAt: 1700000000000,
}]
const calls = { list: 0, update: [], forget: [] }
const service = {
  async list() {
    calls.list += 1
    const counts = { user: 0, workspace: 0, session: 0 }
    for (const entry of store) counts[entry.scope] += 1
    return { ok: true, value: { entries: store.map((entry) => ({ ...entry })), total: store.length, counts, dataDir: 'C:/tmp' } }
  },
  async update(id, text) {
    calls.update.push([id, text])
    const entry = store.find((item) => item.id === id)
    if (entry) entry.text = text
    return { ok: true, value: { ok: true } }
  },
  async forget(id) {
    calls.forget.push(id)
    const index = store.findIndex((item) => item.id === id)
    if (index >= 0) store.splice(index, 1)
    return { ok: true, value: { removed: index >= 0 ? 1 : 0 } }
  },
}

const mountCalls = []
const injectCalls = []
const slotRegistrations = []
const slotInjectNames = []
let slotRender = null
let slotDisposed = false

const remote = {
  $mount: async (contribution) => { mountCalls.push(contribution) },
  memoryShare: service,
}

const ctx = {
  remote,
  inject(names, callback) {
    injectCalls.push([...names])
    return callback({ remote })
  },
  slots: {
    inject(name, factory) {
      slotInjectNames.push(name)
      return factory()
    },
    register(spec, render) {
      slotRegistrations.push({ spec, render })
      slotRender = render
      return () => {
        slotDisposed = true
        slotRender = null
      }
    },
  },
}

/* ---------------- 渲染与查找辅助 ---------------- */

function textOf(node) {
  if (node === null || node === undefined || node === false || node === true) return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).join('')
  return (node.children ?? []).map(textOf).join('')
}

function walk(node, visit) {
  if (node === null || node === undefined || typeof node !== 'object') return
  if (Array.isArray(node)) {
    for (const item of node) walk(item, visit)
    return
  }
  visit(node)
  if (Array.isArray(node.children)) for (const child of node.children) walk(child, visit)
}

function findElement(tree, predicate) {
  let found
  walk(tree, (node) => {
    if (found === undefined && node.type !== undefined && predicate(node)) found = node
  })
  return found
}

function findButton(tree, label) {
  return findElement(tree, (node) => node.type === 'button' && textOf(node).includes(label))
}

function renderPage() {
  hooks.index = 0
  hooks.effects = []
  const element = slotRender({ close() {} })
  hooks.tree = element.type(element.props)
  const effects = hooks.effects
  hooks.effects = []
  for (const effect of effects) effect()
}

/* ---------------- 装载与检查 ---------------- */

const requireShim = (name) => {
  if (name === 'react') return fakeReact
  throw new Error(`客户端 bundle 不应 require(${name})`)
}
const client = loaded.factory(requireShim)

check('client 导出 inject = [slots, remote]', Array.isArray(client.inject)
  && client.inject.length === 2 && client.inject[0] === 'slots' && client.inject[1] === 'remote')

const dispose = client.apply(ctx)

const registration = slotRegistrations[0]
check('apply 通过 slots.inject 注册到 settings.section', slotInjectNames.length === 1 && slotInjectNames[0] === 'settings.section')
check('settings.section 条目 id/order/label 符合 0.4 契约', registration !== undefined
  && registration.spec.name === 'settings.section'
  && registration.spec.id === 'dsh-plugin-memory-share/memory'
  && registration.spec.order === 900
  && typeof registration.spec.label === 'function'
  && registration.spec.label() === '记忆')
check('apply 注入页面样式', document.styles.length === 1 && document.styles[0].dataset.dyn === 'dsh-plugin-memory-share')

renderPage()
await settle()

const loadedText = textOf(hooks.tree)
check('$mount 只调用一次并带完整 TYPERT_REMOTE', mountCalls.length === 1
  && mountCalls[0]?.package === 'dsh-plugin-memory-share'
  && Array.isArray(mountCalls[0]?.descriptors)
  && mountCalls[0].descriptors.length === 3
  && mountCalls[0].descriptors.map((item) => item.method).join(',') === 'list,update,forget')
check('ctx.inject 使用 0.4 冒号关联键 remote:memoryShare', injectCalls.length === 1
  && injectCalls[0].length === 1
  && injectCalls[0][0] === 'remote:memoryShare')
check('页面经 scope.remote.memoryShare 加载并渲染条目', calls.list === 1
  && loadedText.includes('记忆正文')
  && loadedText.includes('共 1 条')
  && loadedText.includes('全局 1')
  && loadedText.includes('工作区 0')
  && loadedText.includes('会话 0'))

// 编辑：点「编辑」→ textarea 预填 → 改值 → 点「保存」→ service.update → 重新加载。
findButton(hooks.tree, '编辑')?.props.onClick()
await settle(2)
const textarea = findElement(hooks.tree, (node) => node.type === 'textarea')
check('点编辑出现 textarea 且预填当前正文', textarea !== undefined && textarea.props.value === '记忆正文')
textarea?.props.onChange({ target: { value: '改后的正文' } })
await settle(2)
findButton(hooks.tree, '保存')?.props.onClick()
await settle()
const updatedText = textOf(hooks.tree)
check('编辑保存调用 service.update 并重新加载', calls.update.length === 1
  && calls.update[0][0] === 'm1'
  && calls.update[0][1] === '改后的正文'
  && store[0].text === '改后的正文'
  && updatedText.includes('已保存')
  && updatedText.includes('改后的正文')
  && calls.list === 2)

// 删除：点「删除」→ 出现确认按钮 → 点确认 → service.forget → 重新加载为空。
findButton(hooks.tree, '删除')?.props.onClick()
await settle(2)
const confirmButton = findButton(hooks.tree, '确认删除这条记忆？')
check('点删除先进入确认态', confirmButton !== undefined)
confirmButton?.props.onClick()
await settle()
const deletedText = textOf(hooks.tree)
check('确认删除调用 service.forget 并刷新为空', calls.forget.length === 1
  && calls.forget[0] === 'm1'
  && store.length === 0
  && deletedText.includes('已删除 1 条')
  && deletedText.includes('还没有任何记忆')
  && calls.list === 3)

dispose()
check('清理函数移除槽位与样式', slotDisposed === true && document.styles.length === 0)

/* ---------------- 结果 ---------------- */

let failed = 0
for (const item of checks) {
  console.log(`  ${item.ok ? '✓' : '✗'} ${item.name}`)
  if (!item.ok) failed += 1
}
console.log(`\n${checks.length - failed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)
