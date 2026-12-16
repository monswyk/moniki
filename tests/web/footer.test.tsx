// @vitest-environment jsdom
import { screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { Footer } from '../../src/web/components/Footer';
import { installCleanup, mockFetch, renderWithProviders } from './helpers';

installCleanup();

describe('footer', () => {
  it('shows only the version from /api/system/info (card U13: no commit)', async () => {
    mockFetch({
      'GET /api/system/info': { body: { version: '9.9.9', commit: 'abc1234' } },
    });

    renderWithProviders(<Footer />);

    expect(await screen.findByText('Moniki 9.9.9')).toBeTruthy();
    expect(screen.queryByText(/abc1234/)).toBeNull();
  });
});
