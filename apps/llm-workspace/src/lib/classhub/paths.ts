export function appPath<T>(value: T): T {
  if (typeof value !== 'string' || !value.startsWith('/') || value.startsWith('//') || value === '/LLM' || value.startsWith('/LLM/')) return value;
  return (`/LLM${value}`) as T;
}
