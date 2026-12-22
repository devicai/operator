import { runInNewContext } from 'node:vm';
import { STATUS_PATH, waitingPage } from './wakeup-page';

function render(timeoutSeconds = 4) {
  const elements: Record<
    string,
    { style: { display?: string }; textContent?: string }
  > = {};
  const reload = jest.fn();
  const fetch = jest.fn();
  const html = waitingPage({ timeoutSeconds, pollIntervalMs: 1000 });
  const script = html.match(/<script>([\s\S]*?)<\/script>/)![1];
  runInNewContext(script, {
    Date,
    AbortController,
    setTimeout,
    clearTimeout,
    fetch,
    location: { reload },
    document: {
      getElementById: (id: string) => (elements[id] ??= { style: {} }),
    },
  });
  return { elements, fetch, reload };
}

describe('wake-up waiting page', () => {
  beforeEach(() => {
    jest.useFakeTimers();
  });
  afterEach(() => {
    jest.useRealTimers();
  });

  it('probes once even when the page budget fits a single interval', async () => {
    const { fetch, reload } = render(1);
    fetch.mockResolvedValueOnce(Response.json({ state: 'ready' }));
    await jest.advanceTimersByTimeAsync(1000);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it('handles a single fail-closed poll at publication without losing the page', async () => {
    const { fetch, reload } = render();
    fetch
      .mockResolvedValueOnce(new Response('Forbidden', { status: 403 }))
      .mockResolvedValueOnce(Response.json({ state: 'ready' }));
    await jest.advanceTimersByTimeAsync(5000);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(reload).toHaveBeenCalledTimes(1);
    expect(jest.getTimerCount()).toBe(0);
  });

  it.each([401, 403])(
    'stops polling when access is denied (%i)',
    async (status) => {
      const { elements, fetch, reload } = render();
      fetch.mockResolvedValue(new Response('Forbidden', { status }));
      await jest.advanceTimersByTimeAsync(10_000);
      expect(fetch).toHaveBeenCalledTimes(status === 403 ? 2 : 1);
      expect(elements.title.textContent).toBe('Access required');
      expect(elements.spin.style.display).toBe('none');
      expect(reload).not.toHaveBeenCalled();
      expect(jest.getTimerCount()).toBe(0);
    },
  );

  it.each(['offline', 'non-json', 'gateway'])(
    'bounds retries on %s',
    async (mode) => {
      const { elements, fetch } = render();
      fetch.mockImplementation(() => {
        if (mode === 'offline') throw Error('unreachable');
        return new Response('unavailable', {
          status: mode === 'gateway' ? 502 : 200,
        });
      });
      await jest.advanceTimersByTimeAsync(10_000);
      expect(elements.detail.textContent).toContain('Timed out');
      expect(fetch).toHaveBeenCalledTimes(3);
      expect(jest.getTimerCount()).toBe(0);
    },
  );

  it('cancels a hung probe within the remaining page budget', async () => {
    const { elements, fetch } = render();
    fetch.mockImplementation(
      (_url, { signal }) =>
        new Promise((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(Error('aborted')));
        }),
    );
    await jest.advanceTimersByTimeAsync(4000);
    expect(fetch.mock.calls[0][1].signal.aborted).toBe(true);
    expect(elements.detail.textContent).toContain('Timed out');
    expect(jest.getTimerCount()).toBe(0);
  });

  it('allows a reported save to extend the wait and recovers from a transient error', async () => {
    const { fetch, reload } = render();
    fetch
      .mockRejectedValueOnce(Error('temporary'))
      .mockResolvedValueOnce(
        Response.json({ state: 'starting', message: 'Saving' }),
      )
      .mockResolvedValueOnce(Response.json({ state: 'starting' }))
      .mockResolvedValueOnce(Response.json({ state: 'ready' }));
    await jest.advanceTimersByTimeAsync(6000);
    expect(fetch).toHaveBeenCalledWith(
      STATUS_PATH,
      expect.objectContaining({ cache: 'no-store' }),
    );
    expect(reload).toHaveBeenCalledTimes(1);
    expect(jest.getTimerCount()).toBe(0);
  });
});
