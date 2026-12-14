import { useTranslation } from 'react-i18next';
import { AppLayout } from '../components/AppLayout';
import { useAuthMe } from '../auth';

/**
 * Tenant home placeholder inside the application shell. Tree, breadcrumb and
 * right panel slots are filled by the feature cards that own them; until then
 * this page proves the guard, the layout and the i18n pipeline.
 */
export function TenantHomePage() {
  const { t } = useTranslation();
  const me = useAuthMe();

  return (
    <AppLayout
      tenantName={me.data?.tenant?.name ?? ''}
      userName={me.data?.user.name ?? ''}
      pageHeader={<h1>{t('common:appName')}</h1>}
    >
      <p>{t('common:welcome')}</p>
    </AppLayout>
  );
}
