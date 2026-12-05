import { describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import { EmbeddedPage, PageHeader } from './PageHeader.js';

describe('a page shown as a tab', () => {
  it('keeps its status and actions and drops its title', () => {
    render(
      <>
        <PageHeader title="Maintenance" />
        <EmbeddedPage>
          <PageHeader title="Backups" status={<span>Healthy</span>} actions={<button type="button">Back up now</button>} />
        </EmbeddedPage>
      </>,
    );
    expect(screen.getAllByRole('heading').map((heading) => heading.textContent)).toEqual(['Maintenance']);
    expect(screen.getByText('Healthy')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Back up now' })).toBeInTheDocument();
    expect(document.title).toContain('Maintenance');
  });

  it('renders nothing for a header with only a title', () => {
    const { container } = render(
      <EmbeddedPage>
        <PageHeader title="Updates" />
      </EmbeddedPage>,
    );
    expect(container).toBeEmptyDOMElement();
  });
});
