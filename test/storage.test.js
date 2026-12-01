import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, readdir, rename, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { Readable } from 'node:stream'

// Each case loads its own module instance so the store and legacy roots are isolated.
async function host({ legacy } = {}) {
  const base = await mkdtemp(join(tmpdir(), 'ss-storage-'))
  const store = join(base, 'store')
  const legacyRoot = legacy ? await legacy(base) : join(base, 'legacy')
  process.env.DSH_SITE_SELECTION_STORE = store
  process.env.DSH_SITE_SELECTION_ROOT = legacyRoot
  const mod = await import(`../src/index.js?storage=${Math.random()}`)
  const request = (url, method = 'GET', body) => {
    const req = Readable.from(body ? [Buffer.from(JSON.stringify(body))] : [])
    Object.assign(req, { url, method, headers: { host: '127.0.0.1:5197', 'content-type': 'application/json' } })
    let status, data
    const res = { writeHead(code) { status = code }, end(bytes) { data = bytes ? JSON.parse(bytes.toString()) : undefined } }
    return mod.handleApi(req, res).then(() => ({ status, data }))
  }
  const picked = () => mkdtemp(join(base, 'picked-'))
  return { mod, request, picked, base, store, legacyRoot }
}

test('listing projects creates no folder anywhere', async () => {
  const h = await host()
  const { status, data } = await h.request('/api/site-selection/projects')
  assert.equal(status, 200)
  assert.deepEqual(data.projects, [])
  await assert.rejects(stat(h.store))
  await assert.rejects(stat(h.legacyRoot))
})

test('a project is created only in the folder the user picked', async () => {
  const h = await host()
  assert.equal((await h.request('/api/site-selection/projects', 'POST', { name: '静安咖啡' })).status, 400)
  assert.equal((await h.request('/api/site-selection/projects', 'POST', { name: '静安咖啡', folder: 'relative/path' })).status, 400)
  assert.equal((await h.request('/api/site-selection/projects', 'POST', { name: '静安咖啡', folder: join(h.base, 'missing') })).status, 400)
  await assert.rejects(stat(join(h.base, 'missing')), '不存在的位置不能被自动创建')

  const folder = await h.picked()
  const created = await h.request('/api/site-selection/projects', 'POST', { name: '静安咖啡', folder })
  assert.equal(created.status, 201)
  assert.deepEqual((await readdir(folder)).sort(), ['CONTEXT.md', 'exports', 'photos', 'project.json'])
  const listed = (await h.request('/api/site-selection/projects')).data.projects
  assert.deepEqual(listed.map(row => [row.id, row.folder]), [[created.data.project.id, folder]])
  await assert.rejects(stat(h.legacyRoot))

  assert.equal((await h.request('/api/site-selection/projects', 'POST', { name: '另一个', folder })).status, 409, '一个文件夹只放一个项目')
})

test('a moved folder is never recreated and can be chosen again', async () => {
  const h = await host()
  const folder = await h.picked()
  const { data } = await h.request('/api/site-selection/projects', 'POST', { name: '朝阳', folder })
  const id = data.project.id
  const moved = join(h.base, 'moved')
  await rename(folder, moved)

  const opened = await h.request(`/api/site-selection/bootstrap?project=${encodeURIComponent(id)}`)
  assert.equal(opened.status, 410)
  assert.equal(opened.data.code, 'folder-missing')
  await assert.rejects(stat(folder), '原位置不能被悄悄重建')
  const row = (await h.request('/api/site-selection/projects')).data.projects[0]
  assert.equal(row.missing, true)
  assert.equal(row.name, '朝阳')

  const empty = await h.picked()
  assert.equal((await h.request('/api/site-selection/projects/relocate', 'POST', { project: id, folder: empty })).status, 400)
  assert.equal((await h.request('/api/site-selection/projects/relocate', 'POST', { project: id, folder: moved })).status, 200)
  assert.equal((await h.request(`/api/site-selection/bootstrap?project=${encodeURIComponent(id)}`)).data.folder, moved)
})

test('removing a project keeps its folder and the folder can be opened again', async () => {
  const h = await host()
  const folder = await h.picked()
  const { data } = await h.request('/api/site-selection/projects', 'POST', { name: '徐汇', folder })
  const removed = await h.request('/api/site-selection/projects/delete', 'POST', { project: data.project.id })
  assert.equal(removed.status, 200)
  assert.equal(removed.data.folder, folder)
  assert.ok((await stat(join(folder, 'project.json'))).isFile(), '项目文件必须原样保留')
  assert.deepEqual((await h.request('/api/site-selection/projects')).data.projects, [])

  const reopened = await h.request('/api/site-selection/projects/open', 'POST', { folder })
  assert.equal(reopened.status, 200)
  assert.equal(reopened.data.project.name, '徐汇')
  assert.equal((await h.request('/api/site-selection/projects/open', 'POST', { folder: await h.picked() })).status, 400)
})

test('projects and session choices from the old default folder are adopted, not moved', async () => {
  const h = await host({
    legacy: async base => {
      const legacyRoot = join(base, 'DSH 选址项目')
      await mkdir(join(legacyRoot, '旧项目'), { recursive: true })
      await mkdir(join(legacyRoot, '.trash', '旧项目-1'), { recursive: true })
      await writeFile(join(legacyRoot, '旧项目', 'project.json'), JSON.stringify({ project: { name: '旧项目' }, sites: [] }), 'utf8')
      await writeFile(join(legacyRoot, '.desktop-session-projects.json'), JSON.stringify({ s1: '旧项目' }), 'utf8')
      return legacyRoot
    },
  })
  const rows = (await h.request('/api/site-selection/projects')).data.projects
  assert.deepEqual(rows.map(row => [row.id, row.folder]), [['旧项目', join(h.legacyRoot, '旧项目')]])
  assert.deepEqual(await h.mod.readSessionProjects(), { s1: '旧项目' })

  await h.mod.selectSessionProject('s2', '旧项目')
  const saved = JSON.parse(await readFile(join(h.store, 'session-projects.json'), 'utf8'))
  assert.deepEqual(saved, { s1: '旧项目', s2: '旧项目' })
  assert.deepEqual(JSON.parse(await readFile(join(h.legacyRoot, '.desktop-session-projects.json'), 'utf8')), { s1: '旧项目' })
})

test('the bundle patch keeps the index in the DSH data directory', async () => {
  const patch = await readFile(new URL('../cordis.patch.yml', import.meta.url), 'utf8')
  assert.match(patch, /root: !!js dshHomePath\('site-selection'\)/)
  const h = await host()
  const configured = join(h.base, 'configured')
  h.mod.apply({ effect() {}, webServer: { register() {} } }, { root: configured })
  const folder = await h.picked()
  await h.request('/api/site-selection/projects', 'POST', { name: '配置', folder })
  assert.ok((await stat(join(configured, 'projects.json'))).isFile())
  await assert.rejects(stat(h.store))
})
