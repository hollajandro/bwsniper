import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { MemoryRouter } from 'react-router-dom'
import Browse from './Browse'

const api = { get: vi.fn(), post: vi.fn(), put: vi.fn(), del: vi.fn() }

vi.mock('../hooks/useApi', async importOriginal => ({
  ...await importOriginal(),
  useApi: () => api,
}))
vi.mock('../context/AuthContext', () => ({ useAuth: () => ({ user: { user_id: 'user-1' } }) }))
vi.mock('../hooks/useWebSocket', () => ({ useWebSocket: () => {} }))

function response(body, ok = true) {
  return { ok, status: ok ? 200 : 502, json: async () => body }
}

function auction(id, title) {
  return { id, item: { title }, endDate: new Date(Date.now() + 86400000).toISOString() }
}

const saved = { ...auction('saved-1', 'Locally watched item'), winningBid: { amount: 2 } }
const catalog = auction('catalog-1', 'Unwatched catalog item')

function renderBrowse() {
  render(<MemoryRouter><Browse /></MemoryRouter>)
}

beforeEach(() => {
  api.post.mockReset()
  api.get.mockImplementation(async path => {
    if (path === '/logins') return response([{ id: 'login-1', display_name: 'Test account' }])
    if (path === '/watchlist') return response([{ id: 'watch-1', auction_id: saved.id, snapshot: saved }])
    if (path === '/settings') return response({})
    if (path.startsWith('/snipes?') || path.startsWith('/auctions/locations/list?')) return response([])
    if (path.startsWith('/auctions/saved-1?')) return response({ ...saved, winningBid: { amount: 12.5 } })
    throw new Error(`Unexpected request: ${path}`)
  })
  vi.stubGlobal('IntersectionObserver', class {
    observe() {}
    disconnect() {}
  })
})

