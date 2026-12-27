// 用真实的 cordis 运行时挂载一次插件，验证生命周期（inject / effect / 注销）与 0.4 的关联服务键。
// cordis 优先取当前 DSH 安装自带的 @deepseek-ai/cordis（DSH_INSTALL_DIR 同级的 cordis 包）；
// 也可用 DSH_CORDIS 显式指定。旧版 asar-src 解包副本（4.0.4）没有 0.4 的关联服务冒号归一化，
// 不能代表 0.4 行为，因此不再作为回退候选。
// asar 内的 cordis 不能被系统 node 直接 import：脚本会自动用 DSH_NODE_EXECUTABLE 以
// ELECTRON_RUN_AS_NODE=1 重新执行自己。找不到 cordis 时 SKIP，保持可移植。
// 用法：node tools/cordis-mount-test.mjs
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import * as plugin from '../lib/index.js'

const DEFAULT_INSTALLED = 'D:/DeepseekHarness/resources/app.asar/dsh/node_modules/@deepseek-ai/cordis/lib/index.js'
const installedCandidate = process.env.DSH_INSTALL_DIR === undefined
  ? DEFAULT_INSTALLED
  : resolve(process.env.DSH_INSTALL_DIR, '..', 'cordis', 'lib', 'index.js')
const CANDIDATES = [
  process.env.DSH_CORDIS,
  installedCandidate,
].filter(Boolean)

// asar 是 Electron 的虚拟文件系统：系统 node 连 existsSync 都看不到包里的文件，
// 所以必须在探测存在性之前就用 Electron 的 node 模式重入一次。
// 不能只看 ELECTRON_RUN_AS_NODE：宿主环境可能把它预置为 1，而当前进程其实是系统 node；
// 以 process.versions.electron 判断当前是否真的跑在 Electron 里。
const requested = CANDIDATES[0]
if (/\.asar[\\/]/i.test(requested) && process.versions.electron === undefined && process.env.MEMORY_SHARE_CORDIS_REENTER !== '1') {
  const exe = process.env.DSH_NODE_EXECUTABLE ?? 'D:/DeepseekHarness/DeepSeek Harness.exe'
  const child = spawnSync(exe, [process.argv[1]], {
    stdio: 'inherit',
    env: {
      ...process.env,
      ELECTRON_RUN_AS_NODE: '1',
      MEMORY_SHARE_CORDIS_REENTER: '1',
      DSH_CORDIS: requested,
    },
  })
  if (child.error !== undefined) {
    console.error(`SKIP: 无法以 Electron node 模式重入（${child.error.message}）；可用 DSH_CORDIS 指向解包后的 0.4 cordis`)
    process.exit(0)
  }
  process.exit(child.status ?? 1)
}

const cordisPath = CANDIDATES.find((candidate) => existsSync(candidate))
if (cordisPath === undefined) {
  console.log('SKIP: 找不到 cordis（设置 DSH_CORDIS 指向 0.4 安装自带的 @deepseek-ai/cordis/lib/index.js）')
  process.exit(0)
}

const cordisPkg = join(dirname(cordisPath), '..', 'package.json')
const cordisVersion = existsSync(cordisPkg) ? JSON.parse(readFileSync(cordisPkg, 'utf8')).version : 'unknown'
console.log(`cordis: @deepseek-ai/cordis@${cordisVersion} — ${cordisPath}`)

const { Context, Service } = await import(pathToFileURL(cordisPath).href)

const dir = mkdtempSync(join(tmpdir(), 'memory-share-cordis-'))
const sections = new Map()
const tools = new Map()

const ctx = new Context()
ctx.provide('systemPrompt', {
  section(spec) {
    sections.set(spec.name, spec)
    return () => sections.delete(spec.name)
  },
})
ctx.provide('tools', {
  register(def) {
    if (tools.has(def.name)) throw new Error(`工具重复注册：${def.name}`)
    tools.set(def.name, def)
    return () => tools.delete(def.name)
  },
})

ctx.plugin(plugin, { dataDir: dir })
await new Promise((resolve) => setTimeout(resolve, 150))

const checks = []
const check = (name, condition) => checks.push({ name, ok: Boolean(condition) })

check('插件已装载并注册提示词段', sections.has('memory-share'))
check('注册了四个工具', tools.size === 4)
check('工具名齐全', ['memory_save', 'memory_update', 'memory_recall', 'memory_forget'].every((name) => tools.has(name)))
check('提示词段 order 为 100', sections.get('memory-share')?.order === 100)
check('通过 cordis 提供了 memoryShare 服务', typeof ctx.memoryShare?.list === 'function')

const block = sections.get('memory-share')?.text({
  agent: { id: 'sess-1', session: { header: { id: 'sess-1', cwd: 'C:\\work\\alpha' } } },
})
check('真实 cordis 下渲染出记忆块', typeof block === 'string' && block.startsWith('<memory-share>'))

const saved = await tools.get('memory_save').execute(
  { text: 'cordis 真实环境写入测试' },
  { agent: { id: 'sess-1', session: { header: { id: 'sess-1', cwd: 'C:\\work\\alpha' } } } },
)
check('保存返回 id', typeof saved.id === 'string' && saved.id.length > 0)

const again = sections.get('memory-share').text({
  agent: { id: 'sess-1', session: { header: { id: 'sess-1', cwd: 'C:\\work\\alpha' } } },
})
check('保存后立刻出现在提示词里', again.includes('cordis 真实环境写入测试'))

