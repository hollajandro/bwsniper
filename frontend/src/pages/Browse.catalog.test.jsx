import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { MemoryRouter } from 'react-router-dom'
import Browse from './Browse'

const api = { get: vi.fn(), post: vi.fn(), put: vi.fn(), del: vi.fn() }
vi.mock('../hooks/useApi', async importOriginal => ({
  ...await importOriginal(),
  useApi: () => api,
}))
vi.mock('../context/AuthContext', () => ({ useAuth: () => ({ user: { user_id: 'catalog-test' } }) }))
vi.mock('../hooks/useWebSocket', () => ({ useWebSocket: () => {} }))

const response = (data, status = 200) => ({ ok: status === 200, status, json: async () => data })
const camera = {
  id: 'camera-1', item: { title: 'Auction camera', publicNotes: 'Old listing note' },
  winningBid: { amount: 42 },
}
const drill = { id: 'drill-1', item: { title: 'Auction drill' } }
const offer = {
  id: 'offer-1', offerId: 'offer-1', price: 64,
  item: { title: 'Fixed-price drill', price: 120, publicNotes: 'Battery not included' },
}
const cursor = { searchType: 'BuyNowOnly', buyNow: [123, offer.offerId] }

function renderBrowse() {
  return render(<MemoryRouter><Browse /></MemoryRouter>)
}

beforeEach(() => {
  vi.stubGlobal('IntersectionObserver', class {
    observe() {}
    disconnect() {}
  })
  api.get.mockImplementation(async path => {
    if (path === '/logins') return response([{ id: 'login-1', display_name: 'Test login' }])
    if (path === '/settings') return response({})
    if (path.startsWith('/auctions/locations/list?')) return response([{ id: 'store-1', name: 'Test Store' }])
    if (path.startsWith('/auctions/camera-1?')) {
      return response({ ...camera, item: { ...camera.item, publicNotes: 'Missing lens cap' } })
    }
    if (path.startsWith('/auctions/drill-1?')) return response(drill)
    if (path.startsWith('/price-compare?')) return response({}, 503)
    return response([])
  })
  api.post.mockImplementation(async (_path, body) => response({
    items: body.buy_now
      ? body.page === 1 ? [{ ...offer, storeLocationId: 'store-1' }] : []
      : body.categories.includes('Tools') ? [drill] : [camera, drill],
    categories: ['Electronics', 'Tools'],
    cursor: body.buy_now && body.page === 1 ? cursor : null,
  }))
})

