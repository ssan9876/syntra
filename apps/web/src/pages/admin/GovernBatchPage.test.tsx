import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { GovernBatchPage } from './GovernBatchPage.js';

const json = (body: unknown) =>
  new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });

const dispatch = (overrides: Record<string, unknown> = {}) => ({
  id: 'd-1',
  route: 'revocation_order',
  status: 'proposed',
  message: null,
  sequence: 0,
  holdingDescriptor: { subjectKey: 'Anna Admin', resourceName: 'Domain Admins' },
  ...overrides,
});

const body = (
  batch: Record<string, unknown>,
  dispatches: ReturnType<typeof dispatch>[],
): unknown => ({
  batch: {
    id: 'b-1',
    status: 'previewed',
    requiresConfirmation: false,
    blockedReason: null,
    proposedCount: dispatches.length,
    requiresChangeCount: 0,
    dispatchedCount: 0,
    failedCount: 0,
    ...batch,
  },
  dispatches,
  withheldOutOfScope: 0,
});

const renderPage = (payload: unknown) => {
  vi.stubGlobal('fetch', vi.fn(async () => json(payload)));
  render(
    <MemoryRouter initialEntries={['/admin/govern/batches/b-1']}>
      <Routes>
        <Route path="/admin/govern/batches/:id" element={<GovernBatchPage />} />
      </Routes>
    </MemoryRouter>,
  );
};

beforeEach(() => {
  vi.unstubAllGlobals();
});

describe('GovernBatchPage', () => {
  it('leads a blocked batch with WHY, above the rows, and will not let it be confirmed', async () => {
    renderPage(
      body(
        {
          status: 'blocked',
          blockedReason:
            'the snapshot this batch was computed from is 41 days old, against a 30-day maximum',
        },
        [dispatch(), dispatch({ id: 'd-2', holdingDescriptor: { subjectKey: 'Ben Baker' } })],
      ),
    );

    const reason = await screen.findByText(/41 days old/);
    const table = screen.getByRole('table');
    // ABOVE, asserted against the DOM rather than against a screenshot. A
    // reason printed under sixty rows is a reason nobody reads before they
    // reach for the button — the same screen shape as Directory Sync's blocked
    // run and Provision's blocked plan.
    expect(reason.compareDocumentPosition(table) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    expect(screen.getByRole('button', { name: /Confirm and dispatch/ })).toBeDisabled();
  });

  it('keeps a requires_change row out of the dispatchable count and in its own panel', async () => {
    renderPage(
      body({ requiresChangeCount: 1 }, [
        dispatch(),
        dispatch({ id: 'd-2', holdingDescriptor: { subjectKey: 'Ben Baker' } }),
        dispatch({
          id: 'd-3',
          route: 'requires_change_rule',
          holdingDescriptor: {
            subjectKey: 'Cora Clark',
            resourceName: 'Ledger reader',
            explanation: 'a business rule grants this, and the rule has to change first',
            notRemoved: ['the rule “Finance staff get the ledger”'],
          },
        }),
      ]),
    );

    // TWO, not three. The count on the panel is what an administrator reads
    // before they press an irreversible button, and a `requires_change` row
    // removes nothing.
    expect(
      await screen.findByRole('heading', { name: '2 removals to dispatch' }),
    ).toBeInTheDocument();

    const dispatchable = screen.getByRole('table');
    expect(within(dispatchable).queryByText('Cora Clark')).toBeNull();

    const changes = screen
      .getByRole('heading', { name: '1 not removed: need a change elsewhere' })
      .closest('section') as HTMLElement;
    expect(within(changes).getByText(/Cora Clark/)).toBeInTheDocument();
    expect(
      within(changes).getByText(/a business rule grants this, and the rule has to change first/),
    ).toBeInTheDocument();
    // The partial-removal trap, named on the row. A reader not told which
    // attributions survive reads "removed".
    expect(within(changes).getByText(/Not removed: the rule/)).toBeInTheDocument();
  });

  describe('in the page, not in browser dialogs', () => {
    const serve = (payload: unknown, answer: () => Response) => {
      const posts: { url: string; body: unknown }[] = [];
      vi.stubGlobal(
        'fetch',
        vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
          if (init?.method === 'POST') {
            posts.push({ url: String(input), body: JSON.parse(String(init.body)) });
            return answer();
          }
          return json(payload);
        }),
      );
      render(
        <MemoryRouter initialEntries={['/admin/govern/batches/b-1']}>
          <Routes>
            <Route path="/admin/govern/batches/:id" element={<GovernBatchPage />} />
          </Routes>
        </MemoryRouter>,
      );
      return posts;
    };
    const refused = () =>
      new Response(
        JSON.stringify({ type: 'about:blank', title: 'Conflict', status: 409, detail: 'Batch was superseded.' }),
        { status: 409, headers: { 'content-type': 'application/problem+json' } },
      );

    it('asks why a row is skipped, naming the row', async () => {
      const posts = serve(body({}, [dispatch()]), () => json({}));
      await userEvent.click(await screen.findByRole('button', { name: 'Skip' }));
      const dialog = within(screen.getByRole('dialog'));
      expect(dialog.getByText('Anna Admin: Domain Admins')).toBeInTheDocument();
      await userEvent.type(dialog.getByLabelText('Reason for skipping'), 'Handled by hand');
      await userEvent.click(dialog.getByRole('button', { name: 'Skip' }));
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
      expect(posts).toEqual([
        { url: '/api/admin/govern/dispatches/d-1/skip', body: { reason: 'Handled by hand' } },
      ]);
    });

    it('confirms a dispatch and shows a refusal inside the dialog', async () => {
      const posts = serve(body({}, [dispatch()]), refused);
      await userEvent.click(await screen.findByRole('button', { name: 'Confirm and dispatch' }));
      const dialog = within(screen.getByRole('dialog'));
      expect(dialog.getByText('Dispatch 1 removal?')).toBeInTheDocument();
      await userEvent.click(dialog.getByRole('button', { name: 'Dispatch' }));
      expect(await dialog.findByText('Batch was superseded.')).toBeInTheDocument();
      expect(posts).toEqual([
        { url: '/api/admin/govern/batches/b-1/confirm', body: { confirmed: true } },
      ]);
    });
  });
});
