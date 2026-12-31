import { render, screen, within } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import Dashboard from './Dashboard'

const api = { get: vi.fn(), del: vi.fn() }
vi.mock('../hooks/useApi', () => ({ useApi: () => api }))
vi.mock('../hooks/useWebSocket', () => ({ useWebSocket: () => {} }))
vi.mock('../context/AuthContext', () => ({ useAuth: () => ({ user: { user_id: 'test-user' } }) }))

const response = data => ({ ok: true, json: async () => data })

function renderDashboard(keywords, loadMatches) {
  api.get.mockImplementation(async path => {
    if (path === '/settings') return response({ notifications: { keyword_watches: keywords } })
    if (path === '/auctions/keyword-matches') return loadMatches()
    return response([])
  })
  return render(<MemoryRouter><Dashboard /></MemoryRouter>)
}

beforeEach(() => api.get.mockReset())

describe('dashboard keyword matches', () => {
  it('opens a match in Browse and only displays currently tracked keywords', async () => {
    renderDashboard(['ddr'], async () => response([
      { auction_id: 'auction-1', login_id: 'login-1', title: '32GB DDR5 Kit', keywords: ['ddr', 'old rule'] },
      { auction_id: 'auction-2', login_id: 'login-1', title: 'Removed match', keywords: ['old rule'] },
    ]))
    const region = await screen.findByRole('region', { name: /Keyword Matches/ })
    const link = await within(region).findByRole('link', { name: '32GB DDR5 Kit' })
    expect(link.getAttribute('href')).toBe('/browse?open=auction-1&login_id=login-1')
    expect(within(region).getByText('ddr')).toBeTruthy()
    expect(within(region).queryByText('old rule')).toBeNull()
    expect(within(region).queryByText('Removed match')).toBeNull()
  })

  it('does not fetch matches when there are no configured keywords', async () => {
    const loadMatches = vi.fn()
    renderDashboard([], loadMatches)
    const region = await screen.findByRole('region', { name: 'Keyword Matches' })
    expect(within(region).getByText(/Add keyword watches/)).toBeTruthy()
    expect(loadMatches).not.toHaveBeenCalled()
  })

  it('keeps Active Snipes visible if match loading fails', async () => {
    renderDashboard(['ddr'], async () => ({ ok: false }))
    expect(await screen.findByRole('heading', { name: /Active Snipes/ })).toBeTruthy()
    expect((await screen.findByText(/Could not load keyword matches/)).getAttribute('role')).toBe('status')
  })
})
