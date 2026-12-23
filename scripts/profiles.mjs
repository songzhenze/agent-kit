import { readFile } from 'node:fs/promises';
import { profileSchema } from '../src/profile.ts';

export const templates = ['freight', 'manufacturing', 'retail'];

export async function loadProfile(flag, value) {
  let path;
  if (flag === '--template' && templates.includes(value)) path = new URL('../profiles/' + value + '.json', import.meta.url);
  else if (flag === '--profile' && value) path = value;
  else throw new Error('使用 --template 选择内置模板，或 --profile 指定配置文件。pnpm new --list 查看模板。');
  try {
    return profileSchema.parse(JSON.parse(await readFile(path, 'utf8')));
  } catch {
    throw new Error('无法读取行业配置。请核对 JSON、标题、版本、字段、唯一别名及示例值。');
  }
}
