// Fills {name} placeholders in a case's SQL from the seed output. Only finite
// numbers are accepted, so a seed can't smuggle SQL into a query.
export function bind(template, params) {
  return template.replace(/\{(\w+)\}/g, (_, key) => {
    const value = params[key];
    if (typeof value !== "number" || !Number.isFinite(value)) {
      throw new Error(`seed value "${key}" must be a number to be used in SQL, got ${JSON.stringify(value)}`);
    }
    return String(value);
  });
}
