import { fireEvent, render, screen } from '@testing-library/react'
import { expect, it, vi } from 'vitest'
import App from './App'

vi.mock('./context/AuthContext', async () => {
  const { createContext, useContext, useState } = await import('react')
  const Context = createContext()
  const useAuth = () => useContext(Context)
  function AuthProvider({ children }) {
    const [user, setUser] = useState(null)
    return <Context.Provider value={{ user, login: () => setUser({ user_id: 'test-user' }) }}>{children}</Context.Provider>
  }
  return { useAuth, AuthProvider }
})

vi.mock('./pages/Login', async () => {
  const { useAuth } = await import('./context/AuthContext')
  return { default: function TestLogin() {
    const { login } = useAuth()
    return <button onClick={login}>Sign in as test user</button>
  } }
})

vi.mock('./pages/Browse', async () => {
  const { useState } = await import('react')
  const { useLocation } = await import('react-router-dom')
  return { default: function TestBrowse() {
    const { search } = useLocation()
    const [selected, setSelected] = useState(false)
    return <><p>{search}</p><button onClick={() => setSelected(true)}>{selected ? 'Selected auction' : 'Select auction'}</button></>
  } }
})

vi.mock('./components/Navbar', async () => {
  const { Link } = await import('react-router-dom')
  return { default: () => <nav><Link to="/browse">Browse</Link><Link to="/history">History</Link></nav> }
})
vi.mock('./pages/History', () => ({ default: () => <h1>Auction history</h1> }))
vi.mock('./pages/Dashboard', () => ({ default: () => <h1>Dashboard</h1> }))

it('returns a signed-out email recipient to the exact Browse listing after login', async () => {
  const path = '/browse?open=auction-1&login_id=login-2'
  window.history.replaceState(null, '', path)
  const app = render(<App />)
  try {
    fireEvent.click(await screen.findByRole('button', { name: 'Sign in as test user' }))
    expect(await screen.findByText('?open=auction-1&login_id=login-2')).toBeTruthy()
    expect(window.location.pathname + window.location.search).toBe(path)
  } finally {
    app.unmount()
    window.history.replaceState(null, '', '/')
  }
})

it('keeps the Browse route alive while visiting a different app page', async () => {
  window.history.replaceState(null, '', '/browse')
  const app = render(<App />)
  try {
    fireEvent.click(await screen.findByRole('button', { name: 'Sign in as test user' }))
    fireEvent.click(await screen.findByRole('link', { name: 'Browse' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Select auction' }))
    fireEvent.click(screen.getByRole('link', { name: 'History' }))
    expect(await screen.findByRole('heading', { name: 'Auction history' })).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Selected auction' })).toBeNull()
    fireEvent.click(screen.getByRole('link', { name: 'Browse' }))
    expect(await screen.findByRole('button', { name: 'Selected auction' })).toBeTruthy()
  } finally {
    app.unmount()
    window.history.replaceState(null, '', '/')
  }
})
