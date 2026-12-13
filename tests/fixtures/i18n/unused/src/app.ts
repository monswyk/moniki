const t: (key: string) => string = (key) => key;

export function used(): string {
  return t('ns:used');
}
