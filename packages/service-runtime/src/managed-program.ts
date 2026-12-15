import { createHash } from 'node:crypto';
import { lstat, readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';

/** The hash covers the unpacked closure, including helpers outside the Host entry point. */
export async function managedProgramDigest(root: string): Promise<string> {
  const hash = createHash('sha256');
  async function visit(relative: string): Promise<void> {
    const directory = join(root, relative);
    if (!(await lstat(directory)).isDirectory()) throw new Error('Host 运行目录类型异常');
    for (const entry of (await readdir(directory, { withFileTypes: true })).sort((a, b) =>
      a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
    )) {
      const name = relative + entry.name;
      if (entry.isDirectory()) await visit(name + '/');
      else if (entry.isFile()) {
        const content = await readFile(join(root, name));
        hash.update(name + '\0').update(createHash('sha256').update(content).digest());
      } else throw new Error('Host 运行包包含非常规文件');
    }
  }
  await visit('');
  return hash.digest('hex');
}
