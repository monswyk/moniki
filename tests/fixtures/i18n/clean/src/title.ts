const t: (key: string) => string = (key) => key;

export function title(): string {
  return t('ns:nested.deep') + t('dyn');
}