const listed = await ctx.memoryShare.list()
check('服务读回刚写入的条目', listed.total === 1 && listed.entries[0].id === saved.id)
check('服务改了正文后渲染跟随', (await ctx.memoryShare.update(saved.id, 'cordis 改过')) && sections.get('memory-share')
  .text({ agent: { id: 'sess-1', session: { header: { id: 'sess-1', cwd: 'C:\\work\\alpha' } } } })
  .includes('cordis 改过'))

// 注销插件：effect 必须把段和工具都撤掉
await ctx.registry.delete(plugin)
await new Promise((resolve) => setTimeout(resolve, 50))
check('注销后提示词段被移除', !sections.has('memory-share'))
check('注销后工具被移除', tools.size === 0)

// 0.4 关联服务：dsh-api-gateway 把远程命名空间注册成 `remote:<namespace>` 服务
// （ClientRemoteService 注册 `remote`，RemoteNamespaceService 注册 `remote:${name}`）。
// 插件的客户端半区通过 ctx.inject(['remote:memoryShare'], scope => scope.remote.memoryShare) 取服务。
// 这里用当前安装的 cordis 复现同一结构，确认冒号键在真实运行时可用、裸读报错用的是冒号键名。
if (typeof Service === 'function') {
  // 与 dsh-api-gateway 客户端同构：ClientRemoteService 注册 `remote`，
  // RemoteNamespaceService 为每个命名空间注册 `remote:<name>` 服务。
  // 服务必须在插件作用域里注册（而不是直接 new 在根 Context 上），
  // 这样未注入时的访问才会走 cordis 的 useSite 校验并报 "without inject"。
  class RemoteService extends Service {
    constructor(context) { super(context, 'remote') }
  }
  class MemoryShareNamespace extends Service {
    constructor(context) { super(context, 'remote:memoryShare') }
    async list() { return { entries: [], total: 42, counts: { user: 0, workspace: 0, session: 0 } } }
  }
  const assocCtx = new Context()
  await assocCtx.plugin((provider) => {
    provider.plugin(RemoteService)
    provider.plugin(MemoryShareNamespace)
  })

  let colonSeen = null
  let legacySeen = null
  let gateError = null
  assocCtx.plugin({
    name: 'memory-share-assoc-colon',
    inject: ['remote', 'remote:memoryShare'],
    apply(child) { colonSeen = child.remote.memoryShare },
  })
  assocCtx.plugin({
    name: 'memory-share-assoc-legacy-dot',
    inject: ['remote', 'remote.memoryShare'],
    apply(child) { legacySeen = child.remote.memoryShare },
  })
  assocCtx.plugin({
    name: 'memory-share-assoc-no-inject',
    inject: ['remote'],
    apply(child) {
      try { void child.remote.memoryShare } catch (error) { gateError = error }
    },
  })
  await new Promise((resolve) => setTimeout(resolve, 80))

  check('当前 cordis 下 remote:memoryShare 关联服务可由 scope.remote.memoryShare 读取', typeof colonSeen?.list === 'function' && (await colonSeen.list()).total === 42)
  check('当前 cordis 仍把旧 remote.memoryShare 归一化为同一服务（P19 过渡兼容）', typeof legacySeen?.list === 'function' && (await legacySeen.list()).total === 42)
  check('未注入时裸读的报错使用 0.4 冒号键名', String(gateError?.message ?? '').includes('remote:memoryShare') && String(gateError?.message ?? '').includes('without inject'))
} else {
  console.log('  - 跳过关联服务检查：当前 cordis 未导出 Service')
}

// 0.7.1：apply 同步预加载 —— 挂载后不等异步读盘，首轮渲染就应带出磁盘上的旧记忆。
const seededDir = mkdtempSync(join(tmpdir(), 'memory-share-sync-'))
writeFileSync(join(seededDir, 'memories.json'), JSON.stringify({
  version: 1,
  updatedAt: new Date().toISOString(),
  entries: [{
    id: 'msync001',
    text: '同步预加载的旧记忆',
    scope: 'user',
    key: '',
    tags: [],
    tier: 'hot',
    createdAt: Date.now(),
    updatedAt: Date.now(),
  }],
}, null, 2))
const seededSections = new Map()
const syncCtx = new Context()
syncCtx.provide('systemPrompt', {
  section(spec) {
    seededSections.set(spec.name, spec)
    return () => seededSections.delete(spec.name)
  },
})
syncCtx.provide('tools', {
  register() {
    return () => {}
  },
})
syncCtx.plugin(plugin, { dataDir: seededDir })
await Promise.resolve()
const firstBlock = seededSections.get('memory-share')?.text({
  agent: { id: 'sess-2', session: { header: { id: 'sess-2', cwd: 'C:\\work\\alpha' } } },
})
check('挂载后首轮渲染就带出旧记忆（loadSync）', typeof firstBlock === 'string' && firstBlock.includes('同步预加载的旧记忆'))
await syncCtx.registry.delete(plugin)
await new Promise((resolve) => setTimeout(resolve, 20))
rmSync(seededDir, { recursive: true, force: true })

rmSync(dir, { recursive: true, force: true })

let failed = 0
for (const item of checks) {
  console.log(`  ${item.ok ? '✓' : '✗'} ${item.name}`)
  if (!item.ok) failed += 1
}
console.log(`\n${checks.length - failed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)
