import { KitError } from '../src/index.js';

// A structural subset of Playwright Locator. The customer selects the page, session and
// specific fields in trusted application code. No URL, selector, or browser action from a model.
type VisibleField = {
  isVisible(): Promise<boolean>;
  innerText(options: { timeout: number }): Promise<string>;
};

export async function readPageFields(options: {
  names: readonly string[];
  fields: ReadonlyMap<string, VisibleField>;
  record: VisibleField;
  expectedRecord: string;
  authorized: () => Promise<boolean>;
}) {
  const { names, fields, record, expectedRecord, authorized } = options;
  async function read(field: VisibleField) {
    if (!await field.isVisible()) throw new KitError('TOOL_ERROR');
    const value = (await field.innerText({ timeout: 3000 })).trim();
    if (!value || value.length > 120 || /[\p{Cc}\u2028\u2029]/u.test(value)) throw new KitError('TOOL_ERROR');
    return value;
  }
  async function verify() {
    if (await authorized() !== true || await read(record) !== expectedRecord) throw new KitError('FORBIDDEN');
  }
  try {
    await verify();
    const lines: string[] = [];
    for (const name of names) {
      const element = fields.get(name);
      if (element) lines.push(name + '：' + await read(element));
    }
    if (!lines.length) throw new KitError('INVALID_CONFIG');
    await verify();
    return { text: lines.join('\n') };
  } catch (error) {
    throw error instanceof KitError ? error : new KitError('TOOL_ERROR');
  }
}
