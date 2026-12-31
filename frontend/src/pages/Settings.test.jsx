import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, expect, it, vi } from 'vitest'
import Settings from './Settings'

const api = { get: vi.fn(), put: vi.fn(), post: vi.fn(), del: vi.fn() }
vi.mock('../hooks/useApi', async importOriginal => ({
  ...await importOriginal(),
  useApi: () => api,
}))

const response = data => ({ ok: true, json: async () => data })

beforeEach(() => {
  api.get.mockImplementation(async path => path === '/settings'
    ? response({ defaults: {}, notifications: { keyword_watches: [] }, updated_at: 'initial' })
    : response([]))
  api.put.mockImplementation(async (_path, body) => response({ ...body, updated_at: 'updated' }))
})

function addKeyword(keyword) {
  fireEvent.change(screen.getByLabelText('New keyword watch'), { target: { value: keyword } })
  fireEvent.click(screen.getByRole('button', { name: 'Add', exact: true }))
}

it('persists new keyword rules even when leaving Settings immediately', async () => {
  const page = render(<Settings />)
  await screen.findByLabelText('New keyword watch')
  addKeyword('camera')
  page.unmount()

  await waitFor(() => expect(api.put).toHaveBeenCalledWith('/settings', expect.objectContaining({
    notifications: expect.objectContaining({ keyword_watches: ['camera'] }),
  })))
})

it('uses the latest saved version when keyword edits overlap', async () => {
  let finishFirst
  api.put.mockImplementationOnce((_path, body) => new Promise(resolve => {
    finishFirst = () => resolve(response({ ...body, updated_at: 'first-save' }))
  }))
  render(<Settings />)
  await screen.findByLabelText('New keyword watch')
  addKeyword('camera')
  await waitFor(() => expect(api.put).toHaveBeenCalledTimes(1))

  addKeyword('drill')
  expect(api.put).toHaveBeenCalledTimes(1)
  await act(async () => finishFirst())
  await waitFor(() => expect(api.put).toHaveBeenLastCalledWith('/settings', expect.objectContaining({
    version: 'first-save',
    notifications: expect.objectContaining({ keyword_watches: ['camera', 'drill'] }),
  })))
})