describe('Browse catalog layouts', () => {
  it('does not render a previous category after the new search fails', async () => {
    api.post.mockImplementation(async (_path, body) => body.categories.includes('Tools')
      ? response({ detail: 'Upstream unavailable' }, 502)
      : response({ items: [camera], categories: ['Electronics', 'Tools'], cursor: null }))
    renderBrowse()
    await screen.findByText(camera.item.title)
    fireEvent.click(screen.getByRole('checkbox', { name: 'Tools', exact: true }))
    expect((await screen.findByRole('alert')).textContent).toContain('Upstream unavailable')
    expect(screen.queryByText(camera.item.title)).toBeNull()
  })

  it('lets Space activate the bulk checkbox rather than its listing card', async () => {
    renderBrowse()
    await screen.findByText(camera.item.title)
    const checkbox = screen.getByRole('checkbox', { name: 'Select Auction camera' })
    checkbox.focus()
    expect(fireEvent.keyDown(checkbox, { key: ' ' })).toBe(true)
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('returns to the listing when Escape closes the nested snipe dialog', async () => {
    renderBrowse()
    await screen.findByText(camera.item.title)
    fireEvent.click(screen.getByRole('button', { name: 'View auction details for Auction camera' }))
    const dialog = screen.getByRole('dialog')
    await within(dialog).findByText('Missing lens cap')
    const snipe = within(dialog).getByRole('button', { name: 'Snipe This' })
    snipe.focus()
    fireEvent.click(snipe)
    expect(screen.getAllByRole('dialog')).toHaveLength(2)
    fireEvent.keyDown(document.activeElement, { key: 'Escape' })
    expect(screen.getAllByRole('dialog')).toEqual([dialog])
    expect(document.body.style.overflow).toBe('hidden')
    expect(document.activeElement).toBe(snipe)
    fireEvent.keyDown(snipe, { key: 'Escape' })
    expect(document.body.style.overflow).toBe('')
  })

  it('applies categories in the shelf and preserves the choice across views and reloads', async () => {
    const page = renderBrowse()
    await screen.findByText(camera.item.title)
    fireEvent.change(screen.getByLabelText('Browse view'), { target: { value: 'shelf' } })
    const shelf = screen.getByRole('region', { name: 'Category shelf' })
    fireEvent.click(within(shelf).getByRole('button', { name: 'Tools', exact: true }))
    await waitFor(() => expect(screen.queryByText(camera.item.title)).toBeNull())
    expect(api.post).toHaveBeenLastCalledWith('/auctions/search', expect.objectContaining({
      page: 1, categories: ['Tools'], cursor: null,
    }))

    fireEvent.change(screen.getByLabelText('Browse view'), { target: { value: 'grid' } })
    expect(screen.getByRole('checkbox', { name: 'Tools', exact: true }).checked).toBe(true)
    fireEvent.change(screen.getByLabelText('Browse view'), { target: { value: 'split' } })
    expect(screen.getByRole('complementary', { name: 'Listing preview' })).toBeTruthy()

    page.unmount()
    renderBrowse()
    expect(screen.getByLabelText('Browse view').value).toBe('split')
  })

  it('shows fresh publicNotes in both the auction dialog and the split preview', async () => {
    renderBrowse()
    await screen.findByText(camera.item.title)
    fireEvent.click(screen.getByRole('button', { name: `View auction details for ${camera.item.title}` }))
    const dialog = screen.getByRole('dialog')
    expect(await within(dialog).findByText('Missing lens cap')).toBeTruthy()
    expect(within(dialog).queryByText('Old listing note')).toBeNull()
    fireEvent.click(within(dialog).getByRole('button', { name: 'Close', exact: true }))

    fireEvent.change(screen.getByLabelText('Browse view'), { target: { value: 'split' } })
    const preview = screen.getByRole('complementary', { name: 'Listing preview' })
    expect(await within(preview).findByText('Missing lens cap')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: `Preview ${drill.item.title}` }))
    expect(within(preview).queryByText('Seller Notes')).toBeNull()
  })

  it('paginates offers separately and provides a fixed-price link without snipe actions', async () => {
    renderBrowse()
    await screen.findByText(camera.item.title)
    fireEvent.click(screen.getByRole('button', { name: 'Watched', exact: true }))
    fireEvent.click(screen.getByRole('tab', { name: /Buy It Now/ }))
    await screen.findByText(offer.item.title)
    expect(screen.queryByText(camera.item.title)).toBeNull()
    expect(screen.getByText('$64.00')).toBeTruthy()
    expect(screen.queryByRole('button', { name: /snipe/i })).toBeNull()
    await waitFor(() => expect(api.post).toHaveBeenCalledWith('/auctions/search', expect.objectContaining({
      buy_now: true, watching: false, page: 2, cursor,
    })))
    fireEvent.click(screen.getByRole('button', { name: /Fixed-price drill/ }))
    const dialog = screen.getByRole('dialog', { name: 'Buy It Now' })
    expect(within(dialog).getByText('Battery not included')).toBeTruthy()
    const listingUrl = new URL(within(dialog).getByRole('link', { name: 'View on BuyWander' }).href)
    expect(listingUrl.origin).toBe('https://www.buywander.com')
    expect(listingUrl.searchParams.get('buyNowOfferId')).toBe(offer.offerId)
  })
})
