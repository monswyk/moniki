import { useTranslation } from 'react-i18next';
import { Footer } from '../components/Footer';
import { useLogout } from '../auth';

/**
 * Tenant home placeholder. The real dashboard arrives with the UI card 16;
 * until then this page proves the guard, the i18n pipeline and the footer.
 */
export function TenantHomePage() {
  const { t } = useTranslation();
  const logout = useLogout();

  return (
    <div>
      <main>
        <p>{t('common:welcome')}</p>
      </main>
      <button type="button" onClick={() => logout.mutate()} disabled={logout.isPending}>
        {t('common:logout')}
      </button>
      <Footer />
    </div>
  );
}
