const t: (key: string) => string = (key) => key;

export function gone(): string {
  return t('ns:gone');
}