describe('Watched quick filter', () => {
  it('does not refetch local watches when appending another upstream page', async () => {
    let finishPage
    const page = new Promise(resolve => { finishPage = resolve })
    api.post.mockImplementation(async (_path, body) => {
      if (!body.watching) return response({ items: [catalog], hasNextPage: false })
      if (body.page > 1) return page
      return response({ items: [auction('upstream-first', 'First watched page')], hasNextPage: true })
    })
    renderBrowse()
    await screen.findByText(catalog.item.title)
    fireEvent.click(screen.getByRole('button', { name: 'Watched', exact: true }))
    await screen.findByText('$12.50')
    await waitFor(() => expect(api.post.mock.calls.some(([, body]) => body.watching && body.page === 2)).toBe(true))
    const detailCalls = () => api.get.mock.calls.filter(([path]) => path.startsWith('/auctions/saved-1?')).length
    const before = detailCalls()
    await act(async () => finishPage(response({
      items: [auction('upstream-second', 'Second watched page')], hasNextPage: false,
    })))
    expect(screen.getByText('Second watched page')).toBeTruthy()
    expect(detailCalls()).toBe(before)
  })

  it('refreshes locally watched bids on load and when Refresh is clicked', async () => {
    let currentBid = 12.5
    const originalGet = api.get.getMockImplementation()
    api.get.mockImplementation(path => path.startsWith('/auctions/saved-1?')
      ? Promise.resolve(response({ ...saved, winningBid: { amount: currentBid } }))
      : originalGet(path))
    api.post.mockImplementation(async (_path, body) => response({
      items: body.watching ? [] : [catalog], hasNextPage: false,
    }))
    renderBrowse()
    await screen.findByText(catalog.item.title)
    expect(api.get.mock.calls.some(([path]) => path.startsWith('/auctions/saved-1?'))).toBe(false)

    fireEvent.click(screen.getByRole('button', { name: 'Watched', exact: true }))

    await screen.findByText('$12.50')
    expect(screen.queryByText('$2.00')).toBeNull()
    currentBid = 18
    fireEvent.click(screen.getByTitle('Refresh auctions'))

    await screen.findByText('$18.00')
    expect(screen.queryByText('$12.50')).toBeNull()
  })

  it('preserves saved images but replaces stale bid fields, including no winning bid', async () => {
    const originalGet = api.get.getMockImplementation()
    api.get.mockImplementation(path => {
      if (path === '/watchlist') return Promise.resolve(response([{
        id: 'watch-1', auction_id: saved.id,
        snapshot: { ...saved, item: { ...saved.item, imageUrl: 'https://example.com/saved.jpg' } },
      }]))
      if (path.startsWith('/auctions/saved-1?')) return Promise.resolve(response({
        id: saved.id, winningBid: null, bidCount: 0,
      }))
      return originalGet(path)
    })
    api.post.mockImplementation(async (_path, body) => response({
      items: body.watching ? [] : [catalog], hasNextPage: false,
    }))
    renderBrowse()
    await screen.findByText(catalog.item.title)
    fireEvent.click(screen.getByRole('button', { name: 'Watched', exact: true }))

    const title = await screen.findByText(saved.item.title)
    const card = title.closest('[data-auction-id]')
    await waitFor(() => expect(within(card).queryByText('$2.00')).toBeNull())
    expect(within(card).getByRole('img').getAttribute('src')).toBe('https://example.com/saved.jpg')
    expect(within(card).queryByText('Saved bid')).toBeNull()
  })

  it('labels a saved bid when its live detail request fails', async () => {
    const originalGet = api.get.getMockImplementation()
    api.get.mockImplementation(path => path.startsWith('/auctions/saved-1?')
      ? Promise.resolve(response({}, false)) : originalGet(path))
    api.post.mockImplementation(async (_path, body) => response({
      items: body.watching ? [] : [catalog], hasNextPage: false,
    }))
    renderBrowse()
    await screen.findByText(catalog.item.title)
    fireEvent.click(screen.getByRole('button', { name: 'Watched', exact: true }))

    await screen.findByText('Saved bid')
    expect(screen.getByText('$2.00')).toBeTruthy()
  })

  it('deduplicates a saved handle and upstream UUID after hydrating current details', async () => {
    const cached = { ...saved, id: 'saved-handle', handle: 'saved-handle' }
    const fresh = { ...cached, id: 'upstream-uuid', winningBid: { amount: 24 } }
    const originalGet = api.get.getMockImplementation()
    api.get.mockImplementation(path => {
      if (path === '/watchlist') return Promise.resolve(response([{
        id: 'watch-1', handle: cached.handle, snapshot: cached,
      }]))
      if (path.startsWith('/auctions/saved-handle?')) return Promise.resolve(response(fresh))
      return originalGet(path)
    })
    api.post.mockImplementation(async (_path, body) => response({
      items: body.watching ? [{ ...fresh, winningBid: { amount: 20 } }] : [catalog],
      hasNextPage: false,
    }))
    renderBrowse()
    await screen.findByText(catalog.item.title)
    fireEvent.click(screen.getByRole('button', { name: 'Watched', exact: true }))

    await screen.findByText('$24.00')
    expect(screen.getAllByText(saved.item.title)).toHaveLength(1)
    expect(screen.queryByText('$2.00')).toBeNull()
    expect(screen.queryByText('$20.00')).toBeNull()
  })

  it('ignores late detail responses from the previous account', async () => {
    let finishOldDetails
    const oldDetails = new Promise(resolve => { finishOldDetails = resolve })
    const originalGet = api.get.getMockImplementation()
    api.get.mockImplementation(path => {
      if (path === '/logins') return Promise.resolve(response([
        { id: 'login-1', display_name: 'First account' },
        { id: 'login-2', display_name: 'Second account' },
      ]))
      if (path.startsWith('/auctions/saved-1?')) return path.includes('login_id=login-1')
        ? oldDetails : Promise.resolve(response({ ...saved, winningBid: { amount: 31 } }))
      return originalGet(path)
    })
    api.post.mockImplementation(async (_path, body) => response({
      items: body.watching ? [] : [catalog], hasNextPage: false,
    }))
    renderBrowse()
    await screen.findByText(catalog.item.title)
    fireEvent.click(screen.getByRole('button', { name: 'Watched', exact: true }))
    await waitFor(() => expect(api.get.mock.calls.some(([path]) =>
      path === '/auctions/saved-1?login_id=login-1'
    )).toBe(true))

    fireEvent.change(screen.getByLabelText('Account'), { target: { value: 'login-2' } })
    await screen.findByText('$31.00')
    await act(async () => {
      finishOldDetails(response({ ...saved, winningBid: { amount: 99 } }))
    })

    expect(screen.getByText('$31.00')).toBeTruthy()
    expect(screen.queryByText('$99.00')).toBeNull()
  })

  it('does not classify the catalog as watched when the watched request fails', async () => {
    api.post.mockImplementation(async (_path, body) => body.watching
      ? response({ detail: 'BuyWander session could not be refreshed.' }, false)
      : response({ items: [saved, catalog], hasNextPage: false }))
    renderBrowse()
    await screen.findByText(catalog.item.title)

    fireEvent.click(screen.getByRole('button', { name: 'Watched', exact: true }))

    expect((await screen.findByRole('alert')).textContent).toContain('session could not be refreshed')
    await screen.findByText(saved.item.title)
    expect(screen.queryByText(catalog.item.title)).toBeNull()
  })

  it('keeps watched results when an older catalog page finishes afterwards', async () => {
    let finishOldPage
    const oldPage = new Promise(resolve => { finishOldPage = resolve })
    const upstream = auction('upstream-1', 'Watched on BuyWander')
    api.post.mockImplementation(async (_path, body) => {
      if (body.watching) return response({ items: [upstream], hasNextPage: false })
      if (body.page > 1) return oldPage
      return response({ items: [catalog], hasNextPage: true })
    })
    renderBrowse()
    await screen.findByText(catalog.item.title)
    await waitFor(() => expect(api.post.mock.calls.some(([, body]) => body.page === 2)).toBe(true))

    fireEvent.click(screen.getByRole('button', { name: 'Watched', exact: true }))
    await screen.findByText(upstream.item.title)
    await act(async () => { finishOldPage(response({ items: [catalog], hasNextPage: false })) })

    expect(screen.queryByText(catalog.item.title)).toBeNull()
    expect(screen.getByText(upstream.item.title)).toBeTruthy()
    expect(screen.getByText(saved.item.title)).toBeTruthy()
  })

  it('shows an empty result when neither watchlist has items', async () => {
    const originalGet = api.get.getMockImplementation()
    api.get.mockImplementation(path => path === '/watchlist' ? Promise.resolve(response([])) : originalGet(path))
    api.post.mockImplementation(async (_path, body) => response({
      items: body.watching ? [] : [catalog], hasNextPage: false,
    }))
    renderBrowse()
    await screen.findByText(catalog.item.title)

    fireEvent.click(screen.getByRole('button', { name: 'Watched', exact: true }))

    await screen.findByText('No auctions found. Try adjusting your filters.')
    expect(screen.queryByText(catalog.item.title)).toBeNull()
  })
})

