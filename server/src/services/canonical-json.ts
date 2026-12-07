/** JSON with object keys sorted at every depth, so two values that differ only in property order compare equal. */
export function canonicalJson(value: unknown): string {
  const walk = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(walk);
    if (v && typeof v === "object") {
      return Object.keys(v as Record<string, unknown>)
        .sort()
        .reduce<Record<string, unknown>>((out, key) => {
          out[key] = walk((v as Record<string, unknown>)[key]);
          return out;
        }, {});
    }
    return v;
  };
  return JSON.stringify(walk(value ?? null));
}
