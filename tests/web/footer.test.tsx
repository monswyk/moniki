// @vitest-environment jsdom
import { screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { Footer } from '../../src/web/components/Footer';
import { installCleanup, mockFetch, renderWithProviders } from './helpers';

installCleanup();

describe('footer', () => {
  it('shows version and commit from /api/system/info', async () => {
    mockFetch({
      'GET /api/system/info': { body: { version: '9.9.9', commit: 'abc1234' } },
    });

    renderWithProviders(<Footer />);

    expect(await screen.findByText('Version 9.9.9 · commit abc1234')).toBeTruthy();
  });
});