it('does not request snipe details on ordinary Browse, and caps and cancels Sniped lookups', async () => {
  const active = Array.from({ length: 6 }, (_, i) => ({
    auction_uuid: `active-${i}`, status: 'Watching',
  }))
  const history = Array.from({ length: 24 }, (_, i) => ({
    auction_uuid: `history-${i}`, status: 'Lost',
  }))
  const lookups = []
  const get = api.get.getMockImplementation()
  api.get.mockImplementation((path, options) => {
    if (path.startsWith('/snipes?')) return Promise.resolve(response([...active, ...history]))
    if (path.startsWith('/auctions/active-') || path.startsWith('/auctions/history-')) {
      return new Promise(resolve => lookups.push({ path, signal: options?.signal, resolve }))
    }
    return get(path)
  })
  api.post.mockResolvedValue(response({ items: [catalog], hasNextPage: false }))

  renderBrowse()
  await screen.findByText(catalog.item.title)
  expect(lookups).toHaveLength(0)

  const sniped = screen.getByRole('button', { name: 'Sniped', exact: true })
  fireEvent.click(sniped)
  await waitFor(() => expect(lookups).toHaveLength(4))
  expect(lookups.every(({ path }) => path.startsWith('/auctions/active-'))).toBe(true)
  await act(async () => lookups[0].resolve(response(auction('active-0', 'Active snipe'))))
  expect(lookups).toHaveLength(5)

  fireEvent.click(sniped)
  expect(lookups.every(({ signal }) => signal.aborted)).toBe(true)
  await act(async () => {
    for (const request of lookups.slice(1)) request.resolve(response({}))
  })
  expect(lookups).toHaveLength(5)
})
