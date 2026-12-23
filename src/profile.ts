import { z } from 'zod';

// Data only. The generator validates the same schema before creating any files.
const label = z.string().trim().min(1).max(40).regex(/^[\p{L}\p{N} _./()（）-]+$/u)
  .refine(name => name !== '__proto__');
export const profileSchema = z.strictObject({
  title: z.string().trim().min(1).max(80).regex(/^[^\p{Cc}]+$/u),
  version: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$/),
  fields: z.array(z.strictObject({
    name: label,
    aliases: z.array(label).max(8).default([]),
    example: z.string().trim().min(1).max(120).regex(/^[^\p{Cc}\u2028\u2029]+$/u),
  })).min(1).max(10),
}).refine(({ fields }) => {
  const labels = fields.flatMap(f => [f.name, ...f.aliases]).map(s => s.toLowerCase());
  return new Set(labels).size === labels.length;
}, '字段名和别名不能重复');

export type Profile = z.output<typeof profileSchema>;
