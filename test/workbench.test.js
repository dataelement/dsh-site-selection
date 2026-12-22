import test from 'node:test'
import assert from 'node:assert/strict'
import vm from 'node:vm'
import { readFile, mkdtemp, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'

// Desktop resolves the identity from the repository; the client never compares it itself.
const WORKBENCH_ID = 'dataelement/dsh-site-selection'

async function client(storage = new Map(), { sessionService = false, realSnapshot = false, publicCurrentSession = true } = {}) {
  const posts = []
  let plugin, registration, loaderId, current = 's1', draft = '已有草稿', pending, occurrences = []
  const effects = [], callbacks = [], frameWindow = {}
  const workbenchId = WORKBENCH_ID
  const state = { active: workbenchId, added: [workbenchId], sessionBindings: { s1: workbenchId, s2: workbenchId, other: 'another' } }
  const snapshot = () => realSnapshot
    ? { byId: Object.fromEntries(Object.keys(state.sessionBindings).map(id => [id, { retainedBy: { mainView: id === current ? 1 : 0 } }])) }
    : { current }
  const desktopWorkbenches = {
    state,
    subscribe: cb => { callbacks.push(cb); return () => {} },
    register: descriptor => { registration = descriptor; return () => {} },
  }
  if (realSnapshot && publicCurrentSession) desktopWorkbenches.currentSession = () =>
    Object.keys(snapshot().byId).find(id => snapshot().byId[id].retainedBy.mainView > 0)
  const ensured = []
  if (sessionService) desktopWorkbenches.ensureSession = async ({ folder }) => {
    ensured.push(folder)
    current = `new-${ensured.length}`
    state.sessionBindings[current] = workbenchId
    callbacks.forEach(cb => cb())
    return current
  }
  desktopWorkbenches.isActive = () => state.active === workbenchId && state.added.includes(workbenchId)
  desktopWorkbenches.ownsSession = sessionId => desktopWorkbenches.isActive() && state.sessionBindings[sessionId] === workbenchId
  const ctx = {
    effect: fn => effects.push(fn()),
    sessions: { list: { getSnapshot: snapshot, subscribe: cb => { callbacks.push(cb); return () => {} } }, scope: () => ({ get: () => ({ input: { for: () => ({ state: { getSnapshot: () => ({ draft, occurrences }) }, setDraft: value => { draft = value } }) } }) }) },
    desktopWorkbenches,
  }
  const origin = 'http://127.0.0.1:5197'
  vm.runInNewContext(await readFile(new URL('../lib/client.js', import.meta.url), 'utf8'), {
    window: { location: { origin }, __ModuleLoader__: { load: spec => { loaderId = spec.id; plugin = spec.factory(() => ({ createElement() {} })) } } },
    document: { createElement: () => ({ dataset: {}, remove() {} }), head: { appendChild() {} } },
    localStorage: { getItem: key => storage.get(key) || null, setItem: (key, value) => storage.set(key, value), removeItem: key => storage.delete(key) },
    setInterval: () => 1, clearInterval() {},
    fetch: async (path, options) => {
      if (options) { posts.push({ path, body: JSON.parse(options.body) }); if (pending) await pending; return { ok: true, json: async () => ({}) } }
      if (path.includes('/bootstrap')) return { ok: true, json: async () => ({ folder: '/business/A', state: { project: { name: 'A' } } }) }
      return { ok: true, json: async () => ({ bindings: { s1: 'project-a', s2: 'project-b' } }) }
    },
  })
  plugin.apply(ctx)
  await new Promise(resolve => setImmediate(resolve))
  return { plugin, state, storage, posts, ensured, workbenchId, loaderId, desktopWorkbenches, registration: () => registration,
    frame: { contentWindow: frameWindow }, event: { origin, source: frameWindow, data: { project: 'project-a' } }, draft: () => draft, chips: (value = true) => { occurrences = value ? [{}] : [] },
    switch: id => { current = id; callbacks.forEach(cb => cb()) }, defer: promise => { pending = promise } }
}

test('registers by repository without a legacy id or a stale version', async () => {
  const c = await client()
  assert.equal(c.loaderId, 'dsh-site-selection')
  assert.equal(c.registration().repository, 'https://github.com/dataelement/dsh-site-selection')
  assert.equal('id' in c.registration(), false)
  assert.equal('version' in c.registration(), false)
  assert.equal(c.plugin.WORKBENCH_ID, undefined)
})

test('opts into the compact header with exactly one toolbar marker', async () => {
  const c = await client()
  assert.equal(c.registration().headerLayout, 'compact')
  assert.equal(c.registration().layout.businessSide, 'left')
  const source = await readFile(new URL('../lib/client.js', import.meta.url), 'utf8')
  assert.equal(source.match(/'data-dsh-workbench-toolbar'/g).length, 1)
  assert.match(source, /className: 'ss-menu', 'data-dsh-no-drag': ''/)
  assert.doesNotMatch(source, /data-dsh-compact-(toolbar|valid)|-webkit-app-region/)
})

test('treats a host without ownership checks as not owning any session', async () => {
  const c = await client()
  delete c.desktopWorkbenches.isActive
  delete c.desktopWorkbenches.ownsSession
  assert.equal(c.plugin.acceptedMessage(c.event, c.frame, 's1', 'project-a'), false)
})

test('new projects ask the user for a folder before anything is created', async () => {
  const source = await readFile(new URL('../lib/client.js', import.meta.url), 'utf8')
  const create = source.slice(source.indexOf('    const submitCreate ='), source.indexOf('    const openFolder ='))
  assert.ok(create.indexOf('await pickFolder()') < create.indexOf("postJson('/api/site-selection/projects'"))
  assert.match(create, /if \(!folder\) return toast/)
  assert.match(create, /\{ name, folder,/)
  assert.match(source, /bridge\?\.uiWorkspace/)
  assert.match(source, /'uiWorkspace'\]/)
})

test('iframe bridge accepts only its own frame, origin, active owner and project', async () => {
  const c = await client(), check = e => c.plugin.acceptedMessage(e, c.frame, 's1', 'project-a')
  assert.equal(check(c.event), true)
  assert.equal(check({ ...c.event, source: {} }), false)
  assert.equal(check({ ...c.event, origin: 'https://evil.test' }), false)
  assert.equal(check({ ...c.event, data: { project: 'project-b' } }), false)
  c.state.active = 'another'
  assert.equal(check(c.event), false)
  c.state.active = WORKBENCH_ID
  c.switch('other')
  assert.equal(check(c.event), false)
})

test('draft is appended only to the active workbench-owned session', async () => {
  const c = await client()
  c.plugin.fillDraft('s1', '选址内容')
  assert.equal(c.draft(), '已有草稿\n\n选址内容')
  c.switch('s2')
  assert.throws(() => c.plugin.fillDraft('s1', 'stale'), /切换/)
  assert.equal(c.draft(), '已有草稿\n\n选址内容')
})

test('native reference chips are preserved by refusing replacement', async () => {
  const c = await client()
  c.chips()
  assert.throws(() => c.plugin.fillDraft('s1', '选址内容'), /引用/)
  assert.equal(c.draft(), '已有草稿')
})

test('project selection cannot change the session after an async navigation race', async () => {
  const c = await client()
  let release
  c.defer(new Promise(resolve => { release = resolve }))
  const opened = c.plugin.openProject('project-c')
  c.switch('s2')
  release(); await opened
  const e = { ...c.event, data: { project: 'project-b' } }
  assert.equal(c.plugin.acceptedMessage(e, c.frame, 's2', 'project-b'), true)
  c.switch('s1')
  assert.equal(c.plugin.acceptedMessage({ ...e, data: { project: 'project-c' } }, c.frame, 's1', 'project-c'), true)
  c.switch('other')
  await c.plugin.openProject('project-a')
  assert.equal(c.plugin.businessMessage(c.event, c.frame, null, 'project-a'), true)
  assert.equal(c.plugin.acceptedMessage(c.event, c.frame, null, 'project-a'), false)
})

const root = await mkdtemp(join(tmpdir(), 'site-workbench-'))
process.env.DSH_SITE_SELECTION_STORE = join(root, 'store')
process.env.DSH_SITE_SELECTION_ROOT = join(root, 'legacy')
const host = await import('../src/index.js?workbench-test')
const createProject = async name => host.ensureProject((await host.registerProject(name, await mkdtemp(join(root, 'picked-')))).slug, { name })
function request(url, method = 'GET', body, extraHeaders = {}) {
  const req = Readable.from(body ? [Buffer.from(JSON.stringify(body))] : [])
  Object.assign(req, { url, method, headers: { host: '127.0.0.1:5197', 'content-type': 'application/json', ...extraHeaders } })
  let status, data
  const res = { writeHead(code) { status = code }, end(bytes) { data = bytes?.toString() } }
  return host.handleApi(req, res).then(() => ({ status, data }))
}

test('many sessions share a business project with atomic persistent selections', async () => {
  await createProject('a'); await createProject('b')
  await Promise.all([host.selectSessionProject('s1', 'a'), host.selectSessionProject('s2', 'a')])
  assert.deepEqual(await host.readSessionProjects(), { s1: 'a', s2: 'a' })
  await host.selectSessionProject('s1', 'b')
  const fresh = await import('../src/index.js?fresh-workbench')
  assert.deepEqual(await fresh.readSessionProjects(), { s1: 'b', s2: 'a' })
  await assert.rejects(host.selectSessionProject('__proto__', 'a'), /Invalid/)
  await assert.rejects(host.selectSessionProject('s1', '../a'), /Invalid/)
})

test('host blocks cross-origin and non-JSON writes and symlink file escape', async () => {
  assert.equal((await request('/api/site-selection/projects', 'POST', { name: 'no' }, { origin: 'https://evil.test' })).status, 403)
  assert.equal((await request('/api/site-selection/projects', 'POST', { name: 'no' }, { 'content-type': 'text/plain' })).status, 415)
  const { folder } = await createProject('files')
  const outside = join(root, 'outside.txt'); await writeFile(outside, 'private')
  await symlink(outside, join(folder, 'escape.txt'))
  assert.equal((await request('/api/site-selection/file?project=files&path=escape.txt')).status, 403)
})

test('every registered route uses connection authentication, including assets', async () => {
  const routes = []
  host.apply({ effect: fn => fn(), webServer: { register: route => { routes.push(route); return () => {} } }, connection: { requestRejection: () => 401 } })
  assert.ok(routes.some(r => r.path.endsWith('/app')))
  for (const route of routes) {
    let status
    await route.handler({}, { writeHead(code) { status = code }, end() {} })
    assert.equal(status, 401)
  }
})

test('business selection works without a session, survives reload and keeps session mappings', async () => {
  const c = await client(); c.switch(null)
  await c.plugin.openProject('project-free')
  const event = { ...c.event, data: { project: 'project-free' } }
  assert.equal(c.plugin.businessMessage(event, c.frame, null, 'project-free'), true)
  assert.equal(c.posts.length, 0)
  assert.equal(c.plugin.acceptedMessage(event, c.frame, null, 'project-free'), false)
  assert.throws(() => c.plugin.fillDraft(null, 'not allowed'), /切换/)
  c.state.sessionBindings.fresh = WORKBENCH_ID; c.switch('fresh')
  assert.equal(c.plugin.acceptedMessage(event, c.frame, 'fresh', 'project-free'), true)
  assert.deepEqual(c.posts[0].body, { sessionId: 'fresh', project: 'project-free' })
  c.switch('s1')
  assert.equal(c.plugin.acceptedMessage(c.event, c.frame, 's1', 'project-a'), true)
  c.switch(null)
  assert.equal(c.plugin.businessMessage(event, c.frame, null, 'project-free'), true)
  const reloaded = await client(c.storage); reloaded.switch(null)
  assert.equal(reloaded.plugin.businessMessage({ ...reloaded.event, data: { project: 'project-free' } }, reloaded.frame, null, 'project-free'), true)
  reloaded.state.active = 'other'
  assert.equal(reloaded.plugin.businessMessage({ ...reloaded.event, data: { project: 'project-free' } }, reloaded.frame, null, 'project-free'), false)
})
test('business creation and iframe visibility do not require a native session', async () => {
  const source = await readFile(new URL('../lib/client.js', import.meta.url), 'utf8')
  const create = source.slice(source.indexOf('    const submitCreate ='), source.indexOf("    return h('section'"))
  assert.doesNotMatch(create, /ownedSession|sessionId/)
  assert.match(source, /display: key === frameKey \? 'block' : 'none'/)
})

test('onboarding queues without native session and restores a single draft delivery', async () => {
  const c = await client(); c.switch(null); await c.plugin.openProject('new-business')
  assert.equal(c.draft(), '已有草稿')
  const restored = await client(c.storage); restored.switch(null)
  restored.state.sessionBindings.new = WORKBENCH_ID; restored.switch('new')
  assert.match(restored.draft(), /^已有草稿\n\n/)
  assert.match(restored.draft(), /先帮我选 10 个/)
  assert.equal(restored.draft().includes('\\n'), false)
  const once = restored.draft(); restored.plugin.flushInitialDraft()
  assert.equal(restored.draft(), once)
  const reloaded = await client(c.storage); reloaded.switch(null)
  reloaded.state.sessionBindings.new = WORKBENCH_ID; reloaded.switch('new')
  assert.equal(reloaded.draft(), '已有草稿')
})
test('creating a project opens an owned native session and fills its composer once', async () => {
  const c = await client(new Map(), { sessionService: true })
  c.switch(null)
  await c.plugin.openProject('new-business', { createSession: true })
  assert.deepEqual(c.ensured, ['/business/A'])
  assert.deepEqual(c.posts.at(-1).body, { sessionId: 'new-1', project: 'new-business' })
  assert.match(c.draft(), /先帮我选 10 个/)
  const once = c.draft()
  c.plugin.flushInitialDraft()
  assert.equal(c.draft(), once)
})
test('real Desktop summary delivers the prompt after opening a new session', async () => {
  const c = await client(new Map(), { sessionService: true, realSnapshot: true })
  c.switch(null)
  assert.equal(c.plugin.flushInitialDraft(), false)
  await c.plugin.openProject('new-business', { createSession: true })
  assert.deepEqual(c.posts.at(-1).body, { sessionId: 'new-1', project: 'new-business' })
  assert.match(c.draft(), /先帮我选 10 个/)
  const once = c.draft()
  c.plugin.flushInitialDraft()
  assert.equal(c.draft(), once)
})
test('real Desktop summary works when public currentSession is unavailable', async () => {
  const c = await client(new Map(), { realSnapshot: true, publicCurrentSession: false })
  c.switch(null)
  await c.plugin.openProject('new-business')
  assert.equal(c.draft(), '已有草稿')
  c.state.sessionBindings.fresh = WORKBENCH_ID
  c.switch('fresh')
  assert.match(c.draft(), /先帮我选 10 个/)
})
test('a missing session service retains the prompt for later delivery', async () => {
  const c = await client()
  c.switch(null)
  await c.plugin.openProject('new-business', { createSession: true })
  assert.equal(c.draft(), '已有草稿')
  c.state.sessionBindings.later = WORKBENCH_ID
  c.switch('later')
  assert.match(c.draft(), /先帮我选 10 个/)
})
test('rich draft or hidden workbench retains initial request until its owner is ready', async () => {
  const c = await client(); c.chips(); await c.plugin.openProject('project-a')
  assert.equal(c.draft(), '已有草稿')
  c.state.active = 'other'; c.chips(false)
  assert.equal(c.plugin.flushInitialDraft(), false)
  c.state.active = WORKBENCH_ID; assert.equal(c.plugin.flushInitialDraft(), true)
  assert.match(c.draft(), /按回车发送/)
})

test('Desktop authenticates both the workbench page and the project list', async () => {
  const routes = []
  const connection = {}
  host.apply({ effect: fn => fn(), webServer: { register: route => { routes.push(route); return () => {} } }, connection })
  assert.ok(routes.length > 0 && routes.every(route => route.auth === 'required'))
  const owner = { principal: { kind: 'owner' }, signal: new AbortController().signal }
  for (const url of ['/api/site-selection/app', '/api/site-selection/projects']) {
    const route = routes.find(r => r.path === url)
    let status
    const res = { writeHead(code) { status = code }, end() {} }
    await route.handler({ url, method: 'GET', headers: { host: '127.0.0.1' } }, res, owner)
    assert.equal(status, 200, url)
  }
})

test('all routes reject missing, revoked and non-owner peers before handling requests', async () => {
  const routes = []
  const connection = {}
  host.apply({ effect: fn => fn(), webServer: { register: route => { routes.push(route); return () => {} } }, connection })
  const controller = new AbortController()
  const revoked = { principal: { kind: 'owner' }, signal: controller.signal }
  controller.abort()
  const viewer = { principal: { kind: 'viewer' }, signal: new AbortController().signal }
  for (const route of routes) {
    const request = { url: route.path, method: 'POST', headers: {} }
    const statusFor = async peer => {
      let status
      await route.handler(request, { writeHead(code) { status = code }, end() {} }, peer)
      return status
    }
    delete connection.requestRejection
    assert.equal(await statusFor(), 503)
    connection.requestRejection = () => undefined
    assert.equal(await statusFor(viewer), 403)
    assert.equal(await statusFor(revoked), 401)
    assert.equal(await statusFor({}), 401)
    connection.requestRejection = () => 403
    assert.equal(await statusFor(), 403)
    connection.requestRejection = () => { throw new Error('unavailable') }
    assert.equal(await statusFor(), 503)
  }
})

test('the toolbar is notified when a saved site is added or removed, including through a project refresh', async () => {
  const source = await readFile(new URL('../public/app.js', import.meta.url), 'utf8')
  const messages = []
  const origin = 'dsh-app://app'
  const window = { location: { origin }, parent: { postMessage: (data, target) => messages.push([data.type, data.project, target]) } }
  const adopt = vm.runInNewContext(source.slice(source.indexOf('function adopt(data)'), source.indexOf('async function load({ quiet')) + '\nadopt',
    { state: {}, window, project: 'project-a' })
  const update = (sites, name = 'A') => adopt({ state: { sites, project: { name } } })
  update([])
  assert.equal(messages.length, 0)
  update([{ id: 1 }])
  update([{ id: 1, name: 'edited' }])
  assert.equal(messages.length, 1)
  update([])
  update([], 'B')
  assert.deepEqual(messages, Array(3).fill(['dsh-site-selection:projects-changed', 'project-a', origin]))
})
