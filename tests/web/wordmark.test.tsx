// @vitest-environment jsdom
import { screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { Wordmark } from '../../src/web/components/Wordmark';
import { installCleanup, renderWithProviders } from './helpers';

installCleanup();

function markFill(container: HTMLElement): string | null {
  return container.querySelector('svg.wordmark__mark rect')?.getAttribute('fill') ?? null;
}

describe('wordmark', () => {
  it('renders MONIKI and the logo mark in Lizard Green', () => {
    const { container } = renderWithProviders(<Wordmark size="header" />);

    expect(screen.getByText('MONIKI')).toBeTruthy();
    expect(markFill(container)).toBe('#7AC943');
    // The right page of the mark sits at 62 % opacity (logo-mark.svg).
    const paths = container.querySelectorAll('svg.wordmark__mark path');
    expect(paths.length).toBe(2);
    expect(paths[1]?.getAttribute('fill-opacity')).toBe('0.62');
  });

  it('sizes the mark per size prop: header 28 px, login 36 px', () => {
    const header = renderWithProviders(<Wordmark size="header" />);
    expect(header.container.querySelector('svg')?.getAttribute('width')).toBe('28');
    header.unmount();

    const login = renderWithProviders(<Wordmark size="login" />);
    expect(login.container.querySelector('svg')?.getAttribute('width')).toBe('36');
    expect(screen.getByText('MONIKI')).toBeTruthy();
  });

  it('withTagline stacks the centred tagline under the wordmark', () => {
    const { container } = renderWithProviders(<Wordmark size="login" withTagline />);

    expect(screen.getByText('MONIKI')).toBeTruthy();
    expect(screen.getByText('Lightweight Wiki System')).toBeTruthy();
    expect(container.querySelector('.wordmark--tagline')).toBeTruthy();
    expect(container.querySelector('.wordmark__stack')).toBeTruthy();
  });
});
