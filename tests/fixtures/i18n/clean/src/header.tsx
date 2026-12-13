const t: (key: string) => string = (key) => key;

// Keys resolved dynamically at runtime are listed here explicitly:
// i18n-keys: ns:dynamic common:dyn
export function renderBadge(kind: string): string {
  void t;
  return '<Trans i18nKey="ns:keyed" />';
}
