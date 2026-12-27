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

  it('links the version line to the source repository (card L1, AGPL section 13)', async () => {
    mockFetch({
      'GET /api/system/info': { body: { version: '9.9.9', commit: 'abc1234' } },
    });

    renderWithProviders(<Footer />);

    const line = await screen.findByText('Moniki 9.9.9');
    const link = line.closest('a');
    expect(link?.getAttribute('href')).toBe('https://github.com/monswyk/moniki');
    expect(link?.getAttribute('title')).toBe('View source code of this Moniki version');
  });

  it('follows SOURCE_URL reported by the server (card L1)', async () => {
    mockFetch({
      'GET /api/system/info': {
        body: {
          version: '9.9.9',
          commit: 'abc1234',
          sourceUrl: 'https://code.example.org/moniki-fork',
        },
      },
    });

    renderWithProviders(<Footer />);

    const line = await screen.findByText('Moniki 9.9.9');
    expect(line.closest('a')?.getAttribute('href')).toBe('https://code.example.org/moniki-fork');
  });
});
