import { useTranslation } from 'react-i18next';

/** Client-side 404 for unknown SPA routes (the server serves this bundle). */
export function NotFoundPage() {
  const { t } = useTranslation();
  return (
    <main>
      <h1>{t('common:notFoundTitle')}</h1>
      <p>{t('common:notFoundBody')}</p>
    </main>
  );
}
