import { lstat, mkdir, mkdtemp, readdir, rename, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';

// Build outside the served directory. Never merge old pages into a new catalog snapshot.
export async function buildSite(root, customOutput, render) {
  const output = customOutput ? resolve(customOutput) : join(root, 'dist');
  const existing = await lstat(output).catch(error => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (existing && !existing.isDirectory()) throw new Error('Site output must be a directory, not a file or link.');
  if (customOutput) {
    if (existing && (await readdir(output)).length) throw new Error('REAI_OPEN_OUTPUT must be a new or empty directory.');
    await mkdir(output, { recursive:true });
    await render(output);
    return output;
  }

  const artifacts = join(root, '.artifacts');
  await mkdir(artifacts, { recursive:true });
  const scratch = await mkdtemp(join(artifacts, 'site-'));
  const staging = join(scratch, 'dist');
  let previous;
  try {
    await mkdir(staging);
    await render(staging);
    if (existing) {
      // Preserve a previous build outside dist, including any files added by a local deploy script.
      previous = join(await mkdtemp(join(artifacts, 'previous-')), 'dist');
      await rename(output, previous);
    }
    try {
      await rename(staging, output);
    } catch (error) {
      if (previous) await rename(previous, output);
      throw error;
    }
  } finally {
    await rm(scratch, {recursive:true, force:true});
  }
  return output;
}
