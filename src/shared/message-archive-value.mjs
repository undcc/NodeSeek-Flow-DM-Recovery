export function pmBlockEnd(text, at, chars) {
  const end = Math.min(text.length, at + chars);
  return end < text.length && /[\uD800-\uDBFF]/.test(text[end - 1]) && /[\uDC00-\uDFFF]/.test(text[end])
    ? end - 1
    : end;
}

export function pmCanonicalValue(value) {
  if (Array.isArray(value)) return '[' + value.map(pmCanonicalValue).join(',') + ']';
  if (value && typeof value === 'object')
    return (
      '{' +
      Object.keys(value)
        .sort()
        .map((k) => JSON.stringify(k) + ':' + pmCanonicalValue(value[k]))
        .join(',') +
      '}'
    );
  return JSON.stringify(value);
}
