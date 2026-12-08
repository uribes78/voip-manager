import type { TypedSchema, TypedSchemaError } from 'vee-validate';
import type { z } from 'zod';

/**
 * Adaptador zod 4 -> vee-validate TypedSchema. `@vee-validate/zod` solo soporta zod 3,
 * así que implementamos la interfaz directamente.
 */
export function toTypedSchema<S extends z.ZodType>(schema: S): TypedSchema<z.input<S>, z.output<S>> {
  return {
    __type: 'VVTypedSchema',
    async parse(values: unknown) {
      const result = await schema.safeParseAsync(values);
      if (result.success) {
        return { value: result.data, errors: [] };
      }
      const byPath = new Map<string, TypedSchemaError>();
      for (const issue of result.error.issues) {
        const path = issue.path.map(String).join('.') || '_root';
        const current = byPath.get(path);
        if (current) {
          current.errors.push(issue.message);
        } else {
          byPath.set(path, { path, errors: [issue.message] });
        }
      }
      return { errors: [...byPath.values()] };
    },
    cast(values: unknown) {
      const result = schema.safeParse(values);
      if (!result.success) return values as z.input<S>;
      // zod elimina las claves que el esquema no declara (p. ej. `id` en los esquemas de actualización).
      // El formulario sí las necesita (nombre deshabilitado en edición), así que se conservan.
      if (isPlainObject(values) && isPlainObject(result.data)) return { ...values, ...result.data } as z.input<S>;
      return result.data as z.input<S>;
    },
  };
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}
