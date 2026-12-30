import test from 'node:test';
import assert from 'node:assert/strict';
import { WorkspaceRequests, updateDraft } from '../src/workspace-state.ts';
import { RequestError, uploadFiles, uploadReceipt } from '../src/api.ts';

test('reselecting the current workspace keeps its pending refresh and data intact', async () => {
  const requests = new WorkspaceRequests();
  assert.ok(requests.select('one'));
  const received: string[] = [];
  const pending = requests.refresh('one', async () => 'first snapshot', value => received.push(value));
  assert.equal(requests.select('one'), false);
  await pending;
  assert.deepEqual(received, ['first snapshot']);
});

test('a late mutation from another workspace cannot supersede the current load', async () => {
  const requests = new WorkspaceRequests();
  const received: string[] = [];
  const apply = (value: string) => received.push(value);
  requests.select('one');
  const old = requests.refresh('one', async () => 'old', apply);
  requests.select('two');
  const current = requests.refresh('two', async () => 'current', apply);
  let fetched = false;
  const late = requests.refresh('one', async () => { fetched = true; return 'late'; }, apply);
  await Promise.all([old, current, late]);
  assert.equal(fetched, false);
  assert.deepEqual(received, ['current']);
});

test('obsolete refresh errors stay silent, including after switching away and back', async () => {
  const requests = new WorkspaceRequests();
  const fail = async () => { throw new Error('offline'); };
  requests.select('one');
  const old = requests.refresh('one', fail, () => assert.fail());
  requests.select('two');
  requests.select('one');
  await old;
  const superseded = requests.refresh('one', fail, () => assert.fail());
  await requests.refresh('one', async () => 'fresh', value => assert.equal(value, 'fresh'));
  await superseded;
  await assert.rejects(requests.refresh('one', fail, () => assert.fail()), /offline/);
});

test('chat acknowledgement clears the sent draft only, preserving newer text and other workspaces', () => {
  const drafts = { one: 'sent', two: 'another question' };
  assert.deepEqual(updateDraft(drafts, 'one', '', 'sent'), { one:'', two:'another question' });
  const edited = updateDraft(drafts, 'one', 'next question');
  assert.equal(updateDraft(edited, 'one', '', 'sent'), edited);
});

test('upload confirmation requires a receipt for every file and reports actual queue additions', () => {
  const files = [{id:'file-1'}, {id:'file-2'}];
  assert.deepEqual(uploadReceipt(JSON.stringify({files,autoQueued:1}),201,2), {count:2,autoQueued:1});
  assert.deepEqual(uploadReceipt(JSON.stringify({files}),201,2), {count:2,autoQueued:0});
  for (const result of ['<html>login</html>', 'null', '{}', '{"files":[{}]}', '{"files":[{"id":"one"}]}']) {
    assert.throws(() => uploadReceipt(result,200,2), /回执/);
  }
  assert.throws(() => uploadReceipt('{"error":"文件太大"}',413,1), error => error instanceof RequestError && error.status===413 && error.message==='文件太大');
  assert.throws(() => uploadReceipt('null',502,1), /502/);
});

test('over-limit uploads are rejected before starting a network transfer', async () => {
  const file = new File(['data'], 'sample.txt');
  await assert.rejects(uploadFiles('/uploads', Array(21).fill(file), () => assert.fail()), /20 个文件/);
  await assert.rejects(uploadFiles('/uploads', [{size:30*1024*1024 + 1} as File], () => assert.fail()), /30 MB/);
});

test('upload receipt matches the local multipart API and persisted workspace files', async t => {
  const { createApp } = await import('../server/api.ts');
  const { mkdtemp, rm, readFile } = await import('node:fs/promises');
  const { join } = await import('node:path');
  const { tmpdir } = await import('node:os');
  const dataDir = await mkdtemp(join(tmpdir(), 'frontend-upload-'));
  const app = createApp({ dataDir });
  const http = app.app.listen(0, '127.0.0.1');
  t.after(async () => {
    http.closeAllConnections();
    await new Promise<void>(resolve => http.close(() => resolve()));
    await app.close();
    await rm(dataDir, {recursive:true, force:true});
  });
  await new Promise<void>(resolve => http.once('listening', resolve));
  const address = http.address();
  assert.ok(address && typeof address === 'object');
  const workspace = app.store.createWorkspace({ name: '测试资料', role: '核对上传' });
  const files = new FormData();
  files.append('files', new File(['one'], 'first.txt'));
  files.append('files', new File(['two'], 'second.txt'));
  const response = await fetch(`http://127.0.0.1:${address.port}/api/workspaces/${workspace.id}/uploads`, {
    method:'POST', headers:{'X-Workbench-Request':'1'}, body:files,
  });
  assert.equal(response.status, 201);
  assert.deepEqual(uploadReceipt(await response.text(), response.status, 2), {count:2, autoQueued:0});
  const stored = app.store.state(workspace.id).files;
  assert.deepEqual(await Promise.all(stored.map(file => {
    assert.ok(file.sourcePath);
    return readFile(file.sourcePath, 'utf8');
  })), ['one', 'two']);
});
