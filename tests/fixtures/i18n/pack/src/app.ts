const t: (key: string) => string = (key) => key;

export function known(): string {
  return t('ns:known');
}
