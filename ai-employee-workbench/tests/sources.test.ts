import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rename, rm, writeFile, symlink, readFile, unlink } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import ExcelJS from 'exceljs';
import { Store } from '../server/store.ts';
import { Sources } from '../server/sources.ts';
import type { SourceRevision } from '../shared/types.ts';

async function setup(t: TestContext) {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'employee-sources-'));
  const store = new Store(path.join(directory, 'app'));
  const workspace = store.createWorkspace({ name: '测试', role: '测试提取', directory: path.join(directory, 'workspace') });
  t.after(async () => { store.close(); await rm(directory, { recursive: true, force: true }); });
  return { directory, store, workspace, sources: new Sources(store) };
}

test('duplicate CSV headers fail explicitly rather than silently dropping a column', async t => {
  const { workspace, sources } = await setup(t);
  const file = await sources.upload(workspace.id, 'duplicate.csv', Buffer.from('item,amount,amount\nA,10,20\n'));
  await assert.rejects(sources.extract(workspace.id, file.id, file.revisionId), /重名字段/);
});

test('all XLSX sheets are retained including the valid __proto__ sheet name', async t => {
  const { workspace, sources } = await setup(t);
  const book = new ExcelJS.Workbook(); const sheet = book.addWorksheet('__proto__'); sheet.addRow(['amount']); sheet.addRow([42]);
  const file = await sources.upload(workspace.id, 'sheet.xlsx', Buffer.from(await book.xlsx.writeBuffer()));
  const data = JSON.parse(await sources.extract(workspace.id, file.id, file.revisionId));
  assert.deepEqual(data.__proto__, [['amount'], [42]]);
});

test('scan snapshots updates, skips symlinks, and retains prior originals after source deletion', async t => {
  const { directory, store, workspace, sources } = await setup(t);
  const source = path.join(workspace.directory, 'notes.txt'); await writeFile(source, 'first version');
  await writeFile(path.join(directory, 'outside.txt'), 'outside workspace');
  await symlink(path.join(directory, 'outside.txt'), path.join(workspace.directory, 'linked.txt'));
  const first = await sources.scan(workspace.id); assert.equal(first.imported.length, 1); assert.equal(first.skipped.length, 1);
  const original = first.imported[0]; await writeFile(source, 'second version');
  const second = await sources.scan(workspace.id); assert.equal(second.imported.length, 1);
  assert.equal(second.imported[0].id, original.id); assert.equal(second.imported[0].generation, original.generation + 1);
  const revision = store.require<SourceRevision>('revisions', original.revisionId, workspace.id);
  assert.equal(await readFile(revision.path, 'utf8'), 'first version');
  await unlink(source); await sources.scan(workspace.id);
  assert.equal(store.list('revisions', workspace.id).length, 2);
  const current = () => store.require<typeof original>('files', original.id, workspace.id);
  assert.equal(current().revisionId, second.imported[0].revisionId);
  assert.match(current().error!, /来源文件不存在/);
  await writeFile(source, 'second version');
  assert.equal((await sources.scan(workspace.id)).imported.length, 0);
  assert.equal(current().error, undefined);
  assert.equal(store.list('revisions', workspace.id).length, 2);
  store.put('files', { ...current(), error: '清洗失败' });
  await sources.scan(workspace.id);
  assert.equal(current().error, '清洗失败');
});

test('application snapshot directory cannot escape the workspace through a symlink', async t => {
  const { directory, workspace, sources } = await setup(t);
  await symlink(directory, path.join(workspace.directory, '.ai-employee'));
  await assert.rejects(sources.upload(workspace.id, 'sample.txt', Buffer.from('safe')), /符号链接/);
});

test('scan excludes the application data folder even when it has a custom visible name', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'employee-custom-data-'));
  const store = new Store(path.join(root, 'private-workbench-data'));
  t.after(async () => { store.close(); await rm(root, { recursive: true, force: true }); });
  await writeFile(path.join(store.dataDir, 'internal.txt'), 'internal');
  await writeFile(path.join(root, 'notes.txt'), 'user data');
  assert.throws(() => store.createWorkspace({ name: '私有目录', role: '隔离', directory: store.dataDir }), /应用数据目录/);
  const workspace = store.createWorkspace({ name: '用户', role: '扫描', directory: root });
  const scan = await new Sources(store).scan(workspace.id);
  assert.deepEqual(scan.imported.map(file => file.name), ['notes.txt']);
});

test('a workspace root replaced by a symlink cannot redirect scan and upload', async t => {
  const { directory, workspace, sources } = await setup(t);
  const moved = path.join(directory, 'moved');
  await rename(workspace.directory, moved);
  await symlink(moved, workspace.directory);
  await assert.rejects(sources.scan(workspace.id), /工作目录/);
  await assert.rejects(sources.upload(workspace.id, 'example.txt', Buffer.from('data')), /工作目录/);
});
